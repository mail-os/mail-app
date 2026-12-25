import { readCraftStorage, writeCraftStorage } from '../desktop-sync'

export const DEFAULT_MAIL_ORIGIN = 'https://mail.stacksjs.com'
export const DEFAULT_DESKTOP_AGENT_URL = 'http://127.0.0.1:47911'
const ORIGIN_STORAGE_KEY = 'mail.native.origin.v1'
const WEBMAIL_STORAGE_KEY = 'mail.native.webmail.v1'

export type MailboxFolder = 'inbox' | 'starred' | 'snoozed' | 'set-aside' | 'feed' | 'paper-trail' | 'sent' | 'archive' | 'junk' | 'trash'
export type BatchAction = 'markRead' | 'markUnread' | 'star' | 'unstar' | 'archive' | 'trash'
export type MessageCategory = 'people' | 'notification' | 'newsletter' | 'receipt' | 'calendar'
export type GatekeeperDecision = 'approved' | 'pending' | 'blocked'
export type ListDensity = 'compact' | 'comfortable' | 'cozy'
export type AccountWorkspace = 'all' | 'work' | 'personal' | 'other'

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
  authMode?: 'password' | 'xoauth2'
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
  workspace: 'work' | 'personal' | 'other'
  displayName: string
  aliases: string[]
  quietHoursStart: string
  quietHoursEnd: string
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
  oneClickPost?: boolean
}

export type DesktopNativeBlock =
  | { type: 'heading', level: 1 | 2 | 3, text: string }
  | { type: 'paragraph', text: string }
  | { type: 'list', items: string[] }
  | { type: 'quote', text: string }
  | { type: 'cta', label: string, url: string }
  | { type: 'code', text: string }
  | { type: 'table', rows: Array<{ key: string, value: string }> }
  | { type: 'image', url: string, alt: string }

export interface DesktopPackageTracking {
  carrier: 'UPS' | 'FedEx' | 'USPS' | 'DHL'
  code: string
  url: string
}

export interface DesktopCalendarInvite {
  uid: string
  summary: string
  description: string
  location: string
  startIso: string
  endIso: string
  startMs: number
  endMs: number
  allDay: boolean
  method: string
  status: string
  sequence: number
  organizerEmail: string
  organizerName: string
  attendees: Array<{ email: string, name?: string, partstat?: string }>
  meetingUrl?: string
  googleCalendarUrl: string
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
  customTitle: string | null
  threadNote: string | null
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
  threadParticipants: string[]
  isRead: boolean
  isStarred: boolean
  isPinned: boolean
  isSetAside: boolean
  isMuted: boolean
  isVip: boolean
  category: MessageCategory
  gatekeeperState: GatekeeperDecision
  hasAttachments: boolean
  size: number
  snippet: string
  rawHeaders: string | null
  authStatus: DesktopAuthStatus | null
  unsubscribe: DesktopUnsubscribe | null
  snoozedUntilMs: number | null
  bodyText: string | null
  bodyHtml: string | null
  blocks: DesktopNativeBlock[]
  quotedText: string
  trackersBlocked: string[]
  otpCode: string | null
  tracking: DesktopPackageTracking | null
  calendarInvite: DesktopCalendarInvite | null
  links: DesktopMailLink[]
  attachments: DesktopMailAttachment[]
  labels?: Array<{ id: string, name: string, color: string }>
}

export interface DesktopLabel {
  id: string
  name: string
  color: string
  count: number
}

export interface DesktopInboxAnalytics {
  streakDays: number
  clearedToday: number
  cleared7d: number
  sent7d: number
  received7d: number
  medianReplyMinutes: number | null
  noisySenders: Array<{
    senderEmail: string
    senderName: string
    totalCount: number
    unreadCount: number
  }>
  hourlyBuckets: {
    morning: number
    afternoon: number
    evening: number
  }
}

export interface DesktopReceiptSummary {
  merchant: string
  amount: number
  currency: 'USD' | 'EUR' | 'GBP' | 'CAD' | 'AUD'
  formattedAmount: string
  invoiceNumber: string | null
  status: 'Paid' | 'Due' | 'Refunded' | 'Renewal'
}

export interface DesktopPaperTrailItem {
  accountId: string
  folder: string
  uid: number
  date: string
  dateMs: number
  subject: string
  fromEmail: string
  receipt: DesktopReceiptSummary
}

export interface DesktopMailDraft {
  id: string
  accountId: string
  fromAlias?: string
  toText: string
  ccText: string
  bccText: string
  subject: string
  body: string
  inReplyTo: string
  references: string
  attachmentPaths?: string[]
  updatedAt: string
}

export interface DesktopScheduledEmail {
  id: string
  accountId: string
  fromAlias?: string
  toText: string
  ccText: string
  bccText: string
  subject: string
  body: string
  inReplyTo: string
  references: string
  attachmentPaths: string[]
  sendAtMs: number
  status: 'queued' | 'sending' | 'failed'
  retryCount: number
  lastError: string | null
  createdAt: string
}

export interface DesktopContact {
  name: string
  email: string
  count: number
}

export interface DesktopSplitInbox {
  id: string
  name: string
  icon: string
  kind: 'builtin' | 'custom'
  categories?: MessageCategory[]
  senders?: string[]
  domains?: string[]
  keywords?: string[]
  onlyVip?: boolean
  autoArchive?: boolean
  position: number
}

export interface DesktopSnippet {
  id: string
  name: string
  shortcut: string
  subject: string
  body: string
  toDefault: string
  ccDefault: string
  updatedAt: string
}

export interface DesktopMailRule {
  id: string
  name: string
  enabled: boolean
  matchFrom?: string
  matchDomain?: string
  matchSubject?: string
  actionCategory?: MessageCategory
  actionSplitId?: string
  actionArchive?: boolean
  actionPin?: boolean
  actionMarkRead?: boolean
  actionMute?: boolean
  createdAt: string
}

export interface DesktopFollowUp {
  id: string
  accountId: string
  threadKey: string
  subject: string
  recipientEmail: string
  remindAtMs: number
  status: 'pending' | 'due' | 'resolved' | 'dismissed'
  createdAt: string
}

export interface DesktopContactProfile {
  email: string
  name: string
  domain: string
  messageCount: number
  isVip: boolean
  gatekeeper: GatekeeperDecision
  categoryOverride: MessageCategory | null
  autoArchive: boolean
  note: string
  recentMessages: DesktopMailMessage[]
  sharedAttachments: Array<{ accountId: string, folder: string, uid: number, index: number, filename: string, size: number, dateMs: number }>
}

export interface DesktopSubscription {
  senderEmail: string
  senderName: string
  domain: string
  count: number
  unreadCount: number
  latestDateMs: number
  unsubscribe: DesktopUnsubscribe | null
  latestRef: { accountId: string, folder: string, uid: number }
}

export interface DesktopHubFile {
  accountId: string
  folder: string
  uid: number
  index: number
  filename: string
  contentType: string
  size: number
  subject: string
  fromName: string
  fromEmail: string
  dateMs: number
}

export interface DesktopCustomFolder {
  accountId: string
  name: string
  displayName?: string
  role: string
  delimiter: string
}

export interface DesktopAiConfig {
  enabled: boolean
  provider: 'ollama' | 'openai' | 'anthropic' | 'bedrock' | 'openai-compatible'
  model: string
  baseUrl?: string
  hasApiKey: boolean
  autoSummarize: boolean
  instantReplies: boolean
  ghostComplete: boolean
  autoDrafts: boolean
  voiceStyleNotes: string
}

export interface DesktopThreadSummary {
  tldr: string
  bullets: string[]
  actionItems: Array<{ text: string, dueHint?: string }>
  generatedAt: string
}

export interface DesktopThreadAiCache {
  threadKey: string
  latestUid: number
  summary: DesktopThreadSummary | null
  instantReplies: string[]
  autoDraft: string | null
  updatedAt: string
}

export interface DesktopFreeSlot {
  dayLabel: string
  dateIso: string
  startMs: number
  endMs: number
  formatted: string
}

export interface DesktopBriefing {
  topPriority: DesktopMailMessage[]
  waitingOnYou: DesktopMailMessage[]
  waitingOnOthers: DesktopFollowUp[]
  todayEvents: DesktopCalendarInvite[]
  unreadImportantCount: number
  setAsideCount: number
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

export function computeSnoozePresetMs(preset: 'later' | 'tonight' | 'tomorrow' | 'weekend' | 'next_week'): number {
  const now = new Date()
  if (preset === 'later')
    return now.getTime() + 3 * 3_600_000
  if (preset === 'tonight') {
    const d = new Date(now)
    d.setHours(18, 0, 0, 0)
    if (d.getTime() <= now.getTime())
      d.setHours(20, 0, 0, 0)
    return d.getTime()
  }
  if (preset === 'tomorrow') {
    const d = new Date(now)
    d.setDate(d.getDate() + 1)
    d.setHours(9, 0, 0, 0)
    return d.getTime()
  }
  if (preset === 'weekend') {
    const d = new Date(now)
    const daysToSat = ((6 - d.getDay()) + 7) % 7 || 7
    d.setDate(d.getDate() + daysToSat)
    d.setHours(9, 0, 0, 0)
    return d.getTime()
  }
  const d = new Date(now)
  const daysToMonday = ((8 - d.getDay()) % 7) || 7
  d.setDate(d.getDate() + daysToMonday)
  d.setHours(9, 0, 0, 0)
  return d.getTime()
}

export function computeSchedulePresetMs(preset: 'hour' | 'tomorrow_morning' | 'next_monday'): number {
  const now = new Date()
  if (preset === 'hour')
    return now.getTime() + 3_600_000
  if (preset === 'next_monday')
    return computeSnoozePresetMs('next_week')
  const d = new Date(now)
  d.setDate(d.getDate() + 1)
  d.setHours(9, 0, 0, 0)
  return d.getTime()
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const SHORT_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

function formatClockTime(d: Date): string {
  const h24 = d.getHours()
  const h12 = h24 % 12 || 12
  const m = String(d.getMinutes()).padStart(2, '0')
  return `${h12}:${m} ${h24 >= 12 ? 'PM' : 'AM'}`
}

export function formatRelativeDate(dateMs: number): string {
  if (!dateMs || !Number.isFinite(dateMs))
    return ''
  const now = new Date()
  const target = new Date(dateMs)
  const diffMs = now.getTime() - target.getTime()
  const mon = SHORT_MONTHS[target.getMonth()] ?? ''
  const day = target.getDate()
  if (diffMs < 0)
    return `${mon} ${day}, ${formatClockTime(target)}`
  if (diffMs < 60_000)
    return 'Now'
  if (diffMs < 3_600_000)
    return `${Math.max(1, Math.floor(diffMs / 60_000))}m`
  if (
    now.getFullYear() === target.getFullYear()
    && now.getMonth() === target.getMonth()
    && now.getDate() === target.getDate()
  )
    return formatClockTime(target)
  if (diffMs < 2 * 86_400_000)
    return 'Yesterday'
  if (now.getFullYear() === target.getFullYear())
    return `${mon} ${day}`
  return `${mon} ${day}, ${String(target.getFullYear()).slice(-2)}`
}

export function formatFullDate(dateMs: number): string {
  if (!dateMs || !Number.isFinite(dateMs))
    return ''
  const d = new Date(dateMs)
  const wd = SHORT_WEEKDAYS[d.getDay()] ?? ''
  const mon = SHORT_MONTHS[d.getMonth()] ?? ''
  return `${wd}, ${mon} ${d.getDate()} · ${formatClockTime(d)}`
}

export function initialsFor(name: string, email: string): string {
  const source = (name || email || 'M').replace(/["'<>]/g, '').trim()
  const parts = source.split(/[\s.@_-]+/).filter(Boolean)
  if (parts.length >= 2)
    return `${parts[0]![0]!}${parts[1]![0]!}`.toUpperCase()
  return source.slice(0, 2).toUpperCase() || 'M'
}

const AVATAR_PALETTE = ['#2563eb', '#7c3aed', '#0d9488', '#d97706', '#e11d48', '#4f46e5', '#059669', '#0284c7']

export function avatarColorFor(seed: string): string {
  const s = (seed || 'mail').toLowerCase()
  let h = 0
  for (let i = 0; i < s.length; i++)
    h = ((h << 5) - h + s.charCodeAt(i)) | 0
  return AVATAR_PALETTE[Math.abs(h) % AVATAR_PALETTE.length]!
}

export function expandSnippetVariables(
  template: string,
  vars: { firstName?: string, fullName?: string, email?: string, company?: string, myName?: string },
): string {
  const today = new Date().toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })
  const tomorrowDate = new Date(Date.now() + 86_400_000).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })
  return template
    .replace(/\{first_name\}/gi, vars.firstName || 'there')
    .replace(/\{full_name\}/gi, vars.fullName || vars.firstName || 'there')
    .replace(/\{email\}/gi, vars.email || '')
    .replace(/\{company\}/gi, vars.company || '')
    .replace(/\{my_name\}/gi, vars.myName || '')
    .replace(/\{today\}/gi, today)
    .replace(/\{tomorrow\}/gi, tomorrowDate)
}

export function buildMailPermalink(msg: Pick<DesktopMailMessage, 'accountId' | 'folder' | 'uid' | 'messageId'>): string {
  const id = msg.messageId ? encodeURIComponent(msg.messageId) : `${msg.uid}`
  return `mailos://thread/${encodeURIComponent(msg.accountId)}/${encodeURIComponent(msg.folder)}/${id}`
}

export function buildTaskAppUrl(app: 'things' | 'todoist' | 'obsidian' | 'linear', msg: DesktopMailMessage): string {
  const title = msg.customTitle || msg.subject
  const link = buildMailPermalink(msg)
  const notes = `From: ${msg.fromName} <${msg.fromEmail}>\nLink: ${link}\n\n${msg.snippet}`
  if (app === 'things')
    return `things:///add?title=${encodeURIComponent(title)}&notes=${encodeURIComponent(notes)}`
  if (app === 'todoist')
    return `todoist://addtask?content=${encodeURIComponent(`${title} (${link})`)}`
  if (app === 'obsidian')
    return `obsidian://new?name=${encodeURIComponent(title.slice(0, 60))}&content=${encodeURIComponent(`# ${title}\n\n${notes}`)}`
  return `https://linear.app/new?title=${encodeURIComponent(title)}&description=${encodeURIComponent(notes)}`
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
  setAsideCount: number
  pendingOps: number
  gatekeeperEnabled: boolean
  gatekeeperPending: number
  splitCounts: Record<string, number>
  syncing: boolean
}> {
  return agentRequest('/api/desktop/accounts')
}

export async function saveAccountSignature(accountId: string, signature: string): Promise<{ ok: boolean, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/account-prefs', { method: 'POST', body: JSON.stringify({ accountId, signature }) })
}

export async function saveAccountPrefs(accountId: string, patch: {
  signature?: string
  workspace?: 'work' | 'personal' | 'other'
  displayName?: string
  color?: string
  aliases?: string[]
  quietHoursStart?: string
  quietHoursEnd?: string
}): Promise<{ ok: boolean, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/account-prefs', { method: 'POST', body: JSON.stringify({ accountId, ...patch }) })
}

export async function fetchCustomFolders(accountId = 'all'): Promise<{ ok: boolean, folders: DesktopCustomFolder[] }> {
  return agentRequest(`/api/desktop/folders?account=${encodeURIComponent(accountId)}`)
}

export async function fetchSplits(accountId = 'all'): Promise<{ ok: boolean, splits: DesktopSplitInbox[], counts: Record<string, number> }> {
  return agentRequest(`/api/desktop/splits?account=${encodeURIComponent(accountId)}`)
}

export async function saveCustomSplit(input: {
  id?: string
  name: string
  icon?: string
  domains?: string[]
  senders?: string[]
  keywords?: string[]
  onlyVip?: boolean
  autoArchive?: boolean
}): Promise<{ ok: boolean, split: DesktopSplitInbox, splits: DesktopSplitInbox[] }> {
  return agentRequest('/api/desktop/splits', { method: 'POST', body: JSON.stringify(input) })
}

export async function deleteCustomSplit(id: string): Promise<{ ok: boolean, splits: DesktopSplitInbox[] }> {
  return agentRequest(`/api/desktop/splits/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function markSplitDone(splitId: string, accountId = 'all'): Promise<{
  ok: boolean
  archived: number
  accounts: DesktopMailAccount[]
  splitCounts: Record<string, number>
}> {
  return agentRequest(`/api/desktop/splits/${encodeURIComponent(splitId)}/mark-done`, {
    method: 'POST',
    body: JSON.stringify({ accountId }),
  })
}

export async function fetchGatekeeper(accountId = 'all'): Promise<{ ok: boolean, enabled: boolean, pending: DesktopMailMessage[] }> {
  return agentRequest(`/api/desktop/gatekeeper?account=${encodeURIComponent(accountId)}`)
}

export async function toggleGatekeeper(enabled: boolean): Promise<{ ok: boolean, enabled: boolean }> {
  return agentRequest('/api/desktop/gatekeeper/toggle', { method: 'POST', body: JSON.stringify({ enabled }) })
}

export async function decideGatekeeper(input: {
  senderKey: string
  decision: GatekeeperDecision
  categoryOverride?: MessageCategory
  isVip?: boolean
  autoArchive?: boolean
}): Promise<{ ok: boolean, pending: DesktopMailMessage[], accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/gatekeeper/decide', { method: 'POST', body: JSON.stringify(input) })
}

export async function fetchContacts(q = ''): Promise<{ ok: boolean, contacts: DesktopContact[] }> {
  const qs = new URLSearchParams()
  if (q.trim())
    qs.set('q', q.trim())
  return agentRequest(`/api/desktop/contacts?${qs.toString()}`)
}

export async function fetchContactProfile(email: string): Promise<{ ok: boolean, profile: DesktopContactProfile }> {
  return agentRequest(`/api/desktop/contacts/profile?email=${encodeURIComponent(email)}`)
}

export async function saveContactNote(email: string, note: string): Promise<{ ok: boolean, profile: DesktopContactProfile }> {
  return agentRequest('/api/desktop/contacts/note', { method: 'POST', body: JSON.stringify({ email, note }) })
}

export async function fetchSubscriptions(accountId = 'all'): Promise<{ ok: boolean, subscriptions: DesktopSubscription[] }> {
  return agentRequest(`/api/desktop/subscriptions?account=${encodeURIComponent(accountId)}`)
}

export async function fetchFilesHub(accountId = 'all', q = ''): Promise<{ ok: boolean, files: DesktopHubFile[] }> {
  const qs = new URLSearchParams({ account: accountId })
  if (q.trim())
    qs.set('q', q.trim())
  return agentRequest(`/api/desktop/files?${qs.toString()}`)
}

export async function fetchCalendarAgenda(): Promise<{ ok: boolean, events: DesktopCalendarInvite[], freeSlots: DesktopFreeSlot[] }> {
  return agentRequest('/api/desktop/calendar/agenda')
}

export async function sendCalendarRsvp(input: {
  accountId: string
  folder: string
  uid: number
  partstat: 'ACCEPTED' | 'TENTATIVE' | 'DECLINED'
}): Promise<{ ok: boolean, status: string, sentTo: string }> {
  return agentRequest('/api/desktop/calendar/rsvp', { method: 'POST', body: JSON.stringify(input) })
}

export async function parseNaturalDateRemote(text: string): Promise<{ ok: boolean, dateMs: number | null, formatted: string | null }> {
  return agentRequest('/api/desktop/parse-date', { method: 'POST', body: JSON.stringify({ text }) })
}

export interface DesktopSavedSearch {
  id: string
  name: string
  query: string
  createdAt: string
}

export interface DesktopPhishingAssessment {
  suspicious: boolean
  reasons: string[]
}

export interface DesktopCatchUpDigest {
  headline: string
  urgent: Array<{ subject: string, fromName: string, note: string, accountId: string, folder: string, uid: number }>
  fyi: string[]
  unreadCount: number
}

export interface DesktopSenderBundle {
  senderEmail: string
  senderName: string
  count: number
  unreadCount: number
  latestDateMs: number
  items: DesktopMailMessage[]
}

export function dateGroupLabel(dateMs: number, isPinned: boolean): string {
  if (isPinned)
    return 'Pinned'
  const now = new Date()
  const target = new Date(dateMs)
  if (now.toDateString() === target.toDateString())
    return 'Today'
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (yesterday.toDateString() === target.toDateString())
    return 'Yesterday'
  if (now.getTime() - dateMs < 7 * 86_400_000)
    return 'This Week'
  return 'Earlier'
}

export function bundleMessagesBySender(items: DesktopMailMessage[]): DesktopSenderBundle[] {
  const map = new Map<string, DesktopSenderBundle>()
  for (const m of items) {
    const key = (m.fromEmail || m.fromName).trim().toLowerCase()
    const existing = map.get(key)
    if (!existing) {
      map.set(key, {
        senderEmail: m.fromEmail,
        senderName: m.fromName || m.fromEmail,
        count: 1,
        unreadCount: m.isRead ? 0 : 1,
        latestDateMs: m.dateMs,
        items: [m],
      })
    }
    else {
      existing.count++
      if (!m.isRead)
        existing.unreadCount++
      existing.items.push(m)
    }
  }
  return [...map.values()]
}

export function subscribeDesktopEvents(onEvent: (event: string, data: Record<string, any>) => void): () => void {
  const controller = new AbortController()
  let stopped = false

  const connect = async (): Promise<void> => {
    while (!stopped) {
      try {
        const res = await fetch(`${desktopAgentBaseUrl()}/api/desktop/events`, {
          headers: { Accept: 'text/event-stream' },
          signal: controller.signal,
        })
        if (!res.ok || !res.body)
          throw new Error(`SSE HTTP ${res.status}`)
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let currentEvent = 'message'
        while (!stopped) {
          const { value, done } = await reader.read()
          if (done)
            break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split(/\r?\n/)
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim()
            }
            else if (line.startsWith('data:')) {
              const raw = line.slice(5).trim()
              try {
                const parsed = JSON.parse(raw)
                onEvent(currentEvent, parsed && typeof parsed === 'object' ? parsed : { value: parsed })
              }
              catch {}
            }
            else if (line === '') {
              currentEvent = 'message'
            }
          }
        }
      }
      catch {}
      if (!stopped)
        await new Promise(resolve => setTimeout(resolve, 4000))
    }
  }
  void connect()
  return () => {
    stopped = true
    controller.abort()
  }
}

export async function fetchSavedSearches(): Promise<{ ok: boolean, searches: DesktopSavedSearch[] }> {
  return agentRequest('/api/desktop/saved-searches')
}

export async function saveSmartSearch(name: string, query: string): Promise<{ ok: boolean, item: DesktopSavedSearch, searches: DesktopSavedSearch[] }> {
  return agentRequest('/api/desktop/saved-searches', { method: 'POST', body: JSON.stringify({ name, query }) })
}

export async function deleteSavedSearch(id: string): Promise<{ ok: boolean, searches: DesktopSavedSearch[] }> {
  return agentRequest(`/api/desktop/saved-searches/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function sweepSenderMessages(senderEmail: string, targetRole: 'archive' | 'trash' = 'archive', alsoBlock = false): Promise<{
  ok: boolean
  swept: number
  accounts: DesktopMailAccount[]
  splitCounts: Record<string, number>
}> {
  return agentRequest('/api/desktop/messages/sweep-sender', { method: 'POST', body: JSON.stringify({ senderEmail, targetRole, alsoBlock }) })
}

export async function retryScheduledEmail(id: string): Promise<{ ok: boolean, items: DesktopScheduledEmail[] }> {
  return agentRequest(`/api/desktop/scheduled/${encodeURIComponent(id)}/retry`, { method: 'POST' })
}

export async function moveScheduledToDraft(id: string): Promise<{ ok: boolean, draft: DesktopMailDraft, draftCount: number, scheduledCount: number }> {
  return agentRequest(`/api/desktop/scheduled/${encodeURIComponent(id)}/to-draft`, { method: 'POST' })
}

export async function printMessageThread(accountId: string, uid: number, folder: string): Promise<{ ok: boolean, path: string }> {
  return agentRequest(`/api/desktop/messages/${encodeURIComponent(accountId)}/${uid}/print`, { method: 'POST', body: JSON.stringify({ folder }) })
}

export async function translateEmailAi(text: string, targetLanguage = 'English'): Promise<{ ok: boolean, translated: string, targetLanguage: string }> {
  return agentRequest('/api/desktop/ai/translate', { method: 'POST', body: JSON.stringify({ text, targetLanguage }) })
}

export async function fetchCatchUpDigest(accountId = 'all'): Promise<{ ok: boolean, digest: DesktopCatchUpDigest }> {
  return agentRequest(`/api/desktop/ai/catch-up?account=${encodeURIComponent(accountId)}`)
}

export async function speakText(text: string): Promise<{ ok: boolean, speaking: boolean }> {
  return agentRequest('/api/desktop/audio/speak', { method: 'POST', body: JSON.stringify({ text }) })
}

export async function stopSpeaking(): Promise<{ ok: boolean, speaking: boolean }> {
  return agentRequest('/api/desktop/audio/stop', { method: 'POST' })
}

export async function fetchMcpStatus(): Promise<{ ok: boolean, enabled: boolean, endpoint: string }> {
  return agentRequest('/api/desktop/mcp/status')
}

export async function toggleMcpServer(enabled: boolean): Promise<{ ok: boolean, enabled: boolean, endpoint: string }> {
  return agentRequest('/api/desktop/mcp/toggle', { method: 'POST', body: JSON.stringify({ enabled }) })
}

export async function exportBackupToFile(): Promise<{ ok: boolean, filename: string, path: string }> {
  return agentRequest('/api/desktop/backup/export-file', { method: 'POST' })
}

export async function importBackupFromFile(): Promise<{
  ok: boolean
  cancelled?: boolean
  filename?: string
  importedSplits?: number
  importedSnippets?: number
  importedRules?: number
  importedSenders?: number
  importedLabels?: number
}> {
  return agentRequest('/api/desktop/backup/import-file', { method: 'POST' })
}

export async function fetchLabels(): Promise<{ ok: boolean, labels: DesktopLabel[] }> {
  return agentRequest('/api/desktop/labels')
}

export async function saveLabel(input: { id?: string, name: string, color?: string }): Promise<{ ok: boolean, label: DesktopLabel, labels: DesktopLabel[] }> {
  return agentRequest('/api/desktop/labels', { method: 'POST', body: JSON.stringify(input) })
}

export async function deleteLabel(id: string): Promise<{ ok: boolean, labels: DesktopLabel[] }> {
  return agentRequest(`/api/desktop/labels/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function toggleMessageLabel(accountId: string, folder: string, uid: number, labelId: string): Promise<{
  ok: boolean
  assigned: boolean
  labels: Array<{ id: string, name: string, color: string }>
  allLabels: DesktopLabel[]
}> {
  return agentRequest('/api/desktop/messages/labels', { method: 'POST', body: JSON.stringify({ accountId, folder, uid, labelId }) })
}

export async function fetchInboxAnalytics(): Promise<{ ok: boolean, analytics: DesktopInboxAnalytics }> {
  return agentRequest('/api/desktop/analytics')
}

export async function fetchPaperTrailSummary(accountId = 'all'): Promise<{
  ok: boolean
  items: DesktopPaperTrailItem[]
  totalsByCurrency: Record<string, number>
}> {
  return agentRequest(`/api/desktop/paper-trail/summary?account=${encodeURIComponent(accountId)}`)
}

export async function exportPaperTrailCsv(accountId = 'all'): Promise<{ ok: boolean, count: number, filename: string, path: string }> {
  return agentRequest('/api/desktop/paper-trail/export-csv', { method: 'POST', body: JSON.stringify({ accountId }) })
}

export async function fetchWorkspacePreferences(): Promise<{ ok: boolean, defaultMeetingUrl: string }> {
  return agentRequest('/api/desktop/preferences')
}

export async function saveWorkspacePreferences(patch: { defaultMeetingUrl?: string }): Promise<{ ok: boolean, defaultMeetingUrl: string }> {
  return agentRequest('/api/desktop/preferences', { method: 'POST', body: JSON.stringify(patch) })
}

export async function resolveDeepLink(url: string): Promise<{
  ok: boolean
  kind: 'compose' | 'message'
  to?: string
  cc?: string
  bcc?: string
  subject?: string
  body?: string
  message?: DesktopMailMessage
}> {
  return agentRequest('/api/desktop/deep-link', { method: 'POST', body: JSON.stringify({ url }) })
}

const CLIENT_TRACKING_KEYS = new Set([
  'fbclid', 'gclid', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'mc_cid', 'mc_eid', 'mkt_tok', 'yclid', 'igshid', 'ref_src', 'ref_url', 'vero_id', 'hsenc', 'hsmi', '_hsenc', '_hsmi', 'trk', 'trkemail', 'si',
])

export function cleanExternalUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
      return rawUrl
    for (const key of [...u.searchParams.keys()]) {
      const low = key.toLowerCase()
      if (low.startsWith('utm_') || CLIENT_TRACKING_KEYS.has(low))
        u.searchParams.delete(key)
    }
    return u.toString()
  }
  catch {
    return rawUrl
  }
}

export async function checkComposeGuardrails(subject: string, text: string, attachmentCount: number, opts?: {
  accountId?: string
  to?: string
  cc?: string
  bcc?: string
  attachmentBytes?: number
}): Promise<{
  ok: boolean
  secrets: string[]
  forgottenAttachment: boolean
  externalDomains: string[]
  largeReplyAll: boolean
  totalRecipients: number
  attachmentTooLarge?: boolean
  attachmentWarning?: string | null
  sendTimeHint?: { suggest: boolean, label: string, sendAtMs: number } | null
}> {
  return agentRequest('/api/desktop/compose/guardrails', {
    method: 'POST',
    body: JSON.stringify({ subject, text, attachmentCount, ...opts }),
  })
}

export async function fetchSnippets(): Promise<{ ok: boolean, snippets: DesktopSnippet[] }> {
  return agentRequest('/api/desktop/snippets')
}

export async function saveSnippet(input: {
  id?: string
  name: string
  shortcut: string
  subject?: string
  body: string
  toDefault?: string
  ccDefault?: string
}): Promise<{ ok: boolean, snippet: DesktopSnippet, snippets: DesktopSnippet[] }> {
  return agentRequest('/api/desktop/snippets', { method: 'POST', body: JSON.stringify(input) })
}

export async function deleteSnippet(id: string): Promise<{ ok: boolean, snippets: DesktopSnippet[] }> {
  return agentRequest(`/api/desktop/snippets/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function fetchMailRules(): Promise<{ ok: boolean, rules: DesktopMailRule[] }> {
  return agentRequest('/api/desktop/rules')
}

export async function saveMailRule(input: Partial<DesktopMailRule> & { name: string }): Promise<{ ok: boolean, rule: DesktopMailRule, rules: DesktopMailRule[] }> {
  return agentRequest('/api/desktop/rules', { method: 'POST', body: JSON.stringify(input) })
}

export async function deleteMailRule(id: string): Promise<{ ok: boolean, rules: DesktopMailRule[] }> {
  return agentRequest(`/api/desktop/rules/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function fetchFollowUps(): Promise<{ ok: boolean, items: DesktopFollowUp[] }> {
  return agentRequest('/api/desktop/follow-ups')
}

export async function dismissFollowUp(id: string): Promise<{ ok: boolean, items: DesktopFollowUp[] }> {
  return agentRequest(`/api/desktop/follow-ups/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

// AI endpoints
export async function fetchAiConfig(): Promise<{ ok: boolean, config: DesktopAiConfig }> {
  return agentRequest('/api/desktop/ai/config')
}

export async function saveAiConfig(patch: Partial<DesktopAiConfig> & { apiKey?: string }): Promise<{ ok: boolean, config: DesktopAiConfig }> {
  return agentRequest('/api/desktop/ai/config', { method: 'POST', body: JSON.stringify(patch) })
}

export async function probeLocalAi(): Promise<{
  ok: boolean
  probe: { ollamaRunning: boolean, ollamaHost: string, ollamaModels: string[], lmStudioRunning: boolean, lmStudioModels: string[] }
}> {
  return agentRequest('/api/desktop/ai/probe')
}

export async function summarizeThreadAi(accountId: string, folder: string, uid: number, force = false): Promise<{
  ok: boolean
  summary: DesktopThreadSummary
  cached: boolean
}> {
  return agentRequest('/api/desktop/ai/summarize', { method: 'POST', body: JSON.stringify({ accountId, folder, uid, force }) })
}

export async function fetchInstantRepliesAi(accountId: string, folder: string, uid: number, force = false): Promise<{
  ok: boolean
  replies: string[]
  cached: boolean
}> {
  return agentRequest('/api/desktop/ai/instant-replies', { method: 'POST', body: JSON.stringify({ accountId, folder, uid, force }) })
}

export async function generateAutoDraftAi(accountId: string, folder: string, uid: number, instruction = ''): Promise<{
  ok: boolean
  draft: string
}> {
  return agentRequest('/api/desktop/ai/auto-draft', { method: 'POST', body: JSON.stringify({ accountId, folder, uid, instruction }) })
}

export async function rewriteEmailAi(text: string, mode: 'shorter' | 'warmer' | 'direct' | 'grammar' | 'expand' | 'custom', instruction = ''): Promise<{
  ok: boolean
  text: string
}> {
  return agentRequest('/api/desktop/ai/rewrite', { method: 'POST', body: JSON.stringify({ text, mode, instruction }) })
}

export async function completeGhostTextAi(before: string, context = ''): Promise<{ ok: boolean, completion: string }> {
  return agentRequest('/api/desktop/ai/complete', { method: 'POST', body: JSON.stringify({ before, context }) })
}

export async function askAi(question: string, accountId = 'all'): Promise<{
  ok: boolean
  answer: string
  citations: Array<{ accountId: string, folder: string, uid: number, subject: string, fromName: string }>
}> {
  return agentRequest('/api/desktop/ai/ask', { method: 'POST', body: JSON.stringify({ question, accountId }) })
}

export async function fetchMailHomeBriefing(): Promise<{ ok: boolean } & DesktopBriefing> {
  return agentRequest('/api/desktop/ai/briefing')
}

export async function fetchDiagnostics(): Promise<{
  ok: boolean
  store: {
    totalMessages: number
    ftsEnabled: boolean
    pendingOps: number
    scheduledQueued: number
    scheduledFailed: number
    followUpsPending: number
    snippetsCount: number
    splitsCount: number
    rulesCount: number
  }
  idle: Array<{ accountId: string, connected: boolean, lastEventAt: string | null, lastError: string | null }>
  sseSubscribers: number
}> {
  return agentRequest('/api/desktop/diagnostics')
}

export async function pickAttachmentFiles(): Promise<{ ok: boolean, files: DesktopPickedFile[] }> {
  return agentRequest('/api/desktop/pick-files', { method: 'POST' })
}

export async function attachClipboardImage(): Promise<{ ok: boolean, file: DesktopPickedFile | null }> {
  return agentRequest('/api/desktop/clipboard-image', { method: 'POST' })
}

export async function syncDesktopAccounts(accountId = 'all', limit = 50): Promise<{
  ok: boolean
  results: Array<{ accountId: string, ok: boolean, synced: number, newUnread?: number, error?: string }>
  accounts: DesktopMailAccount[]
  draftCount: number
  snoozedCount: number
  scheduledCount: number
  setAsideCount: number
  splitCounts: Record<string, number>
}> {
  return agentRequest('/api/desktop/accounts/sync', { method: 'POST', body: JSON.stringify({ accountId, limit }) })
}

export async function testDesktopAccount(accountId: string): Promise<{
  ok: boolean
  accountId: string
  imap: { ok: boolean, folders?: number, error?: string }
  smtp: { ok: boolean, error?: string }
}> {
  return agentRequest('/api/desktop/accounts/test', { method: 'POST', body: JSON.stringify({ accountId }) })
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
  return agentRequest('/api/desktop/accounts', { method: 'POST', body: JSON.stringify(input) })
}

export async function removeDesktopAccount(id: string): Promise<{ ok: boolean }> {
  return agentRequest(`/api/desktop/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function startOAuthSignIn(input: {
  provider: 'gmail' | 'outlook'
  clientId: string
  clientSecret?: string
  emailHint?: string
  label?: string
}): Promise<{ ok: boolean, authorizeUrl: string, state: string, redirectUri: string }> {
  return agentRequest('/api/desktop/oauth/start', { method: 'POST', body: JSON.stringify(input) })
}

export async function triggerProactiveAutoDrafts(limit = 3): Promise<{ ok: boolean, drafted: number, threadKeys: string[] }> {
  return agentRequest('/api/desktop/ai/proactive-drafts/run', { method: 'POST', body: JSON.stringify({ limit }) })
}

export async function fetchDesktopDrafts(): Promise<{ ok: boolean, drafts: DesktopMailDraft[] }> {
  return agentRequest('/api/desktop/drafts')
}

export async function saveDesktopDraft(input: {
  id?: string
  accountId: string
  fromAlias?: string
  to: string
  cc?: string
  bcc?: string
  subject: string
  body: string
  inReplyTo?: string
  references?: string
  attachmentPaths?: string[]
}): Promise<{ ok: boolean, draft: DesktopMailDraft, draftCount: number }> {
  return agentRequest('/api/desktop/drafts', { method: 'POST', body: JSON.stringify(input) })
}

export async function deleteDesktopDraft(id: string): Promise<{ ok: boolean, draftCount: number }> {
  return agentRequest(`/api/desktop/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function fetchScheduledEmails(): Promise<{ ok: boolean, items: DesktopScheduledEmail[] }> {
  return agentRequest('/api/desktop/scheduled')
}

export async function queueScheduledEmail(input: {
  accountId: string
  fromAlias?: string
  to: string
  cc?: string
  bcc?: string
  subject: string
  text: string
  inReplyTo?: string
  references?: string
  attachmentPaths?: string[]
  draftId?: string
  sendAtMs: number
}): Promise<{ ok: boolean, item: DesktopScheduledEmail, scheduledCount: number, draftCount: number }> {
  return agentRequest('/api/desktop/scheduled', { method: 'POST', body: JSON.stringify(input) })
}

export async function cancelScheduledEmail(id: string): Promise<{ ok: boolean, scheduledCount: number }> {
  return agentRequest(`/api/desktop/scheduled/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function fetchDesktopMessages(params: {
  account?: string
  workspace?: AccountWorkspace
  folder?: MailboxFolder
  folderName?: string
  split?: string
  label?: string
  q?: string
  unread?: boolean
  starred?: boolean
  flat?: boolean
  limit?: number
} = {}): Promise<{ ok: boolean, items: DesktopMailMessage[], splitCounts?: Record<string, number> }> {
  const qs = new URLSearchParams()
  if (params.account)
    qs.set('account', params.account)
  if (params.workspace && params.workspace !== 'all')
    qs.set('workspace', params.workspace)
  if (params.folder)
    qs.set('folder', params.folder)
  if (params.folderName)
    qs.set('folderName', params.folderName)
  if (params.split)
    qs.set('split', params.split)
  if (params.label)
    qs.set('label', params.label)
  if (params.q && params.q.trim())
    qs.set('q', params.q.trim())
  if (params.unread)
    qs.set('unread', '1')
  if (params.starred)
    qs.set('starred', '1')
  if (params.flat)
    qs.set('flat', '1')
  if (params.limit)
    qs.set('limit', String(params.limit))
  return agentRequest(`/api/desktop/messages?${qs.toString()}`)
}

export async function prefetchDesktopMessages(targets: Array<{ accountId: string, folder: string, uid: number, role?: string }>): Promise<{ ok: boolean, queued: number }> {
  return agentRequest('/api/desktop/messages/prefetch', { method: 'POST', body: JSON.stringify({ targets }) })
}

export async function loadMoreMessages(accountId = 'all', folder: MailboxFolder = 'inbox'): Promise<{ ok: boolean, loaded: number }> {
  return agentRequest('/api/desktop/messages/load-more', { method: 'POST', body: JSON.stringify({ accountId, folder }) })
}

export async function fetchDesktopMessageDetail(
  accountId: string,
  uid: number,
  folder: string,
): Promise<{
  ok: boolean
  message: DesktopMailMessage
  thread: DesktopMailMessage[]
  ai: DesktopThreadAiCache | null
  calendarConflicts: DesktopCalendarInvite[]
  phishing?: DesktopPhishingAssessment
  readingTimeMin?: number
  actionItems?: string[]
  receipt?: DesktopReceiptSummary | null
}> {
  const qs = new URLSearchParams({ folder })
  return agentRequest(`/api/desktop/messages/${encodeURIComponent(accountId)}/${uid}?${qs.toString()}`)
}

export async function pinDesktopMessage(accountId: string, folder: string, uid: number, pinned: boolean): Promise<{ ok: boolean, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/messages/pin', { method: 'POST', body: JSON.stringify({ accountId, folder, uid, pinned }) })
}

export async function setAsideDesktopMessage(accountId: string, folder: string, uid: number, aside: boolean): Promise<{ ok: boolean, setAsideCount: number }> {
  return agentRequest('/api/desktop/messages/set-aside', { method: 'POST', body: JSON.stringify({ accountId, folder, uid, aside }) })
}

export async function saveThreadMeta(input: {
  accountId: string
  threadKey: string
  customTitle?: string | null
  note?: string | null
  isMuted?: boolean
}): Promise<{ ok: boolean }> {
  return agentRequest('/api/desktop/messages/thread-meta', { method: 'POST', body: JSON.stringify(input) })
}

export async function oneClickUnsubscribe(url: string): Promise<{ ok: boolean, status?: number }> {
  return agentRequest('/api/desktop/messages/unsubscribe-one-click', { method: 'POST', body: JSON.stringify({ url }) })
}

export async function openMessageHtmlInBrowser(accountId: string, uid: number, folder: string): Promise<{ ok: boolean, path: string }> {
  return agentRequest(`/api/desktop/messages/${encodeURIComponent(accountId)}/${uid}/open-html`, { method: 'POST', body: JSON.stringify({ folder }) })
}

export async function quickLookAttachment(accountId: string, uid: number, folder: string, index: number): Promise<{
  ok: boolean
  filename: string
  safety?: { safe: boolean, warning?: string, detectedType: string }
}> {
  return agentRequest(`/api/desktop/messages/${encodeURIComponent(accountId)}/${uid}/attachments/${index}/quicklook`, {
    method: 'POST',
    body: JSON.stringify({ folder }),
  })
}

export async function downloadAttachment(
  accountId: string,
  uid: number,
  folder: string,
  index: number,
  reveal = true,
): Promise<{ ok: boolean, filename: string, path: string, size: number, safety?: { safe: boolean, warning?: string } }> {
  return agentRequest(`/api/desktop/messages/${encodeURIComponent(accountId)}/${uid}/attachments/${index}/save`, {
    method: 'POST',
    body: JSON.stringify({ folder, reveal }),
  })
}

export async function exportMessageEml(accountId: string, uid: number, folder: string): Promise<{ ok: boolean, filename: string, path: string }> {
  return agentRequest(`/api/desktop/messages/${encodeURIComponent(accountId)}/${uid}/export`, { method: 'POST', body: JSON.stringify({ folder, reveal: true }) })
}

export async function snoozeDesktopMessage(
  accountId: string,
  folder: string,
  uid: number,
  untilMs: number | null,
): Promise<{ ok: boolean, snoozedCount: number, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/messages/snooze', { method: 'POST', body: JSON.stringify({ accountId, folder, uid, untilMs }) })
}

export async function batchUpdateMessages(
  action: BatchAction,
  items: Array<{ accountId: string, folder: string, uid: number }>,
): Promise<{ ok: boolean, count: number, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/messages/batch', { method: 'POST', body: JSON.stringify({ action, items }) })
}

export async function updateMessageFlags(
  accountId: string,
  folder: string,
  uid: number,
  patch: { isRead?: boolean, isStarred?: boolean },
): Promise<{ ok: boolean, queued?: boolean, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/messages/flags', { method: 'POST', body: JSON.stringify({ accountId, folder, uid, ...patch }) })
}

export async function moveDesktopMessage(
  accountId: string,
  folder: string,
  uid: number,
  targetRole: 'archive' | 'trash' | 'inbox' | 'junk',
  targetFolder?: string,
): Promise<{ ok: boolean, queued?: boolean, targetFolder: string, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/messages/move', { method: 'POST', body: JSON.stringify({ accountId, folder, uid, targetRole, targetFolder }) })
}

export async function markAllRead(accountId = 'all', folder: MailboxFolder = 'inbox'): Promise<{ ok: boolean, updated: number, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/messages/mark-all-read', { method: 'POST', body: JSON.stringify({ accountId, folder }) })
}

export async function emptyTrash(accountId = 'all'): Promise<{ ok: boolean, removed: number, accounts: DesktopMailAccount[] }> {
  return agentRequest('/api/desktop/messages/empty-trash', { method: 'POST', body: JSON.stringify({ accountId }) })
}

export async function sendDesktopEmail(payload: {
  accountId: string
  fromAlias?: string
  to: string
  cc?: string
  bcc?: string
  subject: string
  text: string
  inReplyTo?: string
  references?: string
  attachmentPaths?: string[]
  draftId?: string
  followUpAtMs?: number
}): Promise<{ ok: boolean, messageId?: string, from: string, queuedOffline?: boolean, warning?: string, draftCount?: number }> {
  return agentRequest('/api/desktop/send', { method: 'POST', body: JSON.stringify(payload) })
}

export async function fetchMailHealth(origin: string): Promise<MailHealthSnapshot> {
  const base = normalizeOrigin(origin)
  const checkedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  try {
    const res = await fetch(`${base}/api/status`, { headers: { Accept: 'application/json' }, cache: 'no-store' })
    if (!res.ok) {
      return { ok: false, checkedAt, origin: base, statusText: `HTTP ${res.status}`, signupEnabled: false, billingEnabled: false, domainsEnabled: false, error: `Status endpoint returned ${res.status}.` }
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
