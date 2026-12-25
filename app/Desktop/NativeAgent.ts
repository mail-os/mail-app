import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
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
import { sanitizeDownloadFilename } from './mime'
import { sendSmtpMessage, verifySmtpAccount } from './smtp-client'

export interface MailDesktopAgentOptions {
  dataDir?: string
  envPath?: string
  dbPath?: string
  downloadsDir?: string
  autoSyncOnBoot?: boolean
  enableNotifications?: boolean
}

export interface AccountSummaryResponse extends PublicMailAccount {
  inboxUnread: number
  inboxTotal: number
  starred: number
  sentTotal: number
  junkTotal: number
  trashTotal: number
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

function uniqueDownloadPath(dir: string, filename: string): string {
  const safe = sanitizeDownloadFilename(filename)
  const ext = extname(safe)
  const stem = ext ? safe.slice(0, -ext.length) : safe
  let candidate = join(dir, safe)
  let n = 1
  while (existsSync(candidate) && n < 500) {
    candidate = join(dir, `${stem} (${n})${ext}`)
    n++
  }
  return candidate
}

function notifyMacosNewMail(title: string, subtitle: string, body: string): void {
  if (process.platform !== 'darwin')
    return
  const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ').slice(0, 140)
  const script = `display notification "${esc(body)}" with title "${esc(title)}" subtitle "${esc(subtitle)}"`
  try {
    Bun.spawn(['/usr/bin/osascript', '-e', script], { stdout: 'ignore', stderr: 'ignore' })
  }
  catch {}
}

export function createMailDesktopAgent(options: MailDesktopAgentOptions = {}) {
  const dataDir = options.dataDir ?? defaultMailDataDir()
  const downloadsDir = options.downloadsDir ?? join(homedir(), 'Downloads')
  mkdirSync(dataDir, { recursive: true })
  const envPath = options.envPath ?? defaultMailAccountsEnvPath()
  const store = new MailCacheStore(options.dbPath ?? defaultMailCacheDbPath(dataDir))
  const inFlightSync = new Map<string, Promise<{ accountId: string, ok: boolean, synced: number, newUnread: number, error?: string }>>()
  const notifyEnabled = options.enableNotifications ?? (options.autoSyncOnBoot === true)
  let backgroundTimer: ReturnType<typeof setInterval> | null = null

  function getAccounts(): MailAccountConfig[] {
    return loadDiscoveredAccounts({ envPath, dataDir })
  }

  function findAccount(id: string): MailAccountConfig | undefined {
    return getAccounts().find(acc => acc.id === id)
  }

  async function syncAccount(account: MailAccountConfig, limit = 40): Promise<{
    accountId: string
    ok: boolean
    synced: number
    newUnread: number
    error?: string
  }> {
    if (account.sendOnly) {
      store.setSyncStatus(account.id, true, null)
      return { accountId: account.id, ok: true, synced: 0, newUnread: 0 }
    }
    const existing = inFlightSync.get(account.id)
    if (existing)
      return existing

    const task = (async () => {
      try {
        let synced = 0
        let newUnread = 0
        await withImapClient(account, async (client) => {
          const folders = await client.listFolders()
          store.saveFolders(account.id, folders)

          const targets: Array<{ name: string, role: FolderRole, max: number }> = [
            { name: 'INBOX', role: 'inbox', max: limit },
          ]
          const sent = folders.find(f => f.role === 'sent')
          if (sent)
            targets.push({ name: sent.name, role: 'sent', max: Math.min(limit, 25) })
          const drafts = folders.find(f => f.role === 'drafts')
          if (drafts)
            targets.push({ name: drafts.name, role: 'drafts', max: Math.min(limit, 15) })
          const archive = folders.find(f => f.role === 'archive')
          if (archive && archive.name !== 'INBOX')
            targets.push({ name: archive.name, role: 'archive', max: Math.min(limit, 20) })
          const junk = folders.find(f => f.role === 'junk')
          if (junk)
            targets.push({ name: junk.name, role: 'junk', max: Math.min(limit, 15) })
          const trash = folders.find(f => f.role === 'trash')
          if (trash)
            targets.push({ name: trash.name, role: 'trash', max: Math.min(limit, 20) })

          for (const target of targets) {
            try {
              const summaries = await client.fetchRecentHeaders(target.name, target.max)
              const fresh = store.upsertSummaries(account.id, target.name, target.role, summaries)
              synced += summaries.length
              if (fresh.length > 0) {
                newUnread += fresh.length
                if (notifyEnabled) {
                  const first = fresh[0]!
                  const subtitle = fresh.length === 1
                    ? `${first.fromName} (${account.label})`
                    : `${fresh.length} new messages (${account.label})`
                  notifyMacosNewMail('Mail', subtitle, first.subject)
                }
              }
            }
            catch {}
          }
        })
        store.setSyncStatus(account.id, true, null)
        return { accountId: account.id, ok: true, synced, newUnread }
      }
      catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        store.setSyncStatus(account.id, false, message)
        return { accountId: account.id, ok: false, synced: 0, newUnread: 0, error: message }
      }
      finally {
        inFlightSync.delete(account.id)
      }
    })()

    inFlightSync.set(account.id, task)
    return task
  }

  async function syncAllAccounts(limit = 40): Promise<Array<{
    accountId: string
    ok: boolean
    synced: number
    newUnread: number
    error?: string
  }>> {
    const accounts = getAccounts().filter(acc => !acc.sendOnly && acc.password.length > 0)
    const results: Array<{ accountId: string, ok: boolean, synced: number, newUnread: number, error?: string }> = []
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
      const c = counts[acc.id] ?? {
        inboxUnread: 0,
        inboxTotal: 0,
        starred: 0,
        sentTotal: 0,
        junkTotal: 0,
        trashTotal: 0,
      }
      const s = statuses[acc.id]
      return {
        ...toPublicAccount(acc),
        inboxUnread: c.inboxUnread,
        inboxTotal: c.inboxTotal,
        starred: c.starred,
        sentTotal: c.sentTotal,
        junkTotal: c.junkTotal,
        trashTotal: c.trashTotal,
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
    backgroundTimer = setInterval(() => {
      if (inFlightSync.size === 0)
        void syncAllAccounts(30).catch(() => {})
    }, 120_000)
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
        draftCount: store.draftCount(),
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
        draftCount: store.draftCount(),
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
        return json({ ok: result.ok, results: [result], accounts: buildAccountSummaries(), draftCount: store.draftCount() })
      }
      const results = await syncAllAccounts(limit)
      return json({
        ok: results.every(r => r.ok),
        results,
        accounts: buildAccountSummaries(),
        draftCount: store.draftCount(),
      })
    }

    // Drafts CRUD
    if (pathname === '/api/desktop/drafts' && request.method === 'GET') {
      return json({ ok: true, drafts: store.listDrafts() })
    }

    if (pathname === '/api/desktop/drafts' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const draft = store.saveDraft({
        id: body.id ? String(body.id) : undefined,
        accountId: String(body.accountId || ''),
        toText: String(body.to || body.toText || ''),
        ccText: String(body.cc || body.ccText || ''),
        subject: String(body.subject || ''),
        body: String(body.body || body.text || ''),
        inReplyTo: String(body.inReplyTo || ''),
        references: String(body.references || ''),
      })
      return json({ ok: true, draft, draftCount: store.draftCount() })
    }

    if (pathname.startsWith('/api/desktop/drafts/') && request.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/drafts/'.length))
      const deleted = store.deleteDraft(id)
      return json({ ok: deleted, draftCount: store.draftCount() }, deleted ? 200 : 404)
    }

    if (pathname === '/api/desktop/messages' && request.method === 'GET') {
      const accountId = url.searchParams.get('account') || 'all'
      const roleParam = (url.searchParams.get('folder') || 'inbox') as FolderRole | 'all'
      const search = url.searchParams.get('q') || ''
      const unreadOnly = url.searchParams.get('unread') === '1' || url.searchParams.get('unread') === 'true'
      const starredOnly = url.searchParams.get('starred') === '1' || roleParam === 'starred'
      const limit = Number.parseInt(url.searchParams.get('limit') || '120', 10)
      const items = store.listMessages({
        accountId,
        role: roleParam,
        search,
        unreadOnly,
        starredOnly,
        limit: Number.isFinite(limit) ? limit : 120,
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

    // Save attachment to ~/Downloads and optionally reveal in Finder
    const attMatch = pathname.match(/^\/api\/desktop\/messages\/([^/]+)\/(\d+)\/attachments\/(\d+)\/save$/)
    if (attMatch && request.method === 'POST') {
      const accountId = decodeURIComponent(attMatch[1]!)
      const uid = Number.parseInt(attMatch[2]!, 10)
      const index = Number.parseInt(attMatch[3]!, 10)
      const body = await readJsonBody(request)
      const folder = String(body.folder || url.searchParams.get('folder') || 'INBOX')
      const reveal = body.reveal !== false
      const account = findAccount(accountId)
      if (!account)
        return json({ ok: false, error: 'Account not found.' }, 404)

      try {
        const extracted = await withImapClient(account, client => client.fetchAttachment(folder, uid, index), 30_000)
        if (!extracted)
          return json({ ok: false, error: 'Attachment not found in message.' }, 404)
        mkdirSync(downloadsDir, { recursive: true })
        const outPath = uniqueDownloadPath(downloadsDir, extracted.filename)
        writeFileSync(outPath, extracted.content)
        if (reveal && process.platform === 'darwin') {
          try {
            Bun.spawn(['/usr/bin/open', '-R', outPath], { stdout: 'ignore', stderr: 'ignore' })
          }
          catch {}
        }
        return json({ ok: true, filename: extracted.filename, path: outPath, size: extracted.content.length })
      }
      catch (err) {
        return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502)
      }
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

      const thread = store.getThreadMessages(accountId, cached.threadKey).map(item => ({
        ...item,
        accountEmail: account.email,
        accountLabel: account.label,
        accountColor: account.color,
      }))

      return json({
        ok: true,
        message: {
          ...cached,
          accountEmail: account.email,
          accountLabel: account.label,
          accountColor: account.color,
        },
        thread,
      })
    }

    if (pathname === '/api/desktop/messages/mark-all-read' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const targetAccountId = String(body.accountId || 'all')
      const role = (body.folder || 'inbox') as FolderRole
      const targets = targetAccountId === 'all'
        ? getAccounts().filter(a => !a.sendOnly)
        : getAccounts().filter(a => a.id === targetAccountId && !a.sendOnly)

      let updated = 0
      for (const acc of targets) {
        const unreadRows = store.getUnreadMessagesByAccount(acc.id, role)
        updated += store.markRoleRead(acc.id, role)
        if (unreadRows.length > 0 && acc.password) {
          const byFolder = new Map<string, number[]>()
          for (const row of unreadRows) {
            const list = byFolder.get(row.folder) ?? []
            list.push(row.uid)
            byFolder.set(row.folder, list)
          }
          void withImapClient(acc, async (client) => {
            for (const [folderName, uids] of byFolder)
              await client.setFlagBatch(folderName, uids, '\\Seen', true)
          }).catch(() => {})
        }
      }
      return json({ ok: true, updated, accounts: buildAccountSummaries() })
    }

    if (pathname === '/api/desktop/messages/empty-trash' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const targetAccountId = String(body.accountId || 'all')
      const targets = targetAccountId === 'all'
        ? getAccounts().filter(a => !a.sendOnly)
        : getAccounts().filter(a => a.id === targetAccountId && !a.sendOnly)

      let removed = 0
      for (const acc of targets) {
        const trashFolder = store.resolveFolderName(acc.id, 'trash')
        removed += store.clearRole(acc.id, 'trash')
        if (trashFolder && acc.password) {
          try {
            await withImapClient(acc, client => client.emptyFolder(trashFolder))
          }
          catch {}
        }
      }
      return json({ ok: true, removed, accounts: buildAccountSummaries() })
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

        if (body.draftId)
          store.deleteDraft(String(body.draftId))

        if (!account.sendOnly && account.provider === 'custom') {
          const sentFolder = store.resolveFolderName(account.id, 'sent')
          if (sentFolder)
            void withImapClient(account, client => client.appendMessage(sentFolder, sent.raw)).catch(() => {})
        }
        return json({
          ok: true,
          messageId: sent.messageId,
          from: account.email,
          accepted: sent.accepted,
          draftCount: store.draftCount(),
        })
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
    close: () => {
      if (backgroundTimer)
        clearInterval(backgroundTimer)
      store.close()
    },
  }
}

const defaultAgent = createMailDesktopAgent({ autoSyncOnBoot: true })
export default defaultAgent.handler
