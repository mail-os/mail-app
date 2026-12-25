import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import process from 'node:process'
import { createSseChannelHub, toSafeCsv } from '@stacksjs/security'
import type { MailAccountConfig, PublicMailAccount } from './accounts'
import {
  defaultMailAccountsEnvPath,
  loadDiscoveredAccounts,
  removeLocalAccount,
  saveLocalAccount,
  toPublicAccount,
  updateAccountOAuthToken,
} from './accounts'
import type { DesktopAiConfig } from './ai-service'
import {
  askAiOverEmails,
  buildLocalVoiceStyle,
  completeEmailGhostText,
  createLocalMailMcpServer,
  discoverLocalAi,
  generateAutoDraft,
  generateCatchUpDigest,
  generateInstantReplies,
  loadAiApiKey,
  rewriteEmailText,
  saveAiApiKey,
  summarizeThreadWithAi,
  translateEmailWithAi,
} from './ai-service'
import type { RsvpPartstat } from './calendar-ics'
import { buildCalendarRsvpIcs, computeAvailableSlots, findInviteConflicts, parseNaturalDate } from './calendar-ics'
import type { GatekeeperDecision, MessageCategory } from './classifier'
import {
  checkAttachmentSizeGuard,
  checkForgottenAttachment,
  checkRecipientGuardrails,
  detectPhishingSignals,
  estimateReadingTimeMin,
  extractActionItems,
  extractReceiptSummary,
  inspectAttachmentSafety,
  scanOutgoingTextForSecrets,
  suggestOptimalSendTime,
} from './html-blocks'
import type { FolderRole } from './imap-client'
import { withImapClient } from './imap-client'
import { ImapRealtimePool } from './imap-pool'
import { defaultMailCacheDbPath, MailCacheStore } from './mail-store'
import type { OutgoingAttachment } from './mime'
import { computeThreadKey, guessContentType, markdownToEmailHtml, sanitizeDownloadFilename } from './mime'
import type { OAuthMailProvider } from './oauth'
import {
  buildOAuthAuthorizeUrl,
  createPkcePair,
  exchangeOAuthAuthorizationCode,
  refreshOAuthAccessToken,
} from './oauth'
import { sendSmtpMessage, verifySmtpAccount } from './smtp-client'

export interface MailDesktopAgentOptions {
  dataDir?: string
  envPath?: string
  dbPath?: string
  downloadsDir?: string
  autoSyncOnBoot?: boolean
  enableNotifications?: boolean
  enableIdlePush?: boolean
}

export interface AccountSummaryResponse extends PublicMailAccount {
  inboxUnread: number
  inboxTotal: number
  starred: number
  sentTotal: number
  junkTotal: number
  trashTotal: number
  signature: string
  workspace: 'work' | 'personal' | 'other'
  displayName: string
  aliases: string[]
  quietHoursStart: string
  quietHoursEnd: string
  syncOk: boolean
  lastSyncedAt: string | null
  syncError: string | null
}

const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024

function defaultMailDataDir(): string {
  const fromEnv = process.env.STACKS_DESKTOP_DATA_DIR?.trim()
  if (fromEnv)
    return fromEnv
  const home = homedir()
  if (process.platform === 'darwin')
    return join(home, 'Library', 'Application Support', 'Mail')
  return join(home, '.local', 'share', 'mail-app')
}

function isAllowedLoopbackOrigin(origin: string | null): boolean {
  if (!origin || origin === 'null')
    return true
  try {
    const parsed = new URL(origin)
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
  }
  catch {
    return false
  }
}

function json(data: unknown, status = 200, requestOrigin?: string | null): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  }
  if (requestOrigin && isAllowedLoopbackOrigin(requestOrigin) && requestOrigin !== 'null') {
    headers['Access-Control-Allow-Origin'] = requestOrigin
    headers.Vary = 'Origin'
    headers['Access-Control-Allow-Methods'] = 'GET, POST, DELETE, OPTIONS'
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Accept, Authorization'
  }
  return new Response(JSON.stringify(data), { status, headers })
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

function isInQuietHours(start: string, end: string, now = new Date()): boolean {
  if (!start || !end || !/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end))
    return false
  const [sh, sm] = start.split(':').map(Number)
  const [eh, em] = end.split(':').map(Number)
  const cur = now.getHours() * 60 + now.getMinutes()
  const s = sh! * 60 + sm!
  const e = eh! * 60 + em!
  return s <= e ? (cur >= s && cur <= e) : (cur >= s || cur <= e)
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

function loadOutgoingAttachments(paths: unknown): OutgoingAttachment[] {
  if (!Array.isArray(paths) || paths.length === 0)
    return []
  const attachments: OutgoingAttachment[] = []
  let totalBytes = 0
  for (const rawPath of paths) {
    const filePath = String(rawPath || '').trim()
    if (!filePath || !existsSync(filePath))
      throw new Error(`Attachment not found: ${filePath}`)
    const stat = statSync(filePath)
    if (!stat.isFile())
      continue
    totalBytes += stat.size
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES)
      throw new Error('Total attachment size exceeds 25 MB limit.')
    const filename = basename(filePath)
    attachments.push({
      filename,
      contentType: guessContentType(filename),
      content: readFileSync(filePath),
    })
  }
  return attachments
}

async function pickMacosFiles(): Promise<Array<{ filename: string, path: string, size: number, contentType: string }>> {
  if (process.platform !== 'darwin')
    return []
  const script = `
    set chosen to choose file with prompt "Attach files to Mail message" with multiple selections allowed
    set out to ""
    repeat with f in chosen
      set out to out & (POSIX path of f) & linefeed
    end repeat
    return out
  `
  const proc = Bun.spawn(['/usr/bin/osascript', '-e', script], { stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
  if (code !== 0)
    return []
  const picked: Array<{ filename: string, path: string, size: number, contentType: string }> = []
  for (const line of stdout.split(/\r?\n/)) {
    const filePath = line.trim()
    if (!filePath || !existsSync(filePath))
      continue
    const stat = statSync(filePath)
    if (!stat.isFile())
      continue
    const filename = basename(filePath)
    picked.push({
      filename,
      path: filePath,
      size: stat.size,
      contentType: guessContentType(filename),
    })
  }
  return picked
}

async function saveMacosClipboardImage(scratchDir: string): Promise<{ filename: string, path: string, size: number, contentType: string } | null> {
  if (process.platform !== 'darwin')
    return null
  mkdirSync(scratchDir, { recursive: true })
  const outPath = join(scratchDir, `screenshot-${Date.now()}.png`)
  const script = `
    try
      set imgData to the clipboard as «class PNGf»
      set outFile to open for access POSIX file "${outPath.replace(/"/g, '\\"')}" with write permission
      set eof outFile to 0
      write imgData to outFile
      close access outFile
      return "OK"
    on error
      return "NONE"
    end try
  `
  const proc = Bun.spawn(['/usr/bin/osascript', '-e', script], { stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
  if (code !== 0 || stdout.trim() !== 'OK' || !existsSync(outPath))
    return null
  const stat = statSync(outPath)
  if (stat.size <= 0)
    return null
  return { filename: basename(outPath), path: outPath, size: stat.size, contentType: 'image/png' }
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function createMailDesktopAgent(options: MailDesktopAgentOptions = {}) {
  const dataDir = options.dataDir ?? defaultMailDataDir()
  const downloadsDir = options.downloadsDir ?? join(homedir(), 'Downloads')
  mkdirSync(dataDir, { recursive: true })
  const envPath = options.envPath ?? defaultMailAccountsEnvPath()
  const store = new MailCacheStore(options.dbPath ?? defaultMailCacheDbPath(dataDir))
  const sseHub = createSseChannelHub({ maxBufferPerTenant: 80, maxSubscribersPerTenant: 12, heartbeatIntervalMs: 25_000 })
  const inFlightSync = new Map<string, Promise<{ accountId: string, ok: boolean, synced: number, newUnread: number, error?: string }>>()
  const pendingOAuthFlows = new Map<string, {
    provider: OAuthMailProvider
    clientId: string
    clientSecret?: string
    codeVerifier: string
    redirectUri: string
    emailHint?: string
    label?: string
    createdAtMs: number
  }>()

  async function ensureFreshAccount(account: MailAccountConfig): Promise<MailAccountConfig> {
    if (
      account.authMode !== 'xoauth2'
      || !account.oauthRefreshToken
      || !account.oauthClientId
      || (account.provider !== 'gmail' && account.provider !== 'outlook')
    ) {
      return account
    }
    const expiresAt = account.oauthExpiresAtMs ?? 0
    if (expiresAt > Date.now() + 120_000 && account.password)
      return account
    try {
      const refreshed = await refreshOAuthAccessToken({
        provider: account.provider,
        clientId: account.oauthClientId,
        refreshToken: account.oauthRefreshToken,
      })
      const nextExpiresAt = Date.now() + refreshed.expiresInSec * 1000
      updateAccountOAuthToken(dataDir, account.id, {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        expiresAtMs: nextExpiresAt,
      })
      return {
        ...account,
        password: refreshed.accessToken,
        oauthRefreshToken: refreshed.refreshToken ?? account.oauthRefreshToken,
        oauthExpiresAtMs: nextExpiresAt,
      }
    }
    catch {
      return account
    }
  }

  const realtimePool = new ImapRealtimePool(ensureFreshAccount)

  async function withFreshImap<T>(
    account: MailAccountConfig,
    fn: Parameters<typeof withImapClient<T>>[1],
    timeoutMs?: number,
  ): Promise<T> {
    const fresh = await ensureFreshAccount(account)
    return withImapClient(fresh, fn, timeoutMs)
  }

  async function sendFreshSmtp(
    account: MailAccountConfig,
    payload: Parameters<typeof sendSmtpMessage>[1],
  ) {
    const fresh = await ensureFreshAccount(account)
    return sendSmtpMessage(fresh, payload)
  }

  async function verifyFreshSmtp(account: MailAccountConfig, timeoutMs?: number): Promise<void> {
    const fresh = await ensureFreshAccount(account)
    return verifySmtpAccount(fresh, timeoutMs)
  }

  async function runProactiveAutoDrafts(limit = 3): Promise<{ drafted: number, threadKeys: string[] }> {
    const cfg = store.getAiConfig()
    if (!cfg.autoDrafts)
      return { drafted: 0, threadKeys: [] }
    const candidates = store.listMessages({ role: 'inbox', splitId: 'important', unreadOnly: true, limit: 15 })
      .filter(m => !m.isMuted && (m.category === 'people' || m.isVip))
    const apiKey = loadAiApiKey(cfg.provider)
    const voice = [cfg.voiceStyleNotes, buildLocalVoiceStyle(store.getSentBodySamples(12))].filter(Boolean).join('\n')
    const threadKeys: string[] = []
    for (const msg of candidates) {
      if (threadKeys.length >= limit)
        break
      const existing = store.getThreadAiCache(msg.threadKey, msg.uid)
      if (existing?.autoDraft)
        continue
      const bodyText = msg.bodyText || msg.snippet || ''
      if (!bodyText.trim())
        continue
      try {
        const draft = await generateAutoDraft(
          cfg,
          apiKey,
          msg.subject,
          msg.fromName,
          bodyText,
          voice,
          '',
        )
        if (draft.trim()) {
          store.saveThreadAiCache({
            threadKey: msg.threadKey,
            latestUid: msg.uid,
            autoDraft: draft.trim(),
          })
          threadKeys.push(msg.threadKey)
          emitDesktopEvent('mail:auto-draft-ready', {
            accountId: msg.accountId,
            folder: msg.folder,
            uid: msg.uid,
            threadKey: msg.threadKey,
          })
        }
      }
      catch {}
    }
    return { drafted: threadKeys.length, threadKeys }
  }
  const notifyEnabled = options.enableNotifications ?? (options.autoSyncOnBoot === true)
  let backgroundTimer: ReturnType<typeof setInterval> | null = null
  let schedulerTimer: ReturnType<typeof setInterval> | null = null
  let activeSpeechProc: ReturnType<typeof Bun.spawn> | null = null

  const mcpServer = createLocalMailMcpServer({
    searchEmails: (q, limit) => store.listMessages({ role: 'all', search: q, limit }).map(m => ({
      accountId: m.accountId,
      folder: m.folder,
      uid: m.uid,
      fromName: m.fromName,
      fromEmail: m.fromEmail,
      subject: m.subject,
      snippet: m.snippet,
      date: m.date,
    })),
    getThread: (accountId, folder, uid) => {
      const msg = store.getMessage(accountId, folder, uid)
      if (!msg)
        return []
      const list = store.getThreadMessages(accountId, msg.threadKey)
      return (list.length > 0 ? list : [msg]).map(m => ({ fromName: m.fromName, date: m.date, bodyText: m.bodyText, snippet: m.snippet }))
    },
    createDraft: input => store.saveDraft({
      accountId: input.accountId || getAccounts()[0]?.id || '',
      toText: input.to,
      subject: input.subject,
      body: input.body,
    }),
    getBriefing: () => ({
      unreadImportant: store.listMessages({ role: 'inbox', splitId: 'important', unreadOnly: true, limit: 8 }).map(m => ({ from: m.fromName, subject: m.subject, snippet: m.snippet })),
      followUps: store.listFollowUps(),
      events: store.listCalendarInvites(2),
    }),
  })

  function emitDesktopEvent(event: string, data: unknown): void {
    sseHub.publish('desktop', event, data)
  }

  function getAccounts(): MailAccountConfig[] {
    return loadDiscoveredAccounts({ envPath, dataDir })
  }

  function findAccount(id: string): MailAccountConfig | undefined {
    return getAccounts().find(acc => acc.id === id)
  }

  function ownAccountEmailsSet(): Set<string> {
    return new Set(getAccounts().map(a => a.email.trim().toLowerCase()).filter(Boolean))
  }

  async function flushPendingImapOps(): Promise<number> {
    const ops = store.listPendingOps(30)
    let flushed = 0
    for (const op of ops) {
      if (op.retryCount >= 8)
        continue
      const account = findAccount(op.accountId)
      if (!account || account.sendOnly || !account.password) {
        store.markPendingOpDone(op.id)
        continue
      }
      try {
        const payload = JSON.parse(op.payloadJson) as Record<string, any>
        await withFreshImap(account, async (client) => {
          if (op.opType === 'flags') {
            if (payload.isRead !== undefined)
              await client.setFlag(payload.folder, payload.uid, '\\Seen', Boolean(payload.isRead))
            if (payload.isStarred !== undefined)
              await client.setFlag(payload.folder, payload.uid, '\\Flagged', Boolean(payload.isStarred))
          }
          else if (op.opType === 'move') {
            await client.moveMessage(payload.fromFolder, payload.uid, payload.targetFolder)
          }
          else if (op.opType === 'batch_flags') {
            await client.setFlagBatch(payload.folder, payload.uids, payload.flag, Boolean(payload.enabled))
          }
          else if (op.opType === 'batch_move') {
            await client.moveMessageBatch(payload.fromFolder, payload.uids, payload.targetFolder)
          }
        }, 15_000)
        store.markPendingOpDone(op.id)
        flushed++
      }
      catch (err) {
        store.markPendingOpFailed(op.id, err instanceof Error ? err.message : String(err))
      }
    }
    if (flushed > 0)
      emitDesktopEvent('mail:queue-flushed', { flushed })
    return flushed
  }

  async function processScheduledAndSnoozed(): Promise<void> {
    const woken = store.wakeDueSnoozed()
    if (woken.length > 0) {
      emitDesktopEvent('mail:snooze-woke', { count: woken.length })
      if (notifyEnabled) {
        const first = woken[0]!
        notifyMacosNewMail('Mail', 'Snoozed message returned', `${first.fromName}: ${first.subject}`)
      }
    }

    const dueFollowUps = store.wakeDueFollowUps()
    if (dueFollowUps.length > 0) {
      emitDesktopEvent('mail:followup-due', { count: dueFollowUps.length })
      if (notifyEnabled) {
        const first = dueFollowUps[0]!
        notifyMacosNewMail('Mail', 'Follow-up reminder', `No reply yet: ${first.subject}`)
      }
    }

    const due = store.claimDueScheduled()
    for (const item of due) {
      const account = findAccount(item.accountId)
      if (!account) {
        store.markScheduledFailed(item.id, 'Sender account not found.')
        continue
      }
      try {
        const attachments = loadOutgoingAttachments(item.attachmentPaths)
        const sent = await sendFreshSmtp(account, {
          fromAlias: item.fromAlias && item.fromAlias.includes('@') ? item.fromAlias : undefined,
          to: parseRecipientField(item.toText),
          cc: parseRecipientField(item.ccText),
          bcc: parseRecipientField(item.bccText),
          subject: item.subject || '(No subject)',
          text: item.body,
          html: markdownToEmailHtml(item.body),
          inReplyTo: item.inReplyTo || undefined,
          references: item.references || undefined,
          attachments,
        })
        store.markScheduledSent(item.id)
        if (!account.sendOnly && account.provider === 'custom') {
          const sentFolder = store.resolveFolderName(account.id, 'sent')
          if (sentFolder)
            void withFreshImap(account, client => client.appendMessage(sentFolder, sent.raw)).catch(() => {})
        }
        emitDesktopEvent('mail:scheduled-sent', { id: item.id, subject: item.subject })
        if (notifyEnabled)
          notifyMacosNewMail('Mail', `Scheduled email sent (${account.label})`, item.subject || item.toText)
      }
      catch (err) {
        store.markScheduledFailed(item.id, err instanceof Error ? err.message : String(err))
      }
    }

    await flushPendingImapOps().catch(() => {})
  }

  async function syncAccount(account: MailAccountConfig, limit = 50): Promise<{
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
        const activeAccount = await ensureFreshAccount(account)
        let synced = 0
        let newUnread = 0
        const ownEmails = ownAccountEmailsSet()
        const prefs = store.getAccountPrefs()[activeAccount.id]
        const quietNow = Boolean(prefs && isInQuietHours(prefs.quietHoursStart, prefs.quietHoursEnd))

        await withFreshImap(activeAccount, async (client) => {
          const folders = await client.listFolders()
          store.saveFolders(account.id, folders)

          const targets: Array<{ name: string, role: FolderRole, max: number }> = [
            { name: 'INBOX', role: 'inbox', max: limit },
          ]
          const sent = folders.find(f => f.role === 'sent')
          if (sent)
            targets.push({ name: sent.name, role: 'sent', max: Math.min(limit, 30) })
          const drafts = folders.find(f => f.role === 'drafts')
          if (drafts)
            targets.push({ name: drafts.name, role: 'drafts', max: Math.min(limit, 15) })
          const archive = folders.find(f => f.role === 'archive')
          if (archive && archive.name !== 'INBOX')
            targets.push({ name: archive.name, role: 'archive', max: Math.min(limit, 25) })
          const junk = folders.find(f => f.role === 'junk')
          if (junk)
            targets.push({ name: junk.name, role: 'junk', max: Math.min(limit, 15) })
          const trash = folders.find(f => f.role === 'trash')
          if (trash)
            targets.push({ name: trash.name, role: 'trash', max: Math.min(limit, 20) })

          for (const target of targets) {
            try {
              const sel = await client.selectFolder(target.name)
              store.updateFolderUidValidity(account.id, target.name, sel.uidValidity)
              const summaries = await client.fetchRecentHeaders(target.name, target.max)
              const fresh = store.upsertSummaries(account.id, target.name, target.role, summaries, { ownAccountEmails: ownEmails })
              synced += summaries.length
              if (fresh.length > 0) {
                newUnread += fresh.length
                emitDesktopEvent('mail:new', { accountId: account.id, count: fresh.length, subject: fresh[0]!.subject })
                if (notifyEnabled && !quietNow) {
                  const first = fresh[0]!
                  const subtitle = fresh.length === 1
                    ? `${first.fromName} (${account.label})`
                    : `${fresh.length} new messages (${account.label})`
                  notifyMacosNewMail('Mail', subtitle, first.subject)
                }
                if (target.role === 'inbox' && store.getAiConfig().autoDrafts)
                  void runProactiveAutoDrafts(2).catch(() => {})
              }
            }
            catch {}
          }
        })
        store.setSyncStatus(account.id, true, null)
        emitDesktopEvent('mail:sync', { accountId: account.id, synced, newUnread })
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

  async function syncAllAccounts(limit = 50): Promise<Array<{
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
    const prefs = store.getAccountPrefs()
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
      const p = prefs[acc.id]
      return {
        ...toPublicAccount(acc),
        color: p?.color || acc.color,
        name: p?.displayName || acc.name,
        inboxUnread: c.inboxUnread,
        inboxTotal: c.inboxTotal,
        starred: c.starred,
        sentTotal: c.sentTotal,
        junkTotal: c.junkTotal,
        trashTotal: c.trashTotal,
        signature: p?.signature ?? '',
        workspace: p?.workspace ?? 'work',
        displayName: p?.displayName ?? acc.name,
        aliases: p?.aliases ?? [],
        quietHoursStart: p?.quietHoursStart ?? '',
        quietHoursEnd: p?.quietHoursEnd ?? '',
        syncOk: s ? s.ok : true,
        lastSyncedAt: s?.lastSyncedAt ?? null,
        syncError: s?.error ?? null,
      }
    })
  }

  if (options.autoSyncOnBoot) {
    setTimeout(() => {
      void syncAllAccounts(45).then(() => {
        if (options.enableIdlePush !== false) {
          realtimePool.startIdleWatchers(getAccounts(), async (acc) => {
            await syncAccount(acc, 25)
          })
        }
      }).catch(() => {})
    }, 350)
    backgroundTimer = setInterval(() => {
      if (inFlightSync.size === 0)
        void syncAllAccounts(35).catch(() => {})
    }, 120_000)
    schedulerTimer = setInterval(() => {
      void processScheduledAndSnoozed().catch(() => {})
    }, 25_000)
  }

  const handler = async (request: Request): Promise<Response> => {
    const origin = request.headers.get('origin')
    if (!isAllowedLoopbackOrigin(origin))
      return json({ ok: false, error: 'Cross-origin request blocked by Mail desktop security policy.' }, 403)

    if (request.method === 'OPTIONS')
      return new Response(null, { status: 204, headers: json({}, 200, origin).headers })

    const url = new URL(request.url)
    const pathname = url.pathname
    const reply = (data: unknown, status = 200) => json(data, status, origin)

    // Real-time SSE push stream powered by `@stacksjs/security`
    if (pathname === '/api/desktop/events' && request.method === 'GET') {
      return sseHub.createResponse('desktop', {
        lastEventId: request.headers.get('last-event-id'),
        signal: request.signal,
      })
    }

    if (pathname === '/api/desktop/health' && request.method === 'GET') {
      const accounts = buildAccountSummaries()
      return reply({
        ok: true,
        service: 'mail-desktop-agent',
        envPath,
        envDetected: existsSync(envPath),
        accountCount: accounts.length,
        inboxAccounts: accounts.filter(a => !a.sendOnly).length,
        totalUnread: accounts.reduce((sum, a) => sum + a.inboxUnread, 0),
        draftCount: store.draftCount(),
        snoozedCount: store.snoozedCount(),
        scheduledCount: store.scheduledCount(),
        setAsideCount: store.setAsideCount(),
        pendingOps: store.pendingOpsCount(),
        gatekeeperEnabled: store.isGatekeeperEnabled(),
        gatekeeperPending: store.listGatekeeperPending().length,
        syncing: inFlightSync.size > 0,
      })
    }

    if (pathname === '/api/desktop/diagnostics' && request.method === 'GET') {
      return reply({
        ok: true,
        store: store.diagnostics(),
        idle: realtimePool.statuses(),
        sseSubscribers: sseHub.subscriberCount('desktop'),
      })
    }

    if (pathname === '/api/desktop/accounts' && request.method === 'GET') {
      const accounts = buildAccountSummaries()
      return reply({
        ok: true,
        envPath,
        envDetected: existsSync(envPath),
        accounts,
        totalUnread: accounts.reduce((sum, a) => sum + a.inboxUnread, 0),
        totalStarred: accounts.reduce((sum, a) => sum + a.starred, 0),
        draftCount: store.draftCount(),
        snoozedCount: store.snoozedCount(),
        scheduledCount: store.scheduledCount(),
        setAsideCount: store.setAsideCount(),
        pendingOps: store.pendingOpsCount(),
        gatekeeperEnabled: store.isGatekeeperEnabled(),
        gatekeeperPending: store.listGatekeeperPending().length,
        splitCounts: store.splitUnreadCounts(),
        syncing: inFlightSync.size > 0,
      })
    }

    if (pathname === '/api/desktop/account-prefs' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || '').trim()
      if (!accountId || !findAccount(accountId))
        return reply({ ok: false, error: 'Account not found.' }, 404)
      store.saveAccountPrefs(accountId, {
        ...(body.signature !== undefined ? { signature: String(body.signature) } : {}),
        ...(body.workspace !== undefined ? { workspace: body.workspace } : {}),
        ...(body.displayName !== undefined ? { displayName: String(body.displayName) } : {}),
        ...(body.color !== undefined ? { color: String(body.color) } : {}),
        ...(Array.isArray(body.aliases) ? { aliases: body.aliases.map(String) } : {}),
        ...(body.quietHoursStart !== undefined ? { quietHoursStart: String(body.quietHoursStart) } : {}),
        ...(body.quietHoursEnd !== undefined ? { quietHoursEnd: String(body.quietHoursEnd) } : {}),
      })
      return reply({ ok: true, accounts: buildAccountSummaries() })
    }

    if (pathname === '/api/desktop/folders' && request.method === 'GET') {
      const accountId = url.searchParams.get('account') || 'all'
      return reply({ ok: true, folders: store.listCustomFolders(accountId) })
    }

    // Splits CRUD & Mark-Split-Done
    if (pathname === '/api/desktop/splits' && request.method === 'GET') {
      const accountId = url.searchParams.get('account') || 'all'
      return reply({
        ok: true,
        splits: store.listSplits(),
        counts: store.splitUnreadCounts(accountId),
      })
    }

    if (pathname === '/api/desktop/splits' && request.method === 'POST') {
      const body = await readJsonBody(request)
      if (!String(body.name || '').trim())
        return reply({ ok: false, error: 'Split name is required.' }, 400)
      const split = store.saveCustomSplit({
        id: body.id ? String(body.id) : '',
        name: String(body.name),
        icon: body.icon ? String(body.icon) : 'sparkles',
        categories: Array.isArray(body.categories) ? body.categories : undefined,
        senders: Array.isArray(body.senders) ? body.senders.map(String) : undefined,
        domains: Array.isArray(body.domains) ? body.domains.map(String) : undefined,
        keywords: Array.isArray(body.keywords) ? body.keywords.map(String) : undefined,
        onlyVip: Boolean(body.onlyVip),
        autoArchive: Boolean(body.autoArchive),
      })
      return reply({ ok: true, split, splits: store.listSplits() })
    }

    if (pathname.startsWith('/api/desktop/splits/') && pathname.endsWith('/mark-done') && request.method === 'POST') {
      const splitId = decodeURIComponent(pathname.slice('/api/desktop/splits/'.length, -'/mark-done'.length))
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || 'all')
      const items = store.listMessages({ accountId, role: 'inbox', splitId, flat: true, limit: 200 })
      let archived = 0
      const byAccFolder = new Map<string, { accountId: string, folder: string, uids: number[] }>()
      for (const m of items) {
        const target = store.resolveFolderName(m.accountId, 'archive') || 'Archive'
        store.moveCachedMessage(m.accountId, m.folder, m.uid, target, 'archive')
        store.updateFlags(m.accountId, target, m.uid, { isRead: true })
        archived++
        const k = `${m.accountId}::${m.folder}`
        const g = byAccFolder.get(k) ?? { accountId: m.accountId, folder: m.folder, uids: [] }
        g.uids.push(m.uid)
        byAccFolder.set(k, g)
      }
      for (const g of byAccFolder.values()) {
        const acc = findAccount(g.accountId)
        const target = store.resolveFolderName(g.accountId, 'archive')
        if (acc && target && !acc.sendOnly && acc.password) {
          void withFreshImap(acc, async (client) => {
            await client.setFlagBatch(g.folder, g.uids, '\\Seen', true)
            await client.moveMessageBatch(g.folder, g.uids, target)
          }).catch(() => {
            store.enqueuePendingOp(g.accountId, 'batch_move', { fromFolder: g.folder, uids: g.uids, targetFolder: target })
          })
        }
      }
      return reply({ ok: true, archived, accounts: buildAccountSummaries(), splitCounts: store.splitUnreadCounts(accountId) })
    }

    if (pathname.startsWith('/api/desktop/splits/') && request.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/splits/'.length))
      return reply({ ok: store.deleteCustomSplit(id), splits: store.listSplits() })
    }

    // Spark Gatekeeper
    if (pathname === '/api/desktop/gatekeeper' && request.method === 'GET') {
      const accountId = url.searchParams.get('account') || 'all'
      return reply({
        ok: true,
        enabled: store.isGatekeeperEnabled(),
        pending: store.listGatekeeperPending(accountId),
      })
    }

    if (pathname === '/api/desktop/gatekeeper/toggle' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const enabled = store.setGatekeeperEnabled(Boolean(body.enabled))
      return reply({ ok: true, enabled })
    }

    if (pathname === '/api/desktop/gatekeeper/decide' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const senderKey = String(body.senderKey || body.email || '').trim().toLowerCase()
      const decision = String(body.decision || 'approved') as GatekeeperDecision
      const categoryOverride = body.categoryOverride ? String(body.categoryOverride) as MessageCategory : undefined
      if (!senderKey)
        return reply({ ok: false, error: 'Sender email or @domain is required.' }, 400)
      const rule = store.upsertSenderRule({
        senderKey,
        gatekeeper: decision,
        categoryOverride,
        isVip: body.isVip !== undefined ? Boolean(body.isVip) : undefined,
        autoArchive: body.autoArchive !== undefined ? Boolean(body.autoArchive) : undefined,
        customSplitId: body.customSplitId !== undefined ? body.customSplitId : undefined,
      })
      return reply({
        ok: true,
        rule,
        pending: store.listGatekeeperPending(),
        accounts: buildAccountSummaries(),
      })
    }

    // Contacts & Insights Sidebar
    if (pathname === '/api/desktop/contacts' && request.method === 'GET') {
      const q = url.searchParams.get('q') || ''
      const limit = Math.min(Math.max(Number.parseInt(url.searchParams.get('limit') || '10', 10) || 10, 1), 30)
      return reply({ ok: true, contacts: store.searchContacts(q, limit) })
    }

    if (pathname === '/api/desktop/contacts/profile' && request.method === 'GET') {
      const email = url.searchParams.get('email') || ''
      if (!email.trim())
        return reply({ ok: false, error: 'Email is required.' }, 400)
      return reply({ ok: true, profile: store.getContactProfile(email) })
    }

    if (pathname === '/api/desktop/contacts/note' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const email = String(body.email || '').trim()
      if (!email)
        return reply({ ok: false, error: 'Email is required.' }, 400)
      store.saveContactNote(email, String(body.note ?? ''))
      return reply({ ok: true, profile: store.getContactProfile(email) })
    }

    // Subscriptions & Files Hub
    if (pathname === '/api/desktop/subscriptions' && request.method === 'GET') {
      const accountId = url.searchParams.get('account') || 'all'
      return reply({ ok: true, subscriptions: store.listSubscriptions(accountId) })
    }

    if (pathname === '/api/desktop/files' && request.method === 'GET') {
      const accountId = url.searchParams.get('account') || 'all'
      const q = url.searchParams.get('q') || ''
      return reply({ ok: true, files: store.listFilesHub(accountId, q) })
    }

    // Natural-language Date Parser (Snooze / Send Later / Follow-Up)
    if (pathname === '/api/desktop/parse-date' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const parsed = parseNaturalDate(String(body.text || ''))
      return reply({
        ok: Boolean(parsed),
        dateMs: parsed ? parsed.getTime() : null,
        iso: parsed ? parsed.toISOString() : null,
        formatted: parsed ? parsed.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : null,
      })
    }

    // Compose Guardrails (Secret Leak Scanner + Forgotten Attachment + External Domain / Large Reply-All)
    if (pathname === '/api/desktop/compose/guardrails' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const text = String(body.text || '')
      const subject = String(body.subject || '')
      const attachmentCount = Number(body.attachmentCount || 0)
      const senderAccount = findAccount(String(body.accountId || ''))
      const secrets = scanOutgoingTextForSecrets(`${subject}\n${text}`)
      const forgottenAttachment = checkForgottenAttachment(text, attachmentCount)
      const recipients = checkRecipientGuardrails({
        senderEmail: senderAccount?.email || '',
        to: parseRecipientField(body.to),
        cc: parseRecipientField(body.cc),
        bcc: parseRecipientField(body.bcc),
      })
      const attachmentBytes = Number(body.attachmentBytes || 0)
      const sizeGuard = checkAttachmentSizeGuard(attachmentBytes)
      const sendTimeHint = suggestOptimalSendTime()
      return reply({
        ok: true,
        secrets,
        forgottenAttachment,
        ...recipients,
        attachmentTooLarge: sizeGuard.tooLarge,
        attachmentWarning: sizeGuard.warning,
        sendTimeHint,
      })
    }

    // Labels CRUD & Message Assignment (Superhuman L workflow)
    if (pathname === '/api/desktop/labels' && request.method === 'GET') {
      return reply({ ok: true, labels: store.listLabels() })
    }

    if (pathname === '/api/desktop/labels' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const name = String(body.name || '').trim()
      if (!name)
        return reply({ ok: false, error: 'Label name is required.' }, 400)
      const label = store.saveLabel({
        id: body.id ? String(body.id) : undefined,
        name,
        color: body.color ? String(body.color) : undefined,
      })
      return reply({ ok: true, label, labels: store.listLabels() })
    }

    if (pathname.startsWith('/api/desktop/labels/') && request.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/labels/'.length))
      const deleted = store.deleteLabel(id)
      return reply({ ok: deleted, labels: store.listLabels() }, deleted ? 200 : 404)
    }

    if (pathname === '/api/desktop/messages/labels' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || '')
      const folder = String(body.folder || 'INBOX')
      const uid = Number(body.uid)
      const labelId = String(body.labelId || '')
      if (!accountId || !Number.isFinite(uid) || !labelId)
        return reply({ ok: false, error: 'accountId, uid, and labelId are required.' }, 400)
      const res = store.toggleMessageLabel(accountId, folder, uid, labelId)
      return reply({ ok: true, ...res, allLabels: store.listLabels() })
    }

    // Local-Only Inbox Velocity & Triage Analytics (Zero Telemetry)
    if (pathname === '/api/desktop/analytics' && request.method === 'GET') {
      return reply({ ok: true, analytics: store.getInboxAnalytics() })
    }

    // Paper Trail Structured Receipt Totals & Safe CSV Export (`@stacksjs/security` toSafeCsv)
    if (pathname === '/api/desktop/paper-trail/summary' && request.method === 'GET') {
      const accountId = url.searchParams.get('account') || 'all'
      return reply({ ok: true, ...store.getPaperTrailSummary(accountId) })
    }

    if (pathname === '/api/desktop/paper-trail/export-csv' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || 'all')
      const summary = store.getPaperTrailSummary(accountId)
      const headers = ['Date', 'Merchant', 'Status', 'Currency', 'Amount', 'Invoice #', 'Subject', 'From']
      const rows = summary.items.map(item => [
        new Date(item.dateMs).toISOString().slice(0, 10),
        item.receipt.merchant,
        item.receipt.status,
        item.receipt.currency,
        item.receipt.amount.toFixed(2),
        item.receipt.invoiceNumber || '',
        item.subject,
        item.fromEmail,
      ])
      const csv = toSafeCsv(headers, rows)
      mkdirSync(downloadsDir, { recursive: true })
      const outPath = uniqueDownloadPath(downloadsDir, `mail-receipts-${new Date().toISOString().slice(0, 7)}.csv`)
      writeFileSync(outPath, `${csv}\n`, 'utf8')
      if (process.platform === 'darwin')
        Bun.spawn(['/usr/bin/open', '-R', outPath], { stdout: 'ignore', stderr: 'ignore' })
      return reply({ ok: true, count: rows.length, filename: basename(outPath), path: outPath })
    }

    // Workspace Preferences (Custom Meeting Link for /meet slash command, etc.)
    if (pathname === '/api/desktop/preferences' && request.method === 'GET') {
      return reply({
        ok: true,
        defaultMeetingUrl: store.getSetting<string>('default_meeting_url', ''),
      })
    }

    if (pathname === '/api/desktop/preferences' && request.method === 'POST') {
      const body = await readJsonBody(request)
      if (body.defaultMeetingUrl !== undefined)
        store.setSetting('default_meeting_url', String(body.defaultMeetingUrl || '').trim())
      return reply({
        ok: true,
        defaultMeetingUrl: store.getSetting<string>('default_meeting_url', ''),
      })
    }

    // Local Safe Mail MCP Server (`@stacksjs/ai` createMCPServer)
    if (pathname === '/api/desktop/mcp') {
      if (!store.getSetting<boolean>('mcp_enabled', false))
        return reply({ ok: false, error: 'Local Mail MCP Server is disabled. Enable it in Settings -> AI & Privacy.' }, 403)
      return mcpServer.handle(request)
    }

    if (pathname === '/api/desktop/mcp/toggle' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const enabled = Boolean(body.enabled)
      store.setSetting('mcp_enabled', enabled)
      return reply({ ok: true, enabled, endpoint: 'http://127.0.0.1:47911/api/desktop/mcp' })
    }

    if (pathname === '/api/desktop/mcp/status' && request.method === 'GET') {
      return reply({ ok: true, enabled: store.getSetting<boolean>('mcp_enabled', false), endpoint: 'http://127.0.0.1:47911/api/desktop/mcp' })
    }

    // Portable Setup Backup Export & Import (zero secrets)
    if (pathname === '/api/desktop/backup/export' && request.method === 'GET') {
      return reply({ ok: true, backup: store.exportPortableBackup() })
    }

    if (pathname === '/api/desktop/backup/export-file' && request.method === 'POST') {
      const backup = store.exportPortableBackup()
      mkdirSync(downloadsDir, { recursive: true })
      const outPath = uniqueDownloadPath(downloadsDir, `mail-setup-backup-${new Date().toISOString().slice(0, 10)}.json`)
      writeFileSync(outPath, `${JSON.stringify(backup, null, 2)}\n`, 'utf8')
      if (process.platform === 'darwin')
        Bun.spawn(['/usr/bin/open', '-R', outPath], { stdout: 'ignore', stderr: 'ignore' })
      return reply({ ok: true, filename: basename(outPath), path: outPath })
    }

    if (pathname === '/api/desktop/backup/import' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const payload = (body.backup && typeof body.backup === 'object' ? body.backup : body) as Record<string, unknown>
      const summary = store.importPortableBackup(payload)
      return reply({ ok: true, ...summary })
    }

    if (pathname === '/api/desktop/backup/import-file' && request.method === 'POST') {
      if (process.platform !== 'darwin')
        return reply({ ok: false, error: 'File picker requires macOS.' }, 501)
      const proc = Bun.spawn([
        '/usr/bin/osascript',
        '-e',
        'POSIX path of (choose file with prompt "Choose Mail Setup Backup (.json)" of type {"public.json"})',
      ], { stdout: 'pipe', stderr: 'ignore' })
      const picked = (await new Response(proc.stdout).text()).trim()
      await proc.exited
      if (!picked || !existsSync(picked))
        return reply({ ok: false, cancelled: true })
      const parsed = JSON.parse(readFileSync(picked, 'utf8')) as Record<string, unknown>
      const summary = store.importPortableBackup(parsed)
      return reply({ ok: true, filename: basename(picked), ...summary })
    }

    // Native macOS Offline Read Aloud (listen to long emails or briefing hands-free!)
    if (pathname === '/api/desktop/audio/speak' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 4000)
      if (!text)
        return reply({ ok: false, error: 'Nothing to read aloud.' }, 400)
      if (activeSpeechProc) {
        try {
          activeSpeechProc.kill()
        }
        catch {}
        activeSpeechProc = null
      }
      if (process.platform === 'darwin') {
        activeSpeechProc = Bun.spawn(['/usr/bin/say', '-r', '195', text], { stdout: 'ignore', stderr: 'ignore' })
        return reply({ ok: true, speaking: true })
      }
      return reply({ ok: false, error: 'Read Aloud requires macOS.' }, 501)
    }

    if (pathname === '/api/desktop/audio/stop' && request.method === 'POST') {
      if (activeSpeechProc) {
        try {
          activeSpeechProc.kill()
        }
        catch {}
        activeSpeechProc = null
      }
      return reply({ ok: true, speaking: false })
    }

    // Deep link resolver (`mailto:` and `mailos://thread/...`)
    if (pathname === '/api/desktop/deep-link' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const raw = String(body.url || '').trim()
      if (/^mailto:/i.test(raw)) {
        const rest = raw.slice(7)
        const [toPart, queryPart] = rest.split('?', 2)
        const qs = new URLSearchParams(queryPart || '')
        return reply({
          ok: true,
          kind: 'compose',
          to: decodeURIComponent(toPart || ''),
          cc: qs.get('cc') || '',
          bcc: qs.get('bcc') || '',
          subject: qs.get('subject') || '',
          body: qs.get('body') || '',
        })
      }
      if (/^mailos:\/\/thread\//i.test(raw)) {
        const parts = raw.slice('mailos://thread/'.length).split('/')
        const accountId = decodeURIComponent(parts[0] || '')
        const folder = decodeURIComponent(parts[1] || 'INBOX')
        const idOrUid = decodeURIComponent(parts.slice(2).join('/'))
        const byUid = /^\d+$/.test(idOrUid) ? store.getMessage(accountId, folder, Number(idOrUid)) : null
        const found = byUid ?? store.findMessageByMessageId(idOrUid)
        if (!found)
          return reply({ ok: false, error: 'Referenced email not found in local cache.' }, 404)
        return reply({ ok: true, kind: 'message', message: found })
      }
      return reply({ ok: false, error: 'Unsupported deep link scheme.' }, 400)
    }

    // Clean Sweep All Past Messages from a Sender
    if (pathname === '/api/desktop/messages/sweep-sender' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const senderEmail = String(body.senderEmail || '').trim().toLowerCase()
      const targetRole = body.targetRole === 'trash' ? 'trash' : 'archive'
      if (!senderEmail)
        return reply({ ok: false, error: 'senderEmail is required.' }, 400)
      const moved = store.sweepSenderMessages(senderEmail, targetRole)
      if (moved.length > 0)
        store.recordTriageEvent('sweep', moved.length)
      if (body.alsoBlock)
        store.upsertSenderRule({ senderKey: senderEmail, gatekeeper: 'blocked', autoArchive: true })
      const byAccFolder = new Map<string, { accountId: string, folder: string, targetFolder: string, uids: number[] }>()
      for (const m of moved) {
        const k = `${m.accountId}::${m.folder}::${m.targetFolder}`
        const g = byAccFolder.get(k) ?? { accountId: m.accountId, folder: m.folder, targetFolder: m.targetFolder, uids: [] }
        g.uids.push(m.uid)
        byAccFolder.set(k, g)
      }
      for (const g of byAccFolder.values()) {
        const acc = findAccount(g.accountId)
        if (acc && !acc.sendOnly && acc.password) {
          void withFreshImap(acc, client => client.moveMessageBatch(g.folder, g.uids, g.targetFolder)).catch(() => {
            store.enqueuePendingOp(g.accountId, 'batch_move', { fromFolder: g.folder, uids: g.uids, targetFolder: g.targetFolder })
          })
        }
      }
      return reply({ ok: true, swept: moved.length, accounts: buildAccountSummaries(), splitCounts: store.splitUnreadCounts() })
    }

    // Calendar Agenda, Free Slots & RFC 5546 RSVP
    if (pathname === '/api/desktop/calendar/agenda' && request.method === 'GET') {
      const events = store.listCalendarInvites(14)
      return reply({ ok: true, events, freeSlots: computeAvailableSlots(events) })
    }

    if (pathname === '/api/desktop/calendar/rsvp' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const account = findAccount(String(body.accountId || ''))
      const msg = store.getMessage(String(body.accountId || ''), String(body.folder || 'INBOX'), Number(body.uid))
      const partstat = String(body.partstat || 'ACCEPTED').toUpperCase() as RsvpPartstat
      if (!account || !msg?.calendarInvite)
        return reply({ ok: false, error: 'Calendar invite or account not found.' }, 404)
      const invite = msg.calendarInvite
      const target = invite.organizerEmail || msg.fromEmail
      if (!target)
        return reply({ ok: false, error: 'Invite has no organizer address.' }, 400)
      const icsReply = buildCalendarRsvpIcs(invite, account.email, account.name, partstat)
      const statusLabel = partstat === 'ACCEPTED' ? 'Accepted' : partstat === 'TENTATIVE' ? 'Tentative' : 'Declined'
      await sendFreshSmtp(account, {
        to: [target],
        subject: `${statusLabel}: ${invite.summary}`,
        text: `${account.name} ${statusLabel.toLowerCase()} your invitation to "${invite.summary}".`,
        calendarIcs: icsReply,
        inReplyTo: msg.messageId || undefined,
      })
      return reply({ ok: true, status: partstat, sentTo: target })
    }

    // Snippets, Rules, Follow-ups, Saved Searches
    if (pathname === '/api/desktop/snippets' && request.method === 'GET')
      return reply({ ok: true, snippets: store.listSnippets() })

    if (pathname === '/api/desktop/snippets' && request.method === 'POST') {
      const body = await readJsonBody(request)
      if (!String(body.name || '').trim())
        return reply({ ok: false, error: 'Snippet name is required.' }, 400)
      const snippet = store.saveSnippet({
        id: body.id ? String(body.id) : undefined,
        name: String(body.name).trim(),
        shortcut: String(body.shortcut || '').trim().toLowerCase(),
        subject: String(body.subject || ''),
        body: String(body.body || ''),
        toDefault: String(body.toDefault || ''),
        ccDefault: String(body.ccDefault || ''),
      })
      return reply({ ok: true, snippet, snippets: store.listSnippets() })
    }

    if (pathname.startsWith('/api/desktop/snippets/') && request.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/snippets/'.length))
      return reply({ ok: store.deleteSnippet(id), snippets: store.listSnippets() })
    }

    if (pathname === '/api/desktop/rules' && request.method === 'GET')
      return reply({ ok: true, rules: store.listMailRules() })

    if (pathname === '/api/desktop/rules' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const rule = store.saveMailRule({
        id: body.id ? String(body.id) : undefined,
        name: String(body.name || 'Rule').trim(),
        enabled: body.enabled !== false,
        matchFrom: body.matchFrom ? String(body.matchFrom) : undefined,
        matchDomain: body.matchDomain ? String(body.matchDomain) : undefined,
        matchSubject: body.matchSubject ? String(body.matchSubject) : undefined,
        actionCategory: body.actionCategory,
        actionSplitId: body.actionSplitId,
        actionArchive: Boolean(body.actionArchive),
        actionPin: Boolean(body.actionPin),
        actionMarkRead: Boolean(body.actionMarkRead),
        actionMute: Boolean(body.actionMute),
      })
      return reply({ ok: true, rule, rules: store.listMailRules() })
    }

    if (pathname.startsWith('/api/desktop/rules/') && request.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/rules/'.length))
      return reply({ ok: store.deleteMailRule(id), rules: store.listMailRules() })
    }

    if (pathname === '/api/desktop/follow-ups' && request.method === 'GET')
      return reply({ ok: true, items: store.listFollowUps() })

    if (pathname === '/api/desktop/follow-ups' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const remindAtMs = Number(body.remindAtMs)
      if (!Number.isFinite(remindAtMs) || remindAtMs <= Date.now())
        return reply({ ok: false, error: 'Choose a future follow-up time.' }, 400)
      const item = store.createFollowUp({
        accountId: String(body.accountId || ''),
        threadKey: String(body.threadKey || computeThreadKey({ subject: String(body.subject || '') })),
        subject: String(body.subject || '(No subject)'),
        recipientEmail: String(body.recipientEmail || ''),
        remindAtMs,
      })
      return reply({ ok: true, item, items: store.listFollowUps() })
    }

    if (pathname.startsWith('/api/desktop/follow-ups/') && request.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/follow-ups/'.length))
      return reply({ ok: store.dismissFollowUp(id), items: store.listFollowUps() })
    }

    if (pathname === '/api/desktop/saved-searches' && request.method === 'GET')
      return reply({ ok: true, searches: store.listSavedSearches() })

    if (pathname === '/api/desktop/saved-searches' && request.method === 'POST') {
      const body = await readJsonBody(request)
      if (!String(body.name || '').trim() || !String(body.query || '').trim())
        return reply({ ok: false, error: 'Name and query are required.' }, 400)
      const item = store.saveSearch(String(body.name), String(body.query))
      return reply({ ok: true, item, searches: store.listSavedSearches() })
    }

    if (pathname.startsWith('/api/desktop/saved-searches/') && request.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/saved-searches/'.length))
      return reply({ ok: store.deleteSavedSearch(id), searches: store.listSavedSearches() })
    }

    // AI Suite powered by `@stacksjs/ai`
    if (pathname === '/api/desktop/ai/config' && request.method === 'GET') {
      const cfg = store.getAiConfig()
      return reply({ ok: true, config: cfg })
    }

    if (pathname === '/api/desktop/ai/config' && request.method === 'POST') {
      const body = await readJsonBody(request)
      let hasApiKey = store.getAiConfig().hasApiKey
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
        const sealed = saveAiApiKey(body.apiKey.trim())
        if (sealed)
          store.setSetting('ai_api_key_sealed', sealed)
        hasApiKey = true
      }
      const next = store.saveAiConfig({
        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
        ...(body.provider ? { provider: body.provider as DesktopAiConfig['provider'] } : {}),
        ...(body.model !== undefined ? { model: String(body.model).trim() } : {}),
        ...(body.baseUrl !== undefined ? { baseUrl: String(body.baseUrl).trim() } : {}),
        ...(body.autoSummarize !== undefined ? { autoSummarize: Boolean(body.autoSummarize) } : {}),
        ...(body.instantReplies !== undefined ? { instantReplies: Boolean(body.instantReplies) } : {}),
        ...(body.ghostComplete !== undefined ? { ghostComplete: Boolean(body.ghostComplete) } : {}),
        ...(body.autoDrafts !== undefined ? { autoDrafts: Boolean(body.autoDrafts) } : {}),
        ...(body.voiceStyleNotes !== undefined ? { voiceStyleNotes: String(body.voiceStyleNotes) } : {}),
        hasApiKey,
      })
      return reply({ ok: true, config: next })
    }

    if (pathname === '/api/desktop/ai/probe' && request.method === 'GET') {
      const probe = await discoverLocalAi()
      return reply({ ok: true, probe })
    }

    if (pathname === '/api/desktop/ai/summarize' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || '')
      const folder = String(body.folder || 'INBOX')
      const uid = Number(body.uid)
      const msg = store.getMessage(accountId, folder, uid)
      if (!msg)
        return reply({ ok: false, error: 'Message not found.' }, 404)
      const cachedAi = store.getThreadAiCache(msg.threadKey, msg.uid)
      if (cachedAi?.summary && !body.force)
        return reply({ ok: true, summary: cachedAi.summary, cached: true })
      const thread = store.getThreadMessages(accountId, msg.threadKey)
      const list = thread.length > 0 ? thread : [msg]
      const cfg = store.getAiConfig()
      const apiKey = loadAiApiKey(store.getSetting<string>('ai_api_key_sealed', ''))
      const summary = await summarizeThreadWithAi(
        cfg,
        apiKey,
        msg.subject,
        list.map(m => ({ fromName: m.fromName, date: m.date, text: m.bodyText || m.snippet })),
      )
      store.saveThreadAiCache({ threadKey: msg.threadKey, latestUid: msg.uid, summary })
      return reply({ ok: true, summary, cached: false })
    }

    if (pathname === '/api/desktop/ai/instant-replies' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const msg = store.getMessage(String(body.accountId || ''), String(body.folder || 'INBOX'), Number(body.uid))
      if (!msg)
        return reply({ ok: false, error: 'Message not found.' }, 404)
      const cachedAi = store.getThreadAiCache(msg.threadKey, msg.uid)
      if (cachedAi && cachedAi.instantReplies.length > 0 && !body.force)
        return reply({ ok: true, replies: cachedAi.instantReplies, cached: true })
      const cfg = store.getAiConfig()
      const apiKey = loadAiApiKey(store.getSetting<string>('ai_api_key_sealed', ''))
      const voice = cfg.voiceStyleNotes || buildLocalVoiceStyle(store.getSentBodySamples(10))
      const replies = await generateInstantReplies(cfg, apiKey, msg.subject, msg.fromName, msg.bodyText || msg.snippet, voice)
      store.saveThreadAiCache({ threadKey: msg.threadKey, latestUid: msg.uid, instantReplies: replies })
      return reply({ ok: true, replies, cached: false })
    }

    if (pathname === '/api/desktop/ai/auto-draft' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const msg = store.getMessage(String(body.accountId || ''), String(body.folder || 'INBOX'), Number(body.uid))
      if (!msg)
        return reply({ ok: false, error: 'Message not found.' }, 404)
      const cfg = store.getAiConfig()
      const apiKey = loadAiApiKey(store.getSetting<string>('ai_api_key_sealed', ''))
      const voice = cfg.voiceStyleNotes || buildLocalVoiceStyle(store.getSentBodySamples(10))
      try {
        const draft = await generateAutoDraft(
          cfg,
          apiKey,
          msg.subject,
          msg.fromName,
          msg.bodyText || msg.snippet,
          voice,
          String(body.instruction || ''),
        )
        store.saveThreadAiCache({ threadKey: msg.threadKey, latestUid: msg.uid, autoDraft: draft })
        return reply({ ok: true, draft })
      }
      catch (err) {
        return reply({ ok: false, error: err instanceof Error ? err.message : 'Could not generate AI draft.' }, 502)
      }
    }

    if (pathname === '/api/desktop/ai/rewrite' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const cfg = store.getAiConfig()
      const apiKey = loadAiApiKey(store.getSetting<string>('ai_api_key_sealed', ''))
      try {
        const text = await rewriteEmailText(
          cfg,
          apiKey,
          String(body.text || ''),
          body.mode || 'shorter',
          String(body.instruction || ''),
        )
        return reply({ ok: true, text })
      }
      catch (err) {
        return reply({ ok: false, error: err instanceof Error ? err.message : 'AI rewrite failed.' }, 502)
      }
    }

    if (pathname === '/api/desktop/ai/complete' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const cfg = store.getAiConfig()
      const apiKey = loadAiApiKey(store.getSetting<string>('ai_api_key_sealed', ''))
      const completion = await completeEmailGhostText(cfg, apiKey, {
        before: String(body.before || ''),
        after: String(body.after || ''),
        context: String(body.context || ''),
      })
      return reply({ ok: true, completion })
    }

    if (pathname === '/api/desktop/ai/ask' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const question = String(body.question || '').trim()
      if (!question)
        return reply({ ok: false, error: 'Ask a question about your emails.' }, 400)
      const keywords = question
        .toLowerCase()
        .replace(/[^a-z0-9@\s.-]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length > 2 && !['what', 'when', 'where', 'who', 'did', 'the', 'from', 'about', 'with', 'that', 'this', 'have', 'for', 'are', 'was', 'all', 'find', 'show', 'emails', 'email', 'mail'].includes(w))
        .slice(0, 4)
        .join(' ')
      const candidates = store.listMessages({
        accountId: body.accountId ? String(body.accountId) : 'all',
        role: 'all',
        search: keywords,
        limit: 12,
      })
      const cfg = store.getAiConfig()
      const apiKey = loadAiApiKey(store.getSetting<string>('ai_api_key_sealed', ''))
      const result = await askAiOverEmails(
        cfg,
        apiKey,
        question,
        candidates.map(m => ({
          accountId: m.accountId,
          folder: m.folder,
          uid: m.uid,
          subject: m.subject,
          fromName: m.fromName,
          fromEmail: m.fromEmail,
          date: m.date,
          text: m.bodyText || m.snippet,
        })),
      )
      return reply({ ok: true, ...result })
    }

    // AI Translate Email
    if (pathname === '/api/desktop/ai/translate' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const text = String(body.text || '').trim()
      const targetLanguage = String(body.targetLanguage || 'English').trim()
      if (!text)
        return reply({ ok: false, error: 'Text is required for translation.' }, 400)
      const cfg = store.getAiConfig()
      const apiKey = loadAiApiKey(store.getSetting<string>('ai_api_key_sealed', ''))
      try {
        const translated = await translateEmailWithAi(cfg, apiKey, text, targetLanguage)
        return reply({ ok: true, translated, targetLanguage })
      }
      catch (err) {
        return reply({ ok: false, error: err instanceof Error ? err.message : 'Translation unavailable.' }, 502)
      }
    }

    // AI Catch-Up Digest across unread messages
    if (pathname === '/api/desktop/ai/catch-up' && request.method === 'GET') {
      const accountId = url.searchParams.get('account') || 'all'
      const unread = store.listMessages({ accountId, role: 'inbox', unreadOnly: true, limit: 30 })
      const cfg = store.getAiConfig()
      const apiKey = loadAiApiKey(store.getSetting<string>('ai_api_key_sealed', ''))
      const digest = await generateCatchUpDigest(
        cfg,
        apiKey,
        unread.map(m => ({
          accountId: m.accountId,
          folder: m.folder,
          uid: m.uid,
          fromName: m.fromName,
          subject: m.subject,
          snippet: m.snippet,
          category: m.category,
          isVip: m.isVip,
        })),
      )
      return reply({ ok: true, digest })
    }

    // Proactive Auto-Drafts on-demand trigger
    if (pathname === '/api/desktop/ai/proactive-drafts/run' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const res = await runProactiveAutoDrafts(Math.min(Math.max(Number(body.limit || 3), 1), 10))
      return reply({ ok: true, ...res })
    }

    // OAuth2 PKCE Sign-In (Gmail & Microsoft 365/Outlook)
    if (pathname === '/api/desktop/oauth/start' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const provider: OAuthMailProvider = body.provider === 'outlook' ? 'outlook' : 'gmail'
      const clientId = String(body.clientId || '').trim()
      if (!clientId)
        return reply({ ok: false, error: 'OAuth Client ID is required.' }, 400)
      const origin = String(body.redirectOrigin || url.origin || 'http://127.0.0.1:47911').replace(/\/$/, '')
      const redirectUri = `${origin}/api/desktop/oauth/callback`
      const state = randomBytes(16).toString('base64url')
      const pkce = createPkcePair()
      pendingOAuthFlows.set(state, {
        provider,
        clientId,
        clientSecret: body.clientSecret ? String(body.clientSecret).trim() : undefined,
        codeVerifier: pkce.verifier,
        redirectUri,
        emailHint: body.emailHint ? String(body.emailHint).trim() : undefined,
        label: body.label ? String(body.label).trim() : undefined,
        createdAtMs: Date.now(),
      })
      const authorizeUrl = buildOAuthAuthorizeUrl({
        provider,
        clientId,
        redirectUri,
        state,
        codeChallenge: pkce.challenge,
        loginHint: body.emailHint ? String(body.emailHint).trim() : undefined,
      })
      if (body.openBrowser !== false && process.platform === 'darwin')
        Bun.spawn(['/usr/bin/open', authorizeUrl], { stdout: 'ignore', stderr: 'ignore' })
      return reply({ ok: true, authorizeUrl, state, redirectUri })
    }

    if (pathname === '/api/desktop/oauth/callback' && request.method === 'GET') {
      const state = url.searchParams.get('state') || ''
      const code = url.searchParams.get('code') || ''
      const errParam = url.searchParams.get('error') || ''
      const flow = pendingOAuthFlows.get(state)
      if (!flow || Date.now() - flow.createdAtMs > 10 * 60_000) {
        return new Response('<html><body style="font-family:-apple-system,sans-serif;padding:32px;"><h2>OAuth session expired</h2><p>Return to Mail Settings and try signing in again.</p></body></html>', {
          status: 400,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
      pendingOAuthFlows.delete(state)
      if (errParam || !code) {
        return new Response(`<html><body style="font-family:-apple-system,sans-serif;padding:32px;"><h2>Sign-in cancelled</h2><p>${escapeHtml(errParam || 'No authorization code returned.')}</p></body></html>`, {
          status: 400,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
      try {
        const tokens = await exchangeOAuthAuthorizationCode({
          provider: flow.provider,
          clientId: flow.clientId,
          clientSecret: flow.clientSecret,
          code,
          codeVerifier: flow.codeVerifier,
          redirectUri: flow.redirectUri,
        })
        const email = tokens.email || flow.emailHint || ''
        if (!email)
          throw new Error('Could not determine email address from OAuth response. Provide an email hint in Settings.')
        const saved = saveLocalAccount(dataDir, {
          email,
          label: flow.label || (flow.provider === 'gmail' ? 'Gmail (OAuth)' : 'Outlook (OAuth)'),
          provider: flow.provider,
          password: tokens.accessToken,
          authMode: 'xoauth2',
          oauthClientId: flow.clientId,
          oauthRefreshToken: tokens.refreshToken,
          oauthExpiresAtMs: Date.now() + tokens.expiresInSec * 1000,
        })
        emitDesktopEvent('mail:sync', { accountId: saved.id })
        void syncAccount(saved, 35).catch(() => {})
        return new Response(`<html><body style="font-family:-apple-system,sans-serif;padding:32px;"><h2>Connected ${escapeHtml(email)}</h2><p>Your XOAUTH2 credentials are sealed in macOS Keychain. You can close this tab and return to Mail.</p></body></html>`, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
      catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return new Response(`<html><body style="font-family:-apple-system,sans-serif;padding:32px;"><h2>OAuth connection failed</h2><p>${escapeHtml(msg)}</p></body></html>`, {
          status: 500,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
    }

    if (pathname === '/api/desktop/oauth/connect' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const provider: OAuthMailProvider = body.provider === 'outlook' ? 'outlook' : 'gmail'
      const email = String(body.email || '').trim()
      const accessToken = String(body.accessToken || '').trim()
      if (!email || !email.includes('@'))
        return reply({ ok: false, error: 'Valid email is required.' }, 400)
      if (!accessToken)
        return reply({ ok: false, error: 'Access token is required.' }, 400)
      const saved = saveLocalAccount(dataDir, {
        email,
        label: body.label ? String(body.label) : undefined,
        provider,
        password: accessToken,
        authMode: 'xoauth2',
        oauthClientId: body.clientId ? String(body.clientId) : undefined,
        oauthRefreshToken: body.refreshToken ? String(body.refreshToken) : undefined,
        oauthExpiresAtMs: body.expiresAtMs ? Number(body.expiresAtMs) : Date.now() + 3600_000,
      })
      return reply({ ok: true, account: toPublicAccount(saved) })
    }

    // Mail Home Briefing & Commitments
    if (pathname === '/api/desktop/ai/briefing' && request.method === 'GET') {
      const importantUnread = store.listMessages({ role: 'inbox', splitId: 'important', unreadOnly: true, limit: 10 })
      const followUps = store.listFollowUps()
      const events = store.listCalendarInvites(2)
      const topPriority = importantUnread
        .sort((a, b) => Number(b.isVip || b.isPinned) - Number(a.isVip || a.isPinned) || b.dateMs - a.dateMs)
        .slice(0, 3)
      return reply({
        ok: true,
        topPriority,
        waitingOnYou: importantUnread.filter(m => /\?/.test(`${m.subject} ${m.snippet}`)).slice(0, 4),
        waitingOnOthers: followUps.slice(0, 5),
        todayEvents: events.slice(0, 5),
        unreadImportantCount: importantUnread.length,
        setAsideCount: store.setAsideCount(),
      })
    }

    if (pathname === '/api/desktop/pick-files' && request.method === 'POST') {
      const files = await pickMacosFiles()
      return reply({ ok: true, files })
    }

    if (pathname === '/api/desktop/clipboard-image' && request.method === 'POST') {
      const file = await saveMacosClipboardImage(join(dataDir, 'clipboard'))
      return reply({ ok: Boolean(file), file })
    }

    if (pathname === '/api/desktop/accounts' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const email = String(body.email || '').trim()
      const password = String(body.password || '')
      if (!email || !email.includes('@'))
        return reply({ ok: false, error: 'A valid email address is required.' }, 400)
      if (!password)
        return reply({ ok: false, error: 'An account or app password is required.' }, 400)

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
      const syncResult = await syncAccount(saved, 35)
      return reply({ ok: true, account: toPublicAccount(saved), sync: syncResult })
    }

    if (pathname.startsWith('/api/desktop/accounts/') && request.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/accounts/'.length))
      const removed = removeLocalAccount(dataDir, id)
      return reply({ ok: removed }, removed ? 200 : 404)
    }

    if (pathname === '/api/desktop/accounts/test' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const account = findAccount(String(body.accountId || ''))
      if (!account)
        return reply({ ok: false, error: 'Account not found.' }, 404)

      const result: { imap: { ok: boolean, folders?: number, error?: string }, smtp: { ok: boolean, error?: string } } = {
        imap: { ok: account.sendOnly },
        smtp: { ok: false },
      }

      if (!account.sendOnly) {
        try {
          const folders = await withFreshImap(account, client => client.listFolders(), 15_000)
          store.saveFolders(account.id, folders)
          result.imap = { ok: true, folders: folders.length }
        }
        catch (err) {
          result.imap = { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }

      if (account.smtpHost) {
        try {
          await verifyFreshSmtp(account, 15_000)
          result.smtp = { ok: true }
        }
        catch (err) {
          result.smtp = { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }
      return reply({ ok: result.imap.ok && result.smtp.ok, accountId: account.id, ...result })
    }

    if (pathname === '/api/desktop/accounts/sync' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const limit = Math.min(Math.max(Number(body.limit || 50), 5), 120)
      if (body.accountId && body.accountId !== 'all') {
        const account = findAccount(String(body.accountId))
        if (!account)
          return reply({ ok: false, error: 'Account not found.' }, 404)
        const result = await syncAccount(account, limit)
        return reply({
          ok: result.ok,
          results: [result],
          accounts: buildAccountSummaries(),
          draftCount: store.draftCount(),
          snoozedCount: store.snoozedCount(),
          scheduledCount: store.scheduledCount(),
          setAsideCount: store.setAsideCount(),
          splitCounts: store.splitUnreadCounts(),
        })
      }
      const results = await syncAllAccounts(limit)
      return reply({
        ok: results.every(r => r.ok),
        results,
        accounts: buildAccountSummaries(),
        draftCount: store.draftCount(),
        snoozedCount: store.snoozedCount(),
        scheduledCount: store.scheduledCount(),
        setAsideCount: store.setAsideCount(),
        splitCounts: store.splitUnreadCounts(),
      })
    }

    // Drafts CRUD
    if (pathname === '/api/desktop/drafts' && request.method === 'GET')
      return reply({ ok: true, drafts: store.listDrafts() })

    if (pathname === '/api/desktop/drafts' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const draft = store.saveDraft({
        id: body.id ? String(body.id) : undefined,
        accountId: String(body.accountId || ''),
        fromAlias: body.fromAlias ? String(body.fromAlias) : '',
        toText: String(body.to || body.toText || ''),
        ccText: String(body.cc || body.ccText || ''),
        bccText: String(body.bcc || body.bccText || ''),
        subject: String(body.subject || ''),
        body: String(body.body || body.text || ''),
        inReplyTo: String(body.inReplyTo || ''),
        references: String(body.references || ''),
        attachmentPaths: Array.isArray(body.attachmentPaths) ? body.attachmentPaths.map(String) : [],
      })
      return reply({ ok: true, draft, draftCount: store.draftCount() })
    }

    if (pathname.startsWith('/api/desktop/drafts/') && request.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/drafts/'.length))
      const deleted = store.deleteDraft(id)
      return reply({ ok: deleted, draftCount: store.draftCount() }, deleted ? 200 : 404)
    }

    // Scheduled Send Queue
    if (pathname === '/api/desktop/scheduled' && request.method === 'GET')
      return reply({ ok: true, items: store.listScheduled() })

    if (pathname === '/api/desktop/scheduled' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const account = findAccount(String(body.accountId || ''))
      if (!account)
        return reply({ ok: false, error: 'Select a sender account.' }, 400)
      const toText = String(body.to || body.toText || '').trim()
      if (!toText)
        return reply({ ok: false, error: 'Enter at least one recipient in To.' }, 400)
      const sendAtMs = Number(body.sendAtMs)
      if (!Number.isFinite(sendAtMs) || sendAtMs <= Date.now())
        return reply({ ok: false, error: 'Choose a future send time.' }, 400)

      const item = store.queueScheduled({
        accountId: account.id,
        fromAlias: body.fromAlias ? String(body.fromAlias).trim() : undefined,
        toText,
        ccText: String(body.cc || body.ccText || '').trim(),
        bccText: String(body.bcc || body.bccText || '').trim(),
        subject: String(body.subject || '').trim() || '(No subject)',
        body: String(body.text || body.body || ''),
        inReplyTo: body.inReplyTo ? String(body.inReplyTo) : undefined,
        references: body.references ? String(body.references) : undefined,
        attachmentPaths: Array.isArray(body.attachmentPaths) ? body.attachmentPaths.map(String) : [],
        sendAtMs,
      })
      if (body.draftId)
        store.deleteDraft(String(body.draftId))
      return reply({ ok: true, item, scheduledCount: store.scheduledCount(), draftCount: store.draftCount() })
    }

    if (pathname.startsWith('/api/desktop/scheduled/') && pathname.endsWith('/retry') && request.method === 'POST') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/scheduled/'.length, -'/retry'.length))
      const reset = store.resetScheduledForRetry(id)
      if (!reset)
        return reply({ ok: false, error: 'Scheduled item not found.' }, 404)
      void processScheduledAndSnoozed().catch(() => {})
      return reply({ ok: true, item: reset, items: store.listScheduled() })
    }

    if (pathname.startsWith('/api/desktop/scheduled/') && pathname.endsWith('/to-draft') && request.method === 'POST') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/scheduled/'.length, -'/to-draft'.length))
      const item = store.listScheduled().find(s => s.id === id)
      if (!item)
        return reply({ ok: false, error: 'Scheduled item not found.' }, 404)
      const draft = store.saveDraft({
        accountId: item.accountId,
        fromAlias: item.fromAlias,
        toText: item.toText,
        ccText: item.ccText,
        bccText: item.bccText,
        subject: item.subject,
        body: item.body,
        inReplyTo: item.inReplyTo,
        references: item.references,
        attachmentPaths: item.attachmentPaths,
      })
      store.deleteScheduled(id)
      return reply({ ok: true, draft, draftCount: store.draftCount(), scheduledCount: store.scheduledCount() })
    }

    if (pathname.startsWith('/api/desktop/scheduled/') && request.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/desktop/scheduled/'.length))
      const deleted = store.deleteScheduled(id)
      return reply({ ok: deleted, scheduledCount: store.scheduledCount() }, deleted ? 200 : 404)
    }

    // Messages List with Workspace, Split Inbox, Custom Folder, FTS5, and Conversation Grouping
    if (pathname === '/api/desktop/messages' && request.method === 'GET') {
      const accountId = url.searchParams.get('account') || 'all'
      const workspace = url.searchParams.get('workspace') || 'all'
      const roleParam = (url.searchParams.get('folder') || 'inbox') as FolderRole | 'snoozed' | 'set-aside' | 'feed' | 'paper-trail' | 'all'
      const folderName = url.searchParams.get('folderName') || undefined
      const splitId = url.searchParams.get('split') || undefined
      const labelId = url.searchParams.get('label') || undefined
      const search = url.searchParams.get('q') || ''
      const unreadOnly = url.searchParams.get('unread') === '1' || url.searchParams.get('unread') === 'true'
      const starredOnly = url.searchParams.get('starred') === '1' || roleParam === 'starred'
      const flat = url.searchParams.get('flat') === '1'
      const limit = Number.parseInt(url.searchParams.get('limit') || '120', 10)

      const summaries = buildAccountSummaries()
      const accountsById = Object.fromEntries(summaries.map(acc => [acc.id, acc]))
      const workspaceAccountIds = workspace !== 'all'
        ? summaries.filter(a => a.workspace === workspace).map(a => a.id)
        : undefined

      const items = store.listMessages({
        accountId,
        accountIds: workspaceAccountIds && workspaceAccountIds.length > 0 ? workspaceAccountIds : undefined,
        role: roleParam,
        folderName,
        splitId,
        labelId,
        search,
        unreadOnly,
        starredOnly,
        flat,
        limit: Number.isFinite(limit) ? limit : 120,
      })
      return reply({
        ok: true,
        items: items.map(item => ({
          ...item,
          accountEmail: accountsById[item.accountId]?.email ?? item.accountId,
          accountLabel: accountsById[item.accountId]?.label ?? item.accountId,
          accountColor: accountsById[item.accountId]?.color ?? '#075bb6',
        })),
        splitCounts: store.splitUnreadCounts(accountId),
      })
    }

    // Background Prefetch (Superhuman 0ms open)
    if (pathname === '/api/desktop/messages/prefetch' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const targets = Array.isArray(body.targets)
        ? body.targets as Array<{ accountId: string, folder: string, uid: number, role?: string }>
        : []
      const byAcc = new Map<string, Array<{ folder: string, uid: number, role: string }>>()
      for (const t of targets.slice(0, 6)) {
        const cached = store.getMessage(t.accountId, t.folder, Number(t.uid))
        if (cached && cached.bodyText !== null)
          continue
        const list = byAcc.get(t.accountId) ?? []
        list.push({ folder: t.folder, uid: Number(t.uid), role: t.role || cached?.role || 'inbox' })
        byAcc.set(t.accountId, list)
      }
      for (const [accId, list] of byAcc) {
        const acc = findAccount(accId)
        if (!acc)
          continue
        void realtimePool.prefetchBodies(acc, list, (folder, role, full) => {
          if (full)
            store.saveFullMessage(accId, folder, role as FolderRole, full)
        })
      }
      return reply({ ok: true, queued: [...byAcc.values()].reduce((s, l) => s + l.length, 0) })
    }

    // Load Older Messages (Infinite Scroll)
    if (pathname === '/api/desktop/messages/load-more' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || 'all')
      const role = (body.folder || 'inbox') as FolderRole
      const targets = accountId === 'all' ? getAccounts().filter(a => !a.sendOnly) : getAccounts().filter(a => a.id === accountId && !a.sendOnly)
      let loaded = 0
      const ownEmails = ownAccountEmailsSet()
      for (const acc of targets.slice(0, 3)) {
        const folderName = store.resolveFolderName(acc.id, role)
        if (!folderName)
          continue
        const min = store.minUid(acc.id, folderName)
        if (min <= 1)
          continue
        try {
          const older = await withFreshImap(acc, client => client.fetchOlderHeaders(folderName, min, 30), 20_000)
          if (older.length > 0) {
            store.upsertSummaries(acc.id, folderName, role, older, { ownAccountEmails: ownEmails, pruneMissing: false })
            loaded += older.length
          }
        }
        catch {}
      }
      return reply({ ok: true, loaded })
    }

    // Pin / Set Aside / Mute / Thread Rename & Sticky Notes
    if (pathname === '/api/desktop/messages/pin' && request.method === 'POST') {
      const body = await readJsonBody(request)
      store.setPinned(String(body.accountId || ''), String(body.folder || 'INBOX'), Number(body.uid), Boolean(body.pinned))
      return reply({ ok: true, accounts: buildAccountSummaries() })
    }

    if (pathname === '/api/desktop/messages/set-aside' && request.method === 'POST') {
      const body = await readJsonBody(request)
      store.setAside(String(body.accountId || ''), String(body.folder || 'INBOX'), Number(body.uid), Boolean(body.aside))
      return reply({ ok: true, setAsideCount: store.setAsideCount() })
    }

    if (pathname === '/api/desktop/messages/thread-meta' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || '')
      const threadKey = String(body.threadKey || '')
      if (!accountId || !threadKey)
        return reply({ ok: false, error: 'accountId and threadKey are required.' }, 400)
      store.setThreadMeta(accountId, threadKey, {
        ...(body.customTitle !== undefined ? { customTitle: body.customTitle ? String(body.customTitle) : null } : {}),
        ...(body.note !== undefined ? { note: body.note ? String(body.note) : null } : {}),
        ...(body.isMuted !== undefined ? { isMuted: Boolean(body.isMuted) } : {}),
      })
      return reply({ ok: true })
    }

    // RFC 8058 One-Click Unsubscribe POST
    if (pathname === '/api/desktop/messages/unsubscribe-one-click' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const unsubUrl = String(body.url || '').trim()
      if (!/^https?:\/\//i.test(unsubUrl))
        return reply({ ok: false, error: 'Valid unsubscribe URL required.' }, 400)
      try {
        const res = await fetch(unsubUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'List-Unsubscribe=One-Click',
        })
        return reply({ ok: res.ok, status: res.status })
      }
      catch (err) {
        return reply({ ok: false, error: err instanceof Error ? err.message : 'Unsubscribe POST failed.' }, 502)
      }
    }

    // Print-friendly Conversation Thread Export (opens clean printable document)
    const printMatch = pathname.match(/^\/api\/desktop\/messages\/([^/]+)\/(\d+)\/print$/)
    if (printMatch && request.method === 'POST') {
      const accountId = decodeURIComponent(printMatch[1]!)
      const uid = Number.parseInt(printMatch[2]!, 10)
      const body = await readJsonBody(request)
      const folder = String(body.folder || 'INBOX')
      const msg = store.getMessage(accountId, folder, uid)
      if (!msg)
        return reply({ ok: false, error: 'Message not found.' }, 404)
      const thread = store.getThreadMessages(accountId, msg.threadKey)
      const list = thread.length > 0 ? thread : [msg]
      const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const cards = list.map(m => `
        <article style="border:1px solid #e5e7eb;border-radius:10px;padding:16px;margin-bottom:14px;">
          <div style="display:flex;justify-content:space-between;margin-bottom:8px;font-size:13px;">
            <strong>${esc(m.fromName)} &lt;${esc(m.fromEmail)}&gt;</strong>
            <span style="color:#6b7280;">${esc(new Date(m.dateMs).toLocaleString())}</span>
          </div>
          <pre style="white-space:pre-wrap;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:14px;line-height:1.55;margin:0;">${esc(m.bodyText || m.snippet)}</pre>
        </article>
      `).join('')
      const doc = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(msg.customTitle || msg.subject)}</title></head><body style="max-width:780px;margin:32px auto;font-family:-apple-system,BlinkMacSystemFont,sans-serif;color:#111827;"><h1 style="font-size:20px;margin-bottom:16px;">${esc(msg.customTitle || msg.subject)}</h1>${cards}<script>window.onload=()=>window.print()</script></body></html>`
      const printDir = join(tmpdir(), 'mail-print')
      mkdirSync(printDir, { recursive: true })
      const outPath = join(printDir, `${sanitizeDownloadFilename(msg.subject)}.html`)
      writeFileSync(outPath, doc, 'utf8')
      if (process.platform === 'darwin')
        Bun.spawn(['/usr/bin/open', outPath], { stdout: 'ignore', stderr: 'ignore' })
      return reply({ ok: true, path: outPath })
    }

    // Open Raw HTML safely in default browser
    const openHtmlMatch = pathname.match(/^\/api\/desktop\/messages\/([^/]+)\/(\d+)\/open-html$/)
    if (openHtmlMatch && request.method === 'POST') {
      const accountId = decodeURIComponent(openHtmlMatch[1]!)
      const uid = Number.parseInt(openHtmlMatch[2]!, 10)
      const body = await readJsonBody(request)
      const folder = String(body.folder || 'INBOX')
      const msg = store.getMessage(accountId, folder, uid)
      if (!msg?.bodyHtml)
        return reply({ ok: false, error: 'Message has no HTML body.' }, 404)
      const sanitized = msg.bodyHtml
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      const previewDir = join(tmpdir(), 'mail-html-preview')
      mkdirSync(previewDir, { recursive: true })
      const outPath = join(previewDir, `msg-${accountId}-${uid}.html`)
      writeFileSync(outPath, sanitized, 'utf8')
      if (process.platform === 'darwin')
        Bun.spawn(['/usr/bin/open', outPath], { stdout: 'ignore', stderr: 'ignore' })
      return reply({ ok: true, path: outPath })
    }

    // Export raw RFC 822 .eml to ~/Downloads
    const exportMatch = pathname.match(/^\/api\/desktop\/messages\/([^/]+)\/(\d+)\/export$/)
    if (exportMatch && request.method === 'POST') {
      const accountId = decodeURIComponent(exportMatch[1]!)
      const uid = Number.parseInt(exportMatch[2]!, 10)
      const body = await readJsonBody(request)
      const folder = String(body.folder || 'INBOX')
      const reveal = body.reveal !== false
      const account = findAccount(accountId)
      if (!account)
        return reply({ ok: false, error: 'Account not found.' }, 404)

      try {
        const fetched = await withFreshImap(account, client => client.fetchRawMessage(folder, uid), 25_000)
        if (!fetched)
          return reply({ ok: false, error: 'Message not found on IMAP server.' }, 404)
        const cached = store.getMessage(accountId, folder, uid)
        const baseName = sanitizeDownloadFilename(`${cached?.subject || `message-${uid}`}.eml`)
        mkdirSync(downloadsDir, { recursive: true })
        const outPath = uniqueDownloadPath(downloadsDir, baseName)
        writeFileSync(outPath, fetched.raw, 'latin1')
        if (reveal && process.platform === 'darwin')
          Bun.spawn(['/usr/bin/open', '-R', outPath], { stdout: 'ignore', stderr: 'ignore' })
        return reply({ ok: true, filename: basename(outPath), path: outPath })
      }
      catch (err) {
        return reply({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502)
      }
    }

    // Quick Look attachment preview (with magic-byte spoof guard!)
    const qlMatch = pathname.match(/^\/api\/desktop\/messages\/([^/]+)\/(\d+)\/attachments\/(\d+)\/quicklook$/)
    if (qlMatch && request.method === 'POST') {
      const accountId = decodeURIComponent(qlMatch[1]!)
      const uid = Number.parseInt(qlMatch[2]!, 10)
      const index = Number.parseInt(qlMatch[3]!, 10)
      const body = await readJsonBody(request)
      const folder = String(body.folder || 'INBOX')
      const account = findAccount(accountId)
      if (!account)
        return reply({ ok: false, error: 'Account not found.' }, 404)

      try {
        const extracted = await withFreshImap(account, client => client.fetchAttachment(folder, uid, index), 30_000)
        if (!extracted)
          return reply({ ok: false, error: 'Attachment not found.' }, 404)
        const safety = inspectAttachmentSafety(extracted.filename, extracted.content)
        const qlDir = join(tmpdir(), 'mail-quicklook')
        mkdirSync(qlDir, { recursive: true })
        const outPath = uniqueDownloadPath(qlDir, extracted.filename)
        writeFileSync(outPath, extracted.content)
        if (process.platform === 'darwin')
          Bun.spawn(['/usr/bin/qlmanage', '-p', outPath], { stdout: 'ignore', stderr: 'ignore' })
        return reply({ ok: true, filename: extracted.filename, path: outPath, safety })
      }
      catch (err) {
        return reply({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502)
      }
    }

    // Save attachment to ~/Downloads (with magic-byte spoof guard!)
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
        return reply({ ok: false, error: 'Account not found.' }, 404)

      try {
        const extracted = await withFreshImap(account, client => client.fetchAttachment(folder, uid, index), 30_000)
        if (!extracted)
          return reply({ ok: false, error: 'Attachment not found in message.' }, 404)
        const safety = inspectAttachmentSafety(extracted.filename, extracted.content)
        mkdirSync(downloadsDir, { recursive: true })
        const outPath = uniqueDownloadPath(downloadsDir, extracted.filename)
        writeFileSync(outPath, extracted.content)
        if (reveal && process.platform === 'darwin')
          Bun.spawn(['/usr/bin/open', '-R', outPath], { stdout: 'ignore', stderr: 'ignore' })
        return reply({ ok: true, filename: extracted.filename, path: outPath, size: extracted.content.length, safety })
      }
      catch (err) {
        return reply({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502)
      }
    }

    // Message Detail + Full Thread + Cached AI + Calendar Conflicts
    const msgMatch = pathname.match(/^\/api\/desktop\/messages\/([^/]+)\/(\d+)$/)
    if (msgMatch && request.method === 'GET') {
      const accountId = decodeURIComponent(msgMatch[1]!)
      const uid = Number.parseInt(msgMatch[2]!, 10)
      const folder = url.searchParams.get('folder') || 'INBOX'
      const account = findAccount(accountId)
      if (!account)
        return reply({ ok: false, error: 'Account not found.' }, 404)

      let cached = store.getMessage(accountId, folder, uid)
      if (!cached || cached.bodyText === null) {
        try {
          const full = await withFreshImap(account, client => client.fetchFullMessage(folder, uid), 20_000)
          if (full) {
            const role = cached?.role ?? 'inbox'
            store.saveFullMessage(accountId, folder, role, full)
            cached = store.getMessage(accountId, folder, uid)
          }
        }
        catch (err) {
          if (!cached)
            return reply({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502)
        }
      }
      if (!cached)
        return reply({ ok: false, error: 'Message not found.' }, 404)

      const thread = store.getThreadMessages(accountId, cached.threadKey).map(item => ({
        ...item,
        accountEmail: account.email,
        accountLabel: account.label,
        accountColor: account.color,
      }))
      const aiCache = store.getThreadAiCache(cached.threadKey, cached.uid)
      const conflicts = cached.calendarInvite
        ? findInviteConflicts(cached.calendarInvite, store.listCalendarInvites(30))
        : []
      const phishing = detectPhishingSignals({
        fromName: cached.fromName,
        fromEmail: cached.fromEmail,
        rawHeaders: cached.rawHeaders,
        html: cached.bodyHtml,
        authStatus: cached.authStatus,
      })
      const readingTimeMin = estimateReadingTimeMin(cached.bodyText || cached.snippet)
      const actionItems = extractActionItems(cached.bodyText || cached.snippet || '')
      const receipt = extractReceiptSummary({
        subject: cached.subject,
        fromName: cached.fromName,
        fromEmail: cached.fromEmail,
        text: cached.bodyText || cached.snippet || '',
      })

      return reply({
        ok: true,
        message: {
          ...cached,
          accountEmail: account.email,
          accountLabel: account.label,
          accountColor: account.color,
        },
        thread,
        ai: aiCache,
        calendarConflicts: conflicts,
        phishing,
        readingTimeMin,
        actionItems,
        receipt,
      })
    }

    if (pathname === '/api/desktop/messages/snooze' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || '')
      const folder = String(body.folder || 'INBOX')
      const uid = Number(body.uid)
      const untilMs = body.untilMs === null ? null : Number(body.untilMs)
      if (!accountId || !Number.isFinite(uid))
        return reply({ ok: false, error: 'Invalid snooze target.' }, 400)
      store.setSnooze(accountId, folder, uid, untilMs && Number.isFinite(untilMs) ? untilMs : null)
      return reply({ ok: true, snoozedCount: store.snoozedCount(), accounts: buildAccountSummaries() })
    }

    if (pathname === '/api/desktop/messages/batch' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const action = String(body.action || '')
      const items = Array.isArray(body.items) ? body.items as Array<{ accountId: string, folder: string, uid: number }> : []
      if (items.length === 0)
        return reply({ ok: false, error: 'No messages selected.' }, 400)

      const groups = new Map<string, { accountId: string, folder: string, uids: number[] }>()
      for (const item of items) {
        const uid = Number(item.uid)
        if (!item.accountId || !item.folder || !Number.isFinite(uid))
          continue
        const key = `${item.accountId}::${item.folder}`
        const group = groups.get(key) ?? { accountId: item.accountId, folder: item.folder, uids: [] }
        group.uids.push(uid)
        groups.set(key, group)
      }

      for (const group of groups.values()) {
        const account = findAccount(group.accountId)
        for (const uid of group.uids) {
          if (action === 'markRead')
            store.updateFlags(group.accountId, group.folder, uid, { isRead: true })
          else if (action === 'markUnread')
            store.updateFlags(group.accountId, group.folder, uid, { isRead: false })
          else if (action === 'star')
            store.updateFlags(group.accountId, group.folder, uid, { isStarred: true })
          else if (action === 'unstar')
            store.updateFlags(group.accountId, group.folder, uid, { isStarred: false })
          else if (action === 'archive' || action === 'trash') {
            const targetFolder = store.resolveFolderName(group.accountId, action) || (action === 'archive' ? 'Archive' : 'Trash')
            store.moveCachedMessage(group.accountId, group.folder, uid, targetFolder, action)
          }
        }

        if (account && !account.sendOnly && account.password) {
          void withFreshImap(account, async (client) => {
            if (action === 'markRead')
              await client.setFlagBatch(group.folder, group.uids, '\\Seen', true)
            else if (action === 'markUnread')
              await client.setFlagBatch(group.folder, group.uids, '\\Seen', false)
            else if (action === 'star')
              await client.setFlagBatch(group.folder, group.uids, '\\Flagged', true)
            else if (action === 'unstar')
              await client.setFlagBatch(group.folder, group.uids, '\\Flagged', false)
            else if (action === 'archive' || action === 'trash') {
              const targetFolder = store.resolveFolderName(group.accountId, action)
              if (targetFolder)
                await client.moveMessageBatch(group.folder, group.uids, targetFolder)
            }
          }).catch(() => {
            if (action === 'markRead' || action === 'markUnread' || action === 'star' || action === 'unstar') {
              store.enqueuePendingOp(group.accountId, 'batch_flags', {
                folder: group.folder,
                uids: group.uids,
                flag: action === 'star' || action === 'unstar' ? '\\Flagged' : '\\Seen',
                enabled: action === 'markRead' || action === 'star',
              })
            }
            else if (action === 'archive' || action === 'trash') {
              const targetFolder = store.resolveFolderName(group.accountId, action)
              if (targetFolder)
                store.enqueuePendingOp(group.accountId, 'batch_move', { fromFolder: group.folder, uids: group.uids, targetFolder })
            }
          })
        }
      }

      return reply({ ok: true, count: items.length, accounts: buildAccountSummaries() })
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
          void withFreshImap(acc, async (client) => {
            for (const [folderName, uids] of byFolder)
              await client.setFlagBatch(folderName, uids, '\\Seen', true)
          }).catch(() => {})
        }
      }
      return reply({ ok: true, updated, accounts: buildAccountSummaries() })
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
            await withFreshImap(acc, client => client.emptyFolder(trashFolder))
          }
          catch {}
        }
      }
      return reply({ ok: true, removed, accounts: buildAccountSummaries() })
    }

    // Offline-First Flags Update (0ms SQLite write + IMAP or Pending Queue)
    if (pathname === '/api/desktop/messages/flags' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || '')
      const folder = String(body.folder || 'INBOX')
      const uid = Number(body.uid)
      const account = findAccount(accountId)
      if (!account || !Number.isFinite(uid))
        return reply({ ok: false, error: 'Invalid account or message UID.' }, 400)

      const isRead = typeof body.isRead === 'boolean' ? body.isRead : undefined
      const isStarred = typeof body.isStarred === 'boolean' ? body.isStarred : undefined
      store.updateFlags(accountId, folder, uid, { isRead, isStarred })

      let queued = false
      if (!account.sendOnly && account.password) {
        try {
          await withFreshImap(account, async (client) => {
            if (isRead !== undefined)
              await client.setFlag(folder, uid, '\\Seen', isRead)
            if (isStarred !== undefined)
              await client.setFlag(folder, uid, '\\Flagged', isStarred)
          }, 12_000)
        }
        catch {
          store.enqueuePendingOp(accountId, 'flags', { folder, uid, isRead, isStarred })
          queued = true
        }
      }
      return reply({ ok: true, queued, accounts: buildAccountSummaries() })
    }

    // Offline-First Move Message (supports system roles OR explicit custom folder name)
    if (pathname === '/api/desktop/messages/move' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const accountId = String(body.accountId || '')
      const fromFolder = String(body.folder || 'INBOX')
      const uid = Number(body.uid)
      const targetRole = String(body.targetRole || 'archive') as FolderRole
      const customFolder = body.targetFolder ? String(body.targetFolder) : null
      const account = findAccount(accountId)
      if (!account || !Number.isFinite(uid))
        return reply({ ok: false, error: 'Invalid account or message UID.' }, 400)

      const targetFolder = customFolder || store.resolveFolderName(accountId, targetRole) || (targetRole === 'archive' ? 'Archive' : targetRole === 'trash' ? 'Trash' : targetRole === 'junk' ? 'Junk' : 'INBOX')
      store.moveCachedMessage(accountId, fromFolder, uid, targetFolder, customFolder ? 'other' : targetRole)
      if (targetRole === 'archive' || targetRole === 'trash')
        store.recordTriageEvent(targetRole, 1)

      let queued = false
      if (!account.sendOnly && account.password) {
        try {
          await withFreshImap(account, client => client.moveMessage(fromFolder, uid, targetFolder), 15_000)
        }
        catch {
          store.enqueuePendingOp(accountId, 'move', { fromFolder, uid, targetFolder })
          queued = true
        }
      }
      return reply({ ok: true, queued, targetFolder, accounts: buildAccountSummaries() })
    }

    // Send Email (with Bcc, Markdown -> multipart/alternative HTML, Follow-Up Reminder, Offline Fallback)
    if (pathname === '/api/desktop/send' && request.method === 'POST') {
      const body = await readJsonBody(request)
      const rawAccount = findAccount(String(body.accountId || ''))
      if (!rawAccount)
        return reply({ ok: false, error: 'Select a sender account.' }, 400)
      const account = await ensureFreshAccount(rawAccount)
      const to = parseRecipientField(body.to)
      const cc = parseRecipientField(body.cc)
      const bcc = parseRecipientField(body.bcc)
      const subject = String(body.subject || '').trim()
      const text = String(body.text || '').trim()
      if (to.length === 0)
        return reply({ ok: false, error: 'Enter at least one recipient in To.' }, 400)
      if (!subject && !text)
        return reply({ ok: false, error: 'Add a subject or message body before sending.' }, 400)

      const fromAlias = typeof body.fromAlias === 'string' && body.fromAlias.includes('@') ? body.fromAlias.trim() : undefined
      try {
        const attachments = loadOutgoingAttachments(body.attachmentPaths)
        const html = body.plainOnly ? undefined : markdownToEmailHtml(text)
        const sent = await sendFreshSmtp(account, {
          fromAlias,
          to,
          cc,
          bcc,
          subject: subject || '(No subject)',
          text,
          html,
          inReplyTo: body.inReplyTo ? String(body.inReplyTo) : undefined,
          references: body.references ? String(body.references) : undefined,
          attachments,
        })

        if (body.draftId)
          store.deleteDraft(String(body.draftId))

        // Optional "Remind me if no reply" follow-up tracker
        const followUpMs = Number(body.followUpAtMs)
        if (Number.isFinite(followUpMs) && followUpMs > Date.now()) {
          const threadKey = computeThreadKey({
            subject: subject || '(No subject)',
            messageId: sent.messageId,
            inReplyTo: body.inReplyTo ? String(body.inReplyTo) : undefined,
            references: body.references ? String(body.references) : undefined,
          })
          store.createFollowUp({
            accountId: account.id,
            threadKey,
            subject: subject || '(No subject)',
            recipientEmail: to[0] || '',
            remindAtMs: followUpMs,
          })
        }

        if (!account.sendOnly && account.provider === 'custom') {
          const sentFolder = store.resolveFolderName(account.id, 'sent')
          if (sentFolder)
            void withFreshImap(account, client => client.appendMessage(sentFolder, sent.raw)).catch(() => {})
        }
        return reply({
          ok: true,
          messageId: sent.messageId,
          from: fromAlias || account.email,
          accepted: sent.accepted,
          draftCount: store.draftCount(),
        })
      }
      catch (err) {
        // Offline outbox fallback when requested or on transient network failure
        if (body.queueIfOffline !== false) {
          const queued = store.queueScheduled({
            accountId: account.id,
            fromAlias,
            toText: to.join(', '),
            ccText: cc.join(', '),
            bccText: bcc.join(', '),
            subject: subject || '(No subject)',
            body: text,
            inReplyTo: body.inReplyTo ? String(body.inReplyTo) : undefined,
            references: body.references ? String(body.references) : undefined,
            attachmentPaths: Array.isArray(body.attachmentPaths) ? body.attachmentPaths.map(String) : [],
            sendAtMs: Date.now() + 30_000,
          })
          store.markScheduledFailed(queued.id, err instanceof Error ? err.message : String(err))
          return reply({
            ok: true,
            queuedOffline: true,
            outboxId: queued.id,
            from: fromAlias || account.email,
            scheduledCount: store.scheduledCount(),
            warning: `Offline - queued in Outbox to retry automatically (${err instanceof Error ? err.message : 'network error'}).`,
          })
        }
        return reply({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502)
      }
    }

    return reply({ ok: false, error: `Unknown desktop agent route: ${pathname}` }, 404)
  }

  return {
    handler,
    store,
    syncAllAccounts,
    syncAccount,
    processScheduledAndSnoozed,
    flushPendingImapOps,
    getAccounts,
    buildAccountSummaries,
    close: () => {
      if (backgroundTimer)
        clearInterval(backgroundTimer)
      if (schedulerTimer)
        clearInterval(schedulerTimer)
      if (activeSpeechProc) {
        try {
          activeSpeechProc.kill()
        }
        catch {}
      }
      realtimePool.stop()
      store.close()
    },
  }
}

const defaultAgent = createMailDesktopAgent({ autoSyncOnBoot: true })
export default defaultAgent.handler
