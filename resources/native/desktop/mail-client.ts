import { readCraftStorage, writeCraftStorage } from '../desktop-sync'

export const DEFAULT_MAIL_ORIGIN = 'https://mail.stacksjs.com'
export const DEFAULT_DESKTOP_AGENT_URL = 'http://127.0.0.1:47911'
const ORIGIN_STORAGE_KEY = 'mail.native.origin.v1'
const WEBMAIL_STORAGE_KEY = 'mail.native.webmail.v1'

export type MailboxFolder = 'inbox' | 'starred' | 'snoozed' | 'sent' | 'archive' | 'junk' | 'trash'
export type BatchAction = 'markRead' | 'markUnread' | 'star' | 'unstar' | 'archive' | 'trash'

export interface MailHealthSnapshot {
  ok: boolean
  checkedAt: string
  origin: string
  statusText: string
  version?: string
  signupEnabled: boolean
  billingEnabled: boolean
  domainsEnabled: boolean
  error?: string
}

export interface DesktopMailAccount {
  id: string
  label: string
  name: string
  email: string
  username: string
  provider: string
  imapHost?: string
  imapPort?: number
  smtpHost?: string
  smtpPort?: number
  sendOnly: boolean
  color: string
  source: 'env' | 'local'
  hasPassword: boolean
  inboxUnread: number
  inboxTotal: number
  starred: number
  sentTotal: number
  junkTotal: number
  trashTotal: number
  signature: string
  syncOk: boolean
  lastSyncedAt: string | null
  syncError: string | null
}

export interface DesktopMailAttachment {
  filename: string
  contentType: string
  size: number
}

export interface DesktopPickedFile extends DesktopMailAttachment {
  path: string
}

export interface DesktopMailLink {
  label: string
  url: string
}

export interface DesktopAuthStatus {
  spf: string
  dkim: string
  dmarc: string
}

export interface DesktopUnsubscribe {
  url?: string
  mailto?: string
}

export interface DesktopMailMessage {
  accountId: string
  accountEmail: string
  accountLabel: string
  accountColor: string
  folder: string
  role: string
  uid: number
  subject: string
  fromName: string
  fromEmail: string
  toList: string[]
  ccList: string[]
  date: string
  dateMs: number
  messageId: string
  inReplyTo: string
  references: string
  threadKey: string
  threadCount: number
  isRead: boolean
  isStarred: boolean
  hasAttachments: boolean
  size: number
  snippet: string
  rawHeaders: string | null
  authStatus: DesktopAuthStatus | null
  unsubscribe: DesktopUnsubscribe | null
  snoozedUntilMs: number | null
  bodyText: string | null
  links: DesktopMailLink[]
  attachments: DesktopMailAttachment[]
}

export interface DesktopMailDraft {
  id: string
  accountId: string
  toText: string
  ccText: string
  subject: string
  body: string
  inReplyTo: string
  references: string
  updatedAt: string
}

export interface DesktopScheduledEmail {
  id: string
  accountId: string
  toText: string
  ccText: string
  subject: string
  body: string
  inReplyTo: string
  references: string
  attachmentPaths: string[]
  sendAtMs: number
  createdAt: string
}

export interface DesktopContact {
  name: string
  email: string
  count: number
}

export function readEventText(event: unknown): string {
  if (typeof event === 'string')
    return event
  if (event && typeof event === 'object') {
    const obj = event as Record<string, any>
    if (typeof obj.text === 'string')
      return obj.text
    if (typeof obj.value === 'string')
      return obj.value
    if (typeof obj.detail?.value === 'string')
      return obj.detail.value
    if (typeof obj.target?.value === 'string')
      return obj.target.value
  }
  return ''
}

export function desktopAgentBaseUrl(): string {
  try {
    const g = globalThis as Record<string, any>
    if (g.__stxNativeBridge && typeof g.__stxNativeBridge === 'object')
      return ''
    const fromCraft = String(g.craft?.config?.apiUrl ?? '').trim()
    if (fromCraft)
      return fromCraft.replace(/\/+$/, '')
  }
  catch {}
  return DEFAULT_DESKTOP_AGENT_URL
}

export function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed)
    return DEFAULT_MAIL_ORIGIN
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
    return parsed.origin
  }
  catch {
    return DEFAULT_MAIL_ORIGIN
  }
}

export function loadMailOrigin(): string {
  const saved = readCraftStorage(ORIGIN_STORAGE_KEY)
  return saved ? normalizeOrigin(saved) : DEFAULT_MAIL_ORIGIN
}

export function saveMailOrigin(origin: string): string {
  const normalized = normalizeOrigin(origin)
  writeCraftStorage(ORIGIN_STORAGE_KEY, normalized)
  return normalized
}

export function loadWebmailOrigin(): string {
  const saved = readCraftStorage(WEBMAIL_STORAGE_KEY)
  return saved ? normalizeOrigin(saved) : ''
}

export function saveWebmailOrigin(origin: string): string {
  const trimmed = origin.trim()
  if (!trimmed) {
    writeCraftStorage(WEBMAIL_STORAGE_KEY, '')
    return ''
  }
  const normalized = normalizeOrigin(trimmed)
  writeCraftStorage(WEBMAIL_STORAGE_KEY, normalized)
  return normalized
}

export function computeSnoozePresetMs(preset: 'later' | 'tomorrow' | 'next_week'): number {
  const now = new Date()
  if (preset === 'later')
    return now.getTime() + 3 * 3_600_000
  if (preset === 'tomorrow') {
    const d = new Date(now)
    d.setDate(d.getDate() + 1)
    d.setHours(9, 0, 0, 0)
    return d.getTime()
  }
  const d = new Date(now)
  const daysToMonday = ((8 - d.getDay()) % 7) || 7
  d.setDate(d.getDate() + daysToMonday)
  d.setHours(9, 0, 0, 0)
  return d.getTime()
}

export function computeSchedulePresetMs(preset: 'hour' | 'tomorrow_morning'): number {
  const now = new Date()
  if (preset === 'hour')
    return now.getTime() + 3_600_000
  const d = new Date(now)
  d.setDate(d.getDate() + 1)
  d.setHours(9, 0, 0, 0)
  return d.getTime()
}

export function formatRelativeDate(dateMs: number): string {
  if (!dateMs || !Number.isFinite(dateMs))
    return ''
  const now = new Date()
  const target = new Date(dateMs)
  const diffMs = now.getTime() - target.getTime()
  if (diffMs < 0)
    return target.toLocaleDateString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  if (diffMs < 60_000)
    return 'Now'
  if (diffMs < 3_600_000)
    return `${Math.max(1, Math.floor(diffMs / 60_000))}m`
  if (now.toDateString() === target.toDateString())
    return target.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (diffMs < 2 * 86_400_000)
    return 'Yesterday'
  if (now.getFullYear() === target.getFullYear())
    return target.toLocaleDateString([], { month: 'short', day: 'numeric' })
  return target.toLocaleDateString([], { month: 'short', day: 'numeric', year: '2-digit' })
}

export function formatFullDate(dateMs: number): string {
  if (!dateMs || !Number.isFinite(dateMs))
    return ''
  return new Date(dateMs).toLocaleString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

export function initialsFor(name: string, email: string): string {
  const source = (name || email || 'M').replace(/["'<>]/g, '').trim()
  const parts = source.split(/[\s.@_-]+/).filter(Boolean)
  if (parts.length >= 2)
    return `${parts[0]![0]!}${parts[1]![0]!}`.toUpperCase()
  return source.slice(0, 2).toUpperCase() || 'M'
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024)
    return `${bytes || 0} B`
  if (bytes < 1024 * 1024)
    return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function agentRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${desktopAgentBaseUrl()}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
    cache: 'no-store',
  })
  const data = await res.json().catch(() => ({})) as Record<string, any>
  if (!res.ok)
    throw new Error(String(data.error || `Desktop agent returned HTTP ${res.status}`))
  return data as T
}

export async function fetchDesktopAccounts(): Promise<{
  ok: boolean
  envPath: string
  envDetected: boolean
  accounts: DesktopMailAccount[]
  totalUnread: number
  totalStarred: number
  draftCount: number
  snoozedCount: number
  scheduledCount: number
  syncing: boolean
}> {
  return agentRequest('/api/desktop/accounts')
}

export async function saveAccountSignature(accountId: string, signature: string): Promise<{
  ok: boolean
  accounts: DesktopMailAccount[]
}> {
  return agentRequest('/api/desktop/account-prefs', {
    method: 'POST',
    body: JSON.stringify({ accountId, signature }),
  })
}

export async function fetchContacts(q = ''): Promise<{ ok: boolean, contacts: DesktopContact[] }> {
  const qs = new URLSearchParams()
  if (q.trim())
    qs.set('q', q.trim())
  return agentRequest(`/api/desktop/contacts?${qs.toString()}`)
}

export async function pickAttachmentFiles(): Promise<{ ok: boolean, files: DesktopPickedFile[] }> {
  return agentRequest('/api/desktop/pick-files', { method: 'POST' })
}

export async function syncDesktopAccounts(accountId = 'all', limit = 40): Promise<{
  ok: boolean
  results: Array<{ accountId: string, ok: boolean, synced: number, newUnread?: number, error?: string }>
  accounts: DesktopMailAccount[]
  draftCount: number
  snoozedCount: number
  scheduledCount: number
}> {
  return agentRequest('/api/desktop/accounts/sync', {
    method: 'POST',
    body: JSON.stringify({ accountId, limit }),
  })
}

export async function testDesktopAccount(accountId: string): Promise<{
  ok: boolean
  accountId: string
  imap: { ok: boolean, folders?: number, error?: string }
  smtp: { ok: boolean, error?: string }
}> {
  return agentRequest('/api/desktop/accounts/test', {
    method: 'POST',
    body: JSON.stringify({ accountId }),
  })
}

export async function addDesktopAccount(input: {
  email: string
  password: string
  label?: string
  name?: string
  username?: string
  provider?: string
  imapHost?: string
  imapPort?: number
  smtpHost?: string
  smtpPort?: number
}): Promise<{ ok: boolean, account: DesktopMailAccount }> {
  return agentRequest('/api/desktop/accounts', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function removeDesktopAccount(id: string): Promise<{ ok: boolean }> {
  return agentRequest(`/api/desktop/accounts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

export async function fetchDesktopDrafts(): Promise<{ ok: boolean, drafts: DesktopMailDraft[] }> {
  return agentRequest('/api/desktop/drafts')
}

export async function saveDesktopDraft(input: {
  id?: string
  accountId: string
  to: string
  cc?: string
  subject: string
  body: string
  inReplyTo?: string
  references?: string
}): Promise<{ ok: boolean, draft: DesktopMailDraft, draftCount: number }> {
  return agentRequest('/api/desktop/drafts', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function deleteDesktopDraft(id: string): Promise<{ ok: boolean, draftCount: number }> {
  return agentRequest(`/api/desktop/drafts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

export async function fetchScheduledEmails(): Promise<{ ok: boolean, items: DesktopScheduledEmail[] }> {
  return agentRequest('/api/desktop/scheduled')
}

export async function queueScheduledEmail(input: {
  accountId: string
  to: string
  cc?: string
  subject: string
  text: string
  inReplyTo?: string
  references?: string
  attachmentPaths?: string[]
  draftId?: string
  sendAtMs: number
}): Promise<{ ok: boolean, item: DesktopScheduledEmail, scheduledCount: number, draftCount: number }> {
  return agentRequest('/api/desktop/scheduled', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function cancelScheduledEmail(id: string): Promise<{ ok: boolean, scheduledCount: number }> {
  return agentRequest(`/api/desktop/scheduled/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

export async function fetchDesktopMessages(params: {
  account?: string
  folder?: MailboxFolder
  q?: string
  unread?: boolean
  starred?: boolean
  limit?: number
} = {}): Promise<{ ok: boolean, items: DesktopMailMessage[] }> {
  const qs = new URLSearchParams()
  if (params.account)
    qs.set('account', params.account)
  if (params.folder)
    qs.set('folder', params.folder)
  if (params.q && params.q.trim())
    qs.set('q', params.q.trim())
  if (params.unread)
    qs.set('unread', '1')
  if (params.starred)
    qs.set('starred', '1')
  if (params.limit)
    qs.set('limit', String(params.limit))
  return agentRequest(`/api/desktop/messages?${qs.toString()}`)
}

export async function fetchDesktopMessageDetail(
  accountId: string,
  uid: number,
  folder: string,
): Promise<{ ok: boolean, message: DesktopMailMessage, thread: DesktopMailMessage[] }> {
  const qs = new URLSearchParams({ folder })
  return agentRequest(`/api/desktop/messages/${encodeURIComponent(accountId)}/${uid}?${qs.toString()}`)
}

export async function downloadAttachment(
  accountId: string,
  uid: number,
  folder: string,
  index: number,
  reveal = true,
): Promise<{ ok: boolean, filename: string, path: string, size: number }> {
  return agentRequest(`/api/desktop/messages/${encodeURIComponent(accountId)}/${uid}/attachments/${index}/save`, {
    method: 'POST',
    body: JSON.stringify({ folder, reveal }),
  })
}

export async function exportMessageEml(
  accountId: string,
  uid: number,
  folder: string,
): Promise<{ ok: boolean, filename: string, path: string }> {
  return agentRequest(`/api/desktop/messages/${encodeURIComponent(accountId)}/${uid}/export`, {
    method: 'POST',
    body: JSON.stringify({ folder, reveal: true }),
  })
}

export async function snoozeDesktopMessage(
  accountId: string,
  folder: string,
  uid: number,
  untilMs: number | null,
): Promise<{ ok: boolean, snoozedCount: number, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/messages/snooze', {
    method: 'POST',
    body: JSON.stringify({ accountId, folder, uid, untilMs }),
  })
}

export async function batchUpdateMessages(
  action: BatchAction,
  items: Array<{ accountId: string, folder: string, uid: number }>,
): Promise<{ ok: boolean, count: number, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/messages/batch', {
    method: 'POST',
    body: JSON.stringify({ action, items }),
  })
}

export async function updateMessageFlags(
  accountId: string,
  folder: string,
  uid: number,
  patch: { isRead?: boolean, isStarred?: boolean },
): Promise<{ ok: boolean, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/messages/flags', {
    method: 'POST',
    body: JSON.stringify({ accountId, folder, uid, ...patch }),
  })
}

export async function moveDesktopMessage(
  accountId: string,
  folder: string,
  uid: number,
  targetRole: 'archive' | 'trash' | 'inbox',
): Promise<{ ok: boolean, targetFolder: string, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/messages/move', {
    method: 'POST',
    body: JSON.stringify({ accountId, folder, uid, targetRole }),
  })
}

export async function markAllRead(accountId = 'all', folder: MailboxFolder = 'inbox'): Promise<{
  ok: boolean
  updated: number
  accounts: DesktopMailAccount[]
}> {
  return agentRequest('/api/desktop/messages/mark-all-read', {
    method: 'POST',
    body: JSON.stringify({ accountId, folder }),
  })
}

export async function emptyTrash(accountId = 'all'): Promise<{
  ok: boolean
  removed: number
  accounts: DesktopMailAccount[]
}> {
  return agentRequest('/api/desktop/messages/empty-trash', {
    method: 'POST',
    body: JSON.stringify({ accountId }),
  })
}

export async function sendDesktopEmail(payload: {
  accountId: string
  to: string
  cc?: string
  subject: string
  text: string
  inReplyTo?: string
  references?: string
  attachmentPaths?: string[]
  draftId?: string
}): Promise<{ ok: boolean, messageId: string, from: string, accepted: string[], draftCount: number }> {
  return agentRequest('/api/desktop/send', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function fetchMailHealth(origin: string): Promise<MailHealthSnapshot> {
  const base = normalizeOrigin(origin)
  const checkedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  try {
    const res = await fetch(`${base}/api/status`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    })
    if (!res.ok) {
      return {
        ok: false,
        checkedAt,
        origin: base,
        statusText: `HTTP ${res.status}`,
        signupEnabled: false,
        billingEnabled: false,
        domainsEnabled: false,
        error: `Status endpoint returned ${res.status}.`,
      }
    }
    const data = await res.json() as Record<string, any>
    return {
      ok: data.ok !== false,
      checkedAt,
      origin: base,
      version: typeof data.version === 'string' ? data.version : undefined,
      statusText: data.ok !== false ? 'Online' : 'Degraded',
      signupEnabled: Boolean(data.signupEnabled),
      billingEnabled: Boolean(data.billingEnabled),
      domainsEnabled: Boolean(data.domainsEnabled),
    }
  }
  catch (err) {
    return {
      ok: false,
      checkedAt,
      origin: base,
      statusText: 'Offline',
      signupEnabled: false,
      billingEnabled: false,
      domainsEnabled: false,
      error: err instanceof Error ? err.message : 'Unable to reach Mail server.',
    }
  }
}

export const SELF_HOST_SNIPPET = `bun init -y && bun add --exact @stacksjs/mail@0.3.26`
