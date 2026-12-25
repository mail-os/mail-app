import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import type { MailAccountConfig, PublicMailAccount } from './accounts'
import {
  defaultMailAccountsEnvPath,
  loadDiscoveredAccounts,
  removeLocalAccount,
  saveLocalAccount,
  toPublicAccount,
} from './accounts'
import type { FolderRole } from './imap-client'
import { withImapClient } from './imap-client'
import { defaultMailCacheDbPath, MailCacheStore } from './mail-store'
import { sendSmtpMessage, verifySmtpAccount } from './smtp-client'

export interface MailDesktopAgentOptions {
  dataDir?: string
  envPath?: string
  dbPath?: string
  autoSyncOnBoot?: boolean
}

export interface AccountSummaryResponse extends PublicMailAccount {
  inboxUnread: number
  inboxTotal: number
  starred: number
  sentTotal: number
  syncOk: boolean
  lastSyncedAt: string | null
  syncError: string | null
}

function defaultMailDataDir(): string {
  const fromEnv = process.env.STACKS_DESKTOP_DATA_DIR?.trim()
  if (fromEnv)
    return fromEnv
  const home = homedir()
  if (process.platform === 'darwin')
    return join(home, 'Library', 'Application Support', 'Mail')
  return join(home, '.local', 'share', 'mail-app')
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'private, no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept',
    },
  })
}

async function readJsonBody(request: Request): Promise<Record<string, any>> {
  try {
    const body = await request.json()
    return body && typeof body === 'object' ? body as Record<string, any> : {}
  }
  catch {
    return {}
  }
}

function parseRecipientField(raw: unknown): string[] {
  if (Array.isArray(raw))
    return raw.map(item => String(item).trim()).filter(Boolean)
  if (typeof raw === 'string')
    return raw.split(/[;,]+/).map(item => item.trim()).filter(Boolean)
  return []
}

export function createMailDesktopAgent(options: MailDesktopAgentOptions = {}) {
  const dataDir = options.dataDir ?? defaultMailDataDir()
  mkdirSync(dataDir, { recursive: true })
  const envPath = options.envPath ?? defaultMailAccountsEnvPath()
  const store = new MailCacheStore(options.dbPath ?? defaultMailCacheDbPath(dataDir))
  const inFlightSync = new Map<string, Promise<{ accountId: string, ok: boolean, synced: number, error?: string }>>()

  function getAccounts(): MailAccountConfig[] {
    return loadDiscoveredAccounts({ envPath, dataDir })
  }

  function findAccount(id: string): MailAccountConfig | undefined {
    return getAccounts().find(acc => acc.id === id)
  }

  async function syncAccount(account: MailAccountConfig, limit = 40): Promise<{ accountId: string, ok: boolean, synced: number, error?: string }> {
    if (account.sendOnly) {
      store.setSyncStatus(account.id, true, null)
      return { accountId: account.id, ok: true, synced: 0 }
    }
    const existing = inFlightSync.get(account.id)
    if (existing)
      return existing

    const task = (async () => {
      try {
        let synced = 0
        await withImapClient(account, async (client) => {
          const folders = await client.listFolders()
          store.saveFolders(account.id, folders)

          const targets: Array<{ name: string, role: FolderRole, max: number }> = [
            { name: 'INBOX', role: 'inbox', max: limit },
          ]
          const sent = folders.find(f => f.role === 'sent')
          if (sent)
            targets.push({ name: sent.name, role: 'sent', max: Math.min(limit, 25) })
          const archive = folders.find(f => f.role === 'archive')
          if (archive && archive.name !== 'INBOX')
            targets.push({ name: archive.name, role: 'archive', max: Math.min(limit, 20) })
          const trash = folders.find(f => f.role === 'trash')
          if (trash)
            targets.push({ name: trash.name, role: 'trash', max: Math.min(limit, 20) })

          for (const target of targets) {
            try {
              const summaries = await client.fetchRecentHeaders(target.name, target.max)
              store.upsertSummaries(account.id, target.name, target.role, summaries)
              synced += summaries.length
            }
            catch {}
          }
        })
        store.setSyncStatus(account.id, true, null)
        return { accountId: account.id, ok: true, synced }
      }
      catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        store.setSyncStatus(account.id, false, message)
        return { accountId: account.id, ok: false, synced: 0, error: message }
      }
      finally {
        inFlightSync.delete(account.id)
      }
    })()

    inFlightSync.set(account.id, task)
    return task
  }

  async function syncAllAccounts(limit = 40): Promise<Array<{ accountId: string, ok: boolean, synced: number, error?: string }>> {
    const accounts = getAccounts().filter(acc => !acc.sendOnly && acc.password.length > 0)
    // Bound concurrency to 2 accounts at a time to stay light on memory and sockets.
    const results: Array<{ accountId: string, ok: boolean, synced: number, error?: string }> = []
    for (let i = 0; i < accounts.length; i += 2) {
      const batch = accounts.slice(i, i + 2)
      const batchResults = await Promise.all(batch.map(acc => syncAccount(acc, limit)))
      results.push(...batchResults)
    }
    return results
  }

  function buildAccountSummaries(): AccountSummaryResponse[] {
    const accounts = getAccounts()
    const counts = store.countsByAccount()
    const statuses = store.getSyncStatuses()
    return accounts.map((acc) => {
      const c = counts[acc.id] ?? { inboxUnread: 0, inboxTotal: 0, starred: 0, sentTotal: 0 }
      const s = statuses[acc.id]
      return {
        ...toPublicAccount(acc),
        inboxUnread: c.inboxUnread,
        inboxTotal: c.inboxTotal,
        starred: c.starred,
        sentTotal: c.sentTotal,
        syncOk: s ? s.ok : true,
        lastSyncedAt: s?.lastSyncedAt ?? null,
        syncError: s?.error ?? null,
      }
    })
  }

  if (options.autoSyncOnBoot) {
    setTimeout(() => {
      void syncAllAccounts(35).catch(() => {})
    }, 400)
  }

  const handler = async (request: Request): Promise<Response> => {
    if (request.method === 'OPTIONS')
      return new Response(null, { status: 204, headers: json({}).headers })

    const url = new URL(request.url)
    const pathname = url.pathname

    if (pathname === '/api/desktop/health' && request.method === 'GET') {
      const accounts = buildAccountSummaries()
      return json({
        ok: true,
        service: 'mail-desktop-agent',
        envPath,
        envDetected: existsSync(envPath),
        accountCount: accounts.length,
        inboxAccounts: accounts.filter(a => !a.sendOnly).length,
        totalUnread: accounts.reduce((sum, a) => sum + a.inboxUnread, 0),
        syncing: inFlightSync.size > 0,
      })
    }

    if (pathname === '/api/desktop/accounts' && request.method === 'GET') {
      const accounts = buildAccountSummaries()
      return json({
        ok: true,
        envPath,
        envDetected: existsSync(envPath),
        accounts,
        totalUnread: accounts.reduce((sum, a) => sum + a.inboxUnread, 0),
        totalStarred: accounts.reduce((sum, a) => sum + a.starred, 0),
        syncing: inFlightSync.size > 0,
      })
    }

    if (pathname === '/api/desktop/accounts' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const email = String(body.email || '').trim()
      const password = String(body.password || '')
      if (!email || !email.includes('@'))
        return json({ ok: false, error: 'A valid email address is required.' }, 400)
      if (!password)
        return json({ ok: false, error: 'An account or app password is required.' }, 400)

      const saved = saveLocalAccount(dataDir, {
        label: body.label ? String(body.label) : undefined,
        name: body.name ? String(body.name) : undefined,
        email,
        username: body.username ? String(body.username) : undefined,
        password,
        provider: body.provider,
        imapHost: body.imapHost ? String(body.imapHost) : undefined,
        imapPort: body.imapPort ? Number(body.imapPort) : undefined,
        smtpHost: body.smtpHost ? String(body.smtpHost) : undefined,
        smtpPort: body.smtpPort ? Number(body.smtpPort) : undefined,
      })
      const syncResult = await syncAccount(saved, 30)
      return json({ ok: true, account: toPublicAccount(saved), sync: syncResult })
    }

    if (pathname.startsWith('/api/desktop/accounts/') && request.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/accounts/'.length))
      const removed = removeLocalAccount(dataDir, id)
      return json({ ok: removed }, removed ? 200 : 404)
    }

    if (pathname === '/api/desktop/accounts/test' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const account = findAccount(String(body.accountId || ''))
      if (!account)
        return json({ ok: false, error: 'Account not found.' }, 404)

      const result: { imap: { ok: boolean, folders?: number, error?: string }, smtp: { ok: boolean, error?: string } } = {
        imap: { ok: account.sendOnly },
        smtp: { ok: false },
      }

      if (!account.sendOnly) {
        try {
          const folders = await withImapClient(account, client => client.listFolders(), 15_000)
          store.saveFolders(account.id, folders)
          result.imap = { ok: true, folders: folders.length }
        }
        catch (err) {
          result.imap = { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }

      if (account.smtpHost) {
        try {
          await verifySmtpAccount(account, 15_000)
          result.smtp = { ok: true }
        }
        catch (err) {
          result.smtp = { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }
      return json({ ok: result.imap.ok && result.smtp.ok, accountId: account.id, ...result })
    }

    if (pathname === '/api/desktop/accounts/sync' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const limit = Math.min(Math.max(Number(body.limit || 40), 5), 100)
      if (body.accountId && body.accountId !== 'all') {
        const account = findAccount(String(body.accountId))
        if (!account)
          return json({ ok: false, error: 'Account not found.' }, 404)
        const result = await syncAccount(account, limit)
        return json({ ok: result.ok, results: [result], accounts: buildAccountSummaries() })
      }
      const results = await syncAllAccounts(limit)
      return json({
        ok: results.every(r => r.ok),
        results,
        accounts: buildAccountSummaries(),
      })
    }

    if (pathname === '/api/desktop/messages' && request.method === 'GET') {
      const accountId = url.searchParams.get('account') || 'all'
      const roleParam = (url.searchParams.get('folder') || 'inbox') as FolderRole | 'all'
      const search = url.searchParams.get('q') || ''
      const unreadOnly = url.searchParams.get('unread') === '1' || url.searchParams.get('unread') === 'true'
      const starredOnly = url.searchParams.get('starred') === '1' || roleParam === 'starred'
      const limit = Number.parseInt(url.searchParams.get('limit') || '100', 10)
      const items = store.listMessages({
        accountId,
        role: roleParam,
        search,
        unreadOnly,
        starredOnly,
        limit: Number.isFinite(limit) ? limit : 100,
      })
      const accountsById = Object.fromEntries(buildAccountSummaries().map(acc => [acc.id, acc]))
      return json({
        ok: true,
        items: items.map(item => ({
          ...item,
          accountEmail: accountsById[item.accountId]?.email ?? item.accountId,
          accountLabel: accountsById[item.accountId]?.label ?? item.accountId,
          accountColor: accountsById[item.accountId]?.color ?? '#075bb6',
        })),
      })
    }

    const msgMatch = pathname.match(/^\/api\/desktop\/messages\/([^/]+)\/(\d+)$/)
    if (msgMatch && request.method === 'GET') {
      const accountId = decodeURIComponent(msgMatch[1]!)
      const uid = Number.parseInt(msgMatch[2]!, 10)
      const folder = url.searchParams.get('folder') || 'INBOX'
      const account = findAccount(accountId)
      if (!account)
        return json({ ok: false, error: 'Account not found.' }, 404)

      let cached = store.getMessage(accountId, folder, uid)
      if (!cached || cached.bodyText === null) {
        try {
          const full = await withImapClient(account, client => client.fetchFullMessage(folder, uid), 20_000)
          if (full) {
            const role = cached?.role ?? 'inbox'
            store.saveFullMessage(accountId, folder, role, full)
            cached = store.getMessage(accountId, folder, uid)
          }
        }
        catch (err) {
          if (!cached)
            return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502)
        }
      }
      if (!cached)
        return json({ ok: false, error: 'Message not found.' }, 404)

      return json({
        ok: true,
        message: {
          ...cached,
          accountEmail: account.email,
          accountLabel: account.label,
          accountColor: account.color,
        },
      })
    }

    if (pathname === '/api/desktop/messages/flags' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || '')
      const folder = String(body.folder || 'INBOX')
      const uid = Number(body.uid)
      const account = findAccount(accountId)
      if (!account || !Number.isFinite(uid))
        return json({ ok: false, error: 'Invalid account or message UID.' }, 400)

      const isRead = typeof body.isRead === 'boolean' ? body.isRead : undefined
      const isStarred = typeof body.isStarred === 'boolean' ? body.isStarred : undefined
      store.updateFlags(accountId, folder, uid, { isRead, isStarred })

      if (!account.sendOnly) {
        try {
          await withImapClient(account, async (client) => {
            if (isRead !== undefined)
              await client.setFlag(folder, uid, '\\Seen', isRead)
            if (isStarred !== undefined)
              await client.setFlag(folder, uid, '\\Flagged', isStarred)
          })
        }
        catch (err) {
          return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502)
        }
      }
      return json({ ok: true, accounts: buildAccountSummaries() })
    }

    if (pathname === '/api/desktop/messages/move' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || '')
      const fromFolder = String(body.folder || 'INBOX')
      const uid = Number(body.uid)
      const targetRole = String(body.targetRole || 'archive') as FolderRole
      const account = findAccount(accountId)
      if (!account || !Number.isFinite(uid))
        return json({ ok: false, error: 'Invalid account or message UID.' }, 400)

      const targetFolder = store.resolveFolderName(accountId, targetRole)
      if (!targetFolder)
        return json({ ok: false, error: `No ${targetRole} folder found for ${account.email}.` }, 404)

      if (!account.sendOnly) {
        try {
          await withImapClient(account, client => client.moveMessage(fromFolder, uid, targetFolder))
        }
        catch (err) {
          return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502)
        }
      }
      store.moveCachedMessage(accountId, fromFolder, uid, targetFolder, targetRole)
      return json({ ok: true, targetFolder, accounts: buildAccountSummaries() })
    }

    if (pathname === '/api/desktop/send' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const account = findAccount(String(body.accountId || ''))
      if (!account)
        return json({ ok: false, error: 'Select a sender account.' }, 400)
      const to = parseRecipientField(body.to)
      const cc = parseRecipientField(body.cc)
      const subject = String(body.subject || '').trim()
      const text = String(body.text || '').trim()
      if (to.length === 0)
        return json({ ok: false, error: 'Enter at least one recipient in To.' }, 400)
      if (!subject && !text)
        return json({ ok: false, error: 'Add a subject or message body before sending.' }, 400)

      try {
        const sent = await sendSmtpMessage(account, {
          to,
          cc,
          subject: subject || '(No subject)',
          text,
          inReplyTo: body.inReplyTo ? String(body.inReplyTo) : undefined,
          references: body.references ? String(body.references) : undefined,
        })

        // Custom IMAP servers do not always auto-save sent mail; append to Sent if present.
        if (!account.sendOnly && account.provider === 'custom') {
          const sentFolder = store.resolveFolderName(account.id, 'sent')
          if (sentFolder) {
            void withImapClient(account, client => client.appendMessage(sentFolder, sent.raw)).catch(() => {})
          }
        }
        return json({ ok: true, messageId: sent.messageId, from: account.email, accepted: sent.accepted })
      }
      catch (err) {
        return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502)
      }
    }

    return json({ ok: false, error: `Unknown desktop agent route: ${pathname}` }, 404)
  }

  return {
    handler,
    store,
    syncAllAccounts,
    syncAccount,
    getAccounts,
    buildAccountSummaries,
    close: () => store.close(),
  }
}

const defaultAgent = createMailDesktopAgent({ autoSyncOnBoot: true })
export default defaultAgent.handler
