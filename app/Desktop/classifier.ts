export type MessageCategory = 'people' | 'notification' | 'newsletter' | 'receipt' | 'calendar'
export type GatekeeperDecision = 'approved' | 'pending' | 'blocked'

export interface ClassificationSignals {
  fromEmail: string
  fromName: string
  subject: string
  snippet: string
  rawHeaders?: string | null
  hasUnsubscribe?: boolean
  hasCalendar?: boolean
}

export interface SenderRule {
  senderKey: string // email address or "@domain.com"
  gatekeeper: GatekeeperDecision
  categoryOverride?: MessageCategory | null
  isVip: boolean
  autoArchive: boolean
  customSplitId?: string | null
  updatedAt: string
}

export interface SplitInboxDef {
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

export interface MailRuleDef {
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

export const BUILTIN_SPLITS: readonly SplitInboxDef[] = [
  { id: 'important', name: 'Important', icon: 'tray.fill', kind: 'builtin', categories: ['people', 'calendar'], position: 0 },
  { id: 'notifications', name: 'Notifications', icon: 'bell.fill', kind: 'builtin', categories: ['notification'], position: 1 },
  { id: 'newsletters', name: 'Newsletters', icon: 'newspaper.fill', kind: 'builtin', categories: ['newsletter'], position: 2 },
  { id: 'paper-trail', name: 'Paper Trail', icon: 'doc.text.fill', kind: 'builtin', categories: ['receipt'], position: 3 },
  { id: 'all', name: 'All Mail', icon: 'tray.2.fill', kind: 'builtin', position: 4 },
]

const NOREPLY_LOCAL_RE = /^(?:no[-_.]?reply|donotreply|notifications?|alerts?|updates?|automated|mailer-daemon|postmaster|bounce|bot|ci|builds?|security|support-noreply|info-noreply|hello-noreply)$/i
const RECEIPT_SUBJECT_RE = /\b(?:receipt|invoice|order\s*(?:#|confirmed|confirmation|shipped|delivered)|payment\s*(?:received|confirmation|succeeded)|your\s+statement|shipping\s+confirmation|tracking\s+number|billing\s+statement|subscription\s+renewed|tax\s+invoice|e-?ticket|boarding\s+pass|itinerary)\b/i
const RECEIPT_SENDER_RE = /^(?:billing|receipts?|invoices?|orders?|shipping|payments?|finance|accounts-receivable|store|shop)@/i
const NEWSLETTER_DOMAIN_RE = /(?:substack\.com|beehiiv\.com|convertkit\.com|mailchimp\.com|buttondown\.email|revue\.email|ghost\.io|medium\.com|morningbrew\.com|tldrnewsletter\.com|stratechery\.com|list-manage\.com|sendgrid\.net)$/i
const NOTIFICATION_DOMAIN_RE = /(?:github\.com|gitlab\.com|linear\.app|vercel\.com|netlify\.com|stripe\.com|sentry\.io|slack\.com|notion\.so|figma\.com|atlassian\.net|jira\.com|aws\.amazon\.com|cloudflare\.com|apple\.com|google\.com|chase\.com|mercury\.com|brex\.com|paypal\.com|venmo\.com|fedex\.com|ups\.com|usps\.com|dhl\.com)$/i
const CALENDAR_SUBJECT_RE = /^(?:invitation|updated invitation|canceled event|cancelled event|accepted|declined|tentative):/i

export function extractDomain(email: string): string {
  const clean = email.trim().toLowerCase()
  const at = clean.lastIndexOf('@')
  return at >= 0 ? clean.slice(at + 1) : ''
}

export function classifyMessageCategory(
  signals: ClassificationSignals,
  senderRule?: SenderRule | null,
): MessageCategory {
  if (senderRule?.categoryOverride)
    return senderRule.categoryOverride

  const email = (signals.fromEmail || '').trim().toLowerCase()
  const local = email.split('@')[0] || ''
  const domain = extractDomain(email)
  const subject = signals.subject || ''
  const headers = (signals.rawHeaders || '').toLowerCase()

  if (signals.hasCalendar || CALENDAR_SUBJECT_RE.test(subject))
    return 'calendar'

  if (RECEIPT_SUBJECT_RE.test(subject) || RECEIPT_SENDER_RE.test(email))
    return 'receipt'

  const hasBulkHeader = /\bprecedence:\s*(?:bulk|list|junk)\b/i.test(headers)
    || /\blist-id:/i.test(headers)
    || /\bx-campaign/i.test(headers)
    || /\bx-mailchimp/i.test(headers)

  if (NEWSLETTER_DOMAIN_RE.test(domain) || ((signals.hasUnsubscribe || hasBulkHeader) && !NOTIFICATION_DOMAIN_RE.test(domain) && !NOREPLY_LOCAL_RE.test(local)))
    return 'newsletter'

  if (
    NOREPLY_LOCAL_RE.test(local)
    || NOTIFICATION_DOMAIN_RE.test(domain)
    || /\bauto-submitted:\s*auto-/i.test(headers)
    || /\bx-github-reason:/i.test(headers)
  ) {
    return 'notification'
  }

  if (signals.hasUnsubscribe || hasBulkHeader)
    return 'newsletter'

  return 'people'
}

export function evaluateGatekeeper(input: {
  fromEmail: string
  category: MessageCategory
  senderRule?: SenderRule | null
  domainRule?: SenderRule | null
  knownContactEmails: Set<string>
  ownAccountEmails: Set<string>
  gatekeeperEnabled: boolean
}): GatekeeperDecision {
  const email = input.fromEmail.trim().toLowerCase()
  if (!email)
    return 'approved'
  if (input.senderRule)
    return input.senderRule.gatekeeper
  if (input.domainRule)
    return input.domainRule.gatekeeper
  if (!input.gatekeeperEnabled)
    return 'approved'
  if (input.ownAccountEmails.has(email) || input.knownContactEmails.has(email))
    return 'approved'
  // Only screen direct unknown senders heading for Important/People; keep receipts/calendar frictionless.
  if (input.category === 'receipt' || input.category === 'calendar')
    return 'approved'
  return 'pending'
}

export function matchMailRules(
  msg: { fromEmail: string, subject: string },
  rules: readonly MailRuleDef[],
): MailRuleDef | null {
  const email = msg.fromEmail.trim().toLowerCase()
  const domain = extractDomain(email)
  const subject = (msg.subject || '').toLowerCase()

  for (const rule of rules) {
    if (!rule.enabled)
      continue
    if (rule.matchFrom && !email.includes(rule.matchFrom.trim().toLowerCase()))
      continue
    if (rule.matchDomain && domain !== rule.matchDomain.trim().toLowerCase() && !domain.endsWith(`.${rule.matchDomain.trim().toLowerCase()}`))
      continue
    if (rule.matchSubject && !subject.includes(rule.matchSubject.trim().toLowerCase()))
      continue
    if (!rule.matchFrom && !rule.matchDomain && !rule.matchSubject)
      continue
    return rule
  }
  return null
}

export function messageMatchesSplit(
  msg: {
    category: MessageCategory
    fromEmail: string
    subject: string
    isVip?: boolean
    customSplitId?: string | null
  },
  split: SplitInboxDef,
): boolean {
  if (split.id === 'all')
    return true
  if (msg.customSplitId && msg.customSplitId === split.id)
    return true
  if (split.onlyVip && !msg.isVip)
    return false
  if (split.categories && split.categories.length > 0 && !split.categories.includes(msg.category))
    return false
  const email = msg.fromEmail.trim().toLowerCase()
  const domain = extractDomain(email)
  const subject = (msg.subject || '').toLowerCase()
  if (split.senders && split.senders.length > 0 && !split.senders.some(s => email.includes(s.toLowerCase())))
    return false
  if (split.domains && split.domains.length > 0 && !split.domains.some(d => domain === d.toLowerCase() || domain.endsWith(`.${d.toLowerCase()}`)))
    return false
  if (split.keywords && split.keywords.length > 0 && !split.keywords.some(k => subject.includes(k.toLowerCase())))
    return false
  return true
}
