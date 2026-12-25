import { containsPdfActiveContent, containsPolyglotScript, containsRawSecret, detectBinaryMagic } from '@stacksjs/security'
import { htmlToReadableText } from './mime'

export type NativeContentBlock =
  | { type: 'heading', level: 1 | 2 | 3, text: string }
  | { type: 'paragraph', text: string }
  | { type: 'list', items: string[] }
  | { type: 'quote', text: string }
  | { type: 'cta', label: string, url: string }
  | { type: 'code', text: string }
  | { type: 'table', rows: Array<{ key: string, value: string }> }
  | { type: 'image', url: string, alt: string }

export interface PackageTrackingMatch {
  carrier: 'UPS' | 'FedEx' | 'USPS' | 'DHL'
  code: string
  url: string
}

export interface ParsedRichBody {
  blocks: NativeContentBlock[]
  quotedText: string
  trackersBlocked: string[]
  otpCode: string | null
  tracking: PackageTrackingMatch | null
}

const KNOWN_TRACKER_PATTERNS: ReadonlyArray<{ name: string, re: RegExp }> = [
  { name: 'Superhuman Read Receipt', re: /r\.superhuman\.com|superhuman\.com\/.*\/pixel/i },
  { name: 'HubSpot Open Tracker', re: /t\.sidekickopen|track\.hubspot|hubspotlinks\.com\/.*\/o\//i },
  { name: 'Mailtrack Pixel', re: /mailtrack\.io\/trace/i },
  { name: 'Mixmax Tracker', re: /email\.mixmax\.com\/api\/track/i },
  { name: 'Mailchimp Open Pixel', re: /list-manage\.com\/track\/open\.php/i },
  { name: 'SendGrid Open Pixel', re: /sendgrid\.net\/wf\/open/i },
  { name: 'Postmark Open Pixel', re: /pstmrk\.it\/open/i },
  { name: 'Salesloft / Outreach', re: /salesloft\.com\/.*\/open|outrch\.com\/.*\/open/i },
  { name: 'Google Analytics Beacon', re: /google-analytics\.com\/collect/i },
  { name: 'Yesware Tracker', re: /t\.yesware\.com/i },
]

const SECRET_EXTRA_RULES: ReadonlyArray<{ label: string, re: RegExp }> = [
  { label: 'OpenAI/Anthropic API Key', re: /\bsk-(?:proj-|ant-[a-z0-9-]+-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: 'GitHub Token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
  { label: 'AWS Access Key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: 'Slack Token', re: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/ },
  { label: 'Google API Key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: 'Private Key Block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
]

export function scanOutgoingTextForSecrets(text: string): string[] {
  const found: string[] = []
  if (containsRawSecret(text))
    found.push('API Secret / Bearer Token')
  for (const rule of SECRET_EXTRA_RULES) {
    if (rule.re.test(text) && !found.includes(rule.label))
      found.push(rule.label)
  }
  return found
}

export function checkForgottenAttachment(text: string, attachmentCount: number): boolean {
  if (attachmentCount > 0)
    return false
  // Ignore quoted lines when checking for forgotten attachments
  const ownLines = text
    .split(/\r?\n/)
    .filter(line => !line.trim().startsWith('>'))
    .join('\n')
  return /\b(?:i(?:'ve| have)?\s+attached|please\s+find\s+attached|see\s+attached|attached\s+(?:is|are|herewith|file|pdf|doc|invoice|report|screenshot)|in\s+the\s+attachment)\b/i.test(ownLines)
}

export function inspectAttachmentSafety(filename: string, bytes: Uint8Array): {
  safe: boolean
  warning?: string
  detectedType: string
} {
  const detectedType = detectBinaryMagic(bytes)
  const ext = filename.toLowerCase().slice(filename.lastIndexOf('.'))
  if (containsPolyglotScript(bytes) && (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp' || ext === '.pdf')) {
    return {
      safe: false,
      detectedType,
      warning: `Embedded HTML/script detected inside ${filename} (possible polyglot spoof).`,
    }
  }
  if (ext === '.pdf' && containsPdfActiveContent(bytes)) {
    return {
      safe: false,
      detectedType,
      warning: `${filename} contains active PDF JavaScript/OpenAction triggers.`,
    }
  }
  if ((ext === '.pdf' && detectedType !== 'pdf' && detectedType !== 'unknown')
    || ((ext === '.png' || ext === '.jpg' || ext === '.jpeg') && detectedType === 'zip')) {
    return {
      safe: false,
      detectedType,
      warning: `File extension (${ext}) does not match actual binary header (${detectedType}).`,
    }
  }
  return { safe: true, detectedType }
}

export function detectTrackingPixels(html: string): { trackers: string[], safeImages: Array<{ url: string, alt: string }> } {
  const trackers: string[] = []
  const safeImages: Array<{ url: string, alt: string }> = []
  if (!html)
    return { trackers, safeImages }

  const seenTrackers = new Set<string>()
  const seenImgs = new Set<string>()
  const imgRe = /<img\b([^>]*)>/gi
  let match: RegExpExecArray | null = imgRe.exec(html)
  while (match !== null) {
    const attrs = match[1] || ''
    const srcMatch = attrs.match(/\bsrc=["'](https?:\/\/[^"']+)["']/i)
    if (srcMatch) {
      const url = srcMatch[1]!
      const altMatch = attrs.match(/\balt=["']([^"']*)["']/i)
      const alt = (altMatch?.[1] || '').trim()
      const widthMatch = attrs.match(/\bwidth=["']?(\d+)/i)
      const heightMatch = attrs.match(/\bheight=["']?(\d+)/i)
      const w = widthMatch ? Number(widthMatch[1]) : null
      const h = heightMatch ? Number(heightMatch[1]) : null
      const hiddenStyle = /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0\b/i.test(attrs)

      let trackerName: string | null = null
      for (const p of KNOWN_TRACKER_PATTERNS) {
        if (p.re.test(url)) {
          trackerName = p.name
          break
        }
      }
      if (!trackerName && ((w !== null && w <= 2 && h !== null && h <= 2) || hiddenStyle || /\/(?:open|pixel|beacon|track)\.(?:gif|png)/i.test(url))) {
        try {
          trackerName = `1x1 pixel (${new URL(url).hostname})`
        }
        catch {
          trackerName = '1x1 tracking pixel'
        }
      }

      if (trackerName) {
        if (!seenTrackers.has(trackerName)) {
          seenTrackers.add(trackerName)
          trackers.push(trackerName)
        }
      }
      else if (!seenImgs.has(url) && safeImages.length < 4) {
        seenImgs.add(url)
        safeImages.push({ url, alt: alt || 'Inline image' })
      }
    }
    match = imgRe.exec(html)
  }

  return { trackers, safeImages }
}

export function extractOtpCode(subject: string, text: string): string | null {
  const combined = `${subject}\n${text.slice(0, 1400)}`
  if (!/\b(?:code|otp|verify|verification|passcode|login|sign[- ]?in|2fa|two[- ]?factor|authenticate|confirm)\b/i.test(combined))
    return null

  const explicit = combined.match(/(?:code|otp|passcode|pin|verification(?:\s+code)?)\s*(?:is|:|#)?\s*[*`"\[]*\s*(\d{6,8}|\d{3}[-\s]\d{3})\b/i)
  if (explicit?.[1])
    return explicit[1].replace(/[-\s]/g, '')

  const standaloneLine = text.slice(0, 900).match(/^\s*(\d{6})\s*$/m)
  if (standaloneLine?.[1])
    return standaloneLine[1]

  return null
}

export function extractPackageTracking(text: string): PackageTrackingMatch | null {
  const sample = text.slice(0, 3000)
  const ups = sample.match(/\b(1Z[0-9A-Z]{16})\b/)
  if (ups?.[1])
    return { carrier: 'UPS', code: ups[1], url: `https://www.ups.com/track?tracknum=${ups[1]}` }

  if (/\b(?:usps|postal\s+service|tracking)\b/i.test(sample)) {
    const usps = sample.match(/\b(9[234]\d{20,24})\b/)
    if (usps?.[1])
      return { carrier: 'USPS', code: usps[1], url: `https://tools.usps.com/go/TrackConfirmAction?tLabels=${usps[1]}` }
  }
  if (/\bfedex\b/i.test(sample)) {
    const fedex = sample.match(/\b(\d{12}|\d{15}|\d{20})\b/)
    if (fedex?.[1])
      return { carrier: 'FedEx', code: fedex[1], url: `https://www.fedex.com/fedextrack/?trknbr=${fedex[1]}` }
  }
  if (/\bdhl\b/i.test(sample)) {
    const dhl = sample.match(/\b(\d{10})\b/)
    if (dhl?.[1])
      return { carrier: 'DHL', code: dhl[1], url: `https://www.dhl.com/en/express/tracking.html?AWB=${dhl[1]}` }
  }
  return null
}

export function splitQuotedReply(text: string): { mainText: string, quotedText: string } {
  if (!text)
    return { mainText: '', quotedText: '' }
  const lines = text.split(/\r?\n/)
  const markers = [
    /^On .+ wrote:\s*$/i,
    /^-{3,}\s*(?:Original Message|Forwarded message)\s*-{3,}$/i,
    /^From:\s+.+$/i,
    /^_{8,}$/,
  ]

  let splitIdx = -1
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (markers.some(re => re.test(trimmed))) {
      // Ensure `From:` only triggers when followed by Sent:/Date:/To:
      if (/^From:/i.test(trimmed)) {
        const nextChunk = lines.slice(i + 1, i + 4).join('\n')
        if (!/(?:Sent|Date|To|Subject):/i.test(nextChunk))
          continue
      }
      splitIdx = i
      break
    }
  }

  // Fallback: trailing contiguous block of `> ` quoted lines
  if (splitIdx < 0) {
    let trailingQuoteStart = -1
    for (let i = lines.length - 1; i >= 1; i--) {
      const t = lines[i]!.trim()
      if (t.startsWith('>') || t === '')
        trailingQuoteStart = i
      else
        break
    }
    if (trailingQuoteStart > 0 && lines.slice(trailingQuoteStart).filter(l => l.trim().startsWith('>')).length >= 2)
      splitIdx = trailingQuoteStart
  }

  if (splitIdx < 0)
    return { mainText: text.trim(), quotedText: '' }

  const mainText = lines.slice(0, splitIdx).join('\n').trim()
  const quotedText = lines.slice(splitIdx).join('\n').trim()
  return mainText.length > 0 ? { mainText, quotedText } : { mainText: text.trim(), quotedText: '' }
}

function extractPrimaryCtas(html: string): Array<{ label: string, url: string }> {
  const ctas: Array<{ label: string, url: string }> = []
  if (!html)
    return ctas
  const seen = new Set<string>()
  const btnRe = /<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  const ctaVerbRe = /^(?:verify|confirm|accept|open|view|review|sign\s+in|log\s+in|reset\s+password|join\s+meeting|track|download|pay|approve|reply|read\s+more|get\s+started|activate)\b/i
  let match: RegExpExecArray | null = btnRe.exec(html)
  while (match !== null && ctas.length < 3) {
    const url = match[1]!
    const label = match[2]!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    if (label && label.length >= 3 && label.length <= 36 && ctaVerbRe.test(label) && !seen.has(url)) {
      seen.add(url)
      ctas.push({ label, url })
    }
    match = btnRe.exec(html)
  }
  return ctas
}

export function buildRichNativeBody(input: {
  subject: string
  text: string
  html?: string
}): ParsedRichBody {
  const html = input.html || ''
  const { trackers, safeImages } = detectTrackingPixels(html)
  const rawText = input.text?.trim() || htmlToReadableText(html)
  const { mainText, quotedText } = splitQuotedReply(rawText)
  const otpCode = extractOtpCode(input.subject, rawText)
  const tracking = extractPackageTracking(rawText)

  const blocks: NativeContentBlock[] = []
  const paragraphs = mainText.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)

  for (const para of paragraphs.slice(0, 40)) {
    const lines = para.split('\n').map(l => l.trim()).filter(Boolean)
    if (lines.length === 0)
      continue

    // Bullet list block
    if (lines.length >= 2 && lines.every(l => /^[-*•]\s+/.test(l) || /^\d+\.\s+/.test(l))) {
      blocks.push({
        type: 'list',
        items: lines.map(l => l.replace(/^(?:[-*•]|\d+\.)\s+/, '').trim()),
      })
      continue
    }

    // Inline quote block
    if (lines.every(l => l.startsWith('>'))) {
      blocks.push({
        type: 'quote',
        text: lines.map(l => l.replace(/^>\s?/, '')).join('\n'),
      })
      continue
    }

    // Key-value table block (receipts/notifications like "Order #: 1234\nTotal: $49.00")
    if (lines.length >= 2 && lines.length <= 8 && lines.every(l => /^[A-Za-z][A-Za-z0-9 #/&-]{1,24}:\s+.+/.test(l))) {
      blocks.push({
        type: 'table',
        rows: lines.map((l) => {
          const idx = l.indexOf(':')
          return { key: l.slice(0, idx).trim(), value: l.slice(idx + 1).trim() }
        }),
      })
      continue
    }

    // Heading heuristic (markdown `#` or short title line)
    const mdHeading = lines.length === 1 ? lines[0]!.match(/^(#{1,3})\s+(.+)$/) : null
    if (mdHeading) {
      blocks.push({
        type: 'heading',
        level: Math.min(mdHeading[1]!.length, 3) as 1 | 2 | 3,
        text: mdHeading[2]!.trim(),
      })
      continue
    }

    // Code block
    if (para.startsWith('```') && para.endsWith('```')) {
      blocks.push({
        type: 'code',
        text: para.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, ''),
      })
      continue
    }

    blocks.push({ type: 'paragraph', text: para })
  }

  for (const cta of extractPrimaryCtas(html))
    blocks.push({ type: 'cta', label: cta.label, url: stripUrlTrackingParams(cta.url).url })

  for (const img of safeImages.slice(0, 2))
    blocks.push({ type: 'image', url: img.url, alt: img.alt })

  return {
    blocks,
    quotedText,
    trackersBlocked: trackers,
    otpCode,
    tracking,
  }
}

export interface PhishingAssessment {
  suspicious: boolean
  reasons: string[]
}

const HIGH_VALUE_BRANDS: ReadonlyArray<{ name: string, re: RegExp, legitDomains: string[] }> = [
  { name: 'PayPal', re: /\bpaypal\b/i, legitDomains: ['paypal.com'] },
  { name: 'Apple', re: /\bapple\s*(?:id|support|billing|icloud)\b/i, legitDomains: ['apple.com', 'icloud.com'] },
  { name: 'Stripe', re: /\bstripe\s*(?:support|billing)\b/i, legitDomains: ['stripe.com'] },
  { name: 'Chase', re: /\bchase\s*(?:bank|security|alert)\b/i, legitDomains: ['chase.com'] },
  { name: 'Microsoft', re: /\bmicrosoft\s*(?:account|security|365)\b/i, legitDomains: ['microsoft.com', 'office.com', 'outlook.com'] },
  { name: 'Google', re: /\bgoogle\s*(?:security|workspace|support)\b/i, legitDomains: ['google.com', 'accounts.google.com'] },
]

export function detectPhishingSignals(input: {
  fromName: string
  fromEmail: string
  rawHeaders?: string | null
  html?: string | null
  authStatus?: { spf: string, dkim: string, dmarc: string } | null
}): PhishingAssessment {
  const reasons: string[] = []
  const fromEmail = (input.fromEmail || '').trim().toLowerCase()
  const fromDomain = fromEmail.includes('@') ? fromEmail.split('@')[1]! : ''
  const auth = input.authStatus

  if (auth && (auth.spf === 'fail' || auth.dkim === 'fail' || auth.dmarc === 'fail')) {
    const failed = [auth.spf === 'fail' ? 'SPF' : '', auth.dkim === 'fail' ? 'DKIM' : '', auth.dmarc === 'fail' ? 'DMARC' : ''].filter(Boolean)
    reasons.push(`Authentication failed (${failed.join(', ')})`)
  }

  // Brand impersonation check (display name claims PayPal/Apple/etc. from an unrelated domain)
  for (const brand of HIGH_VALUE_BRANDS) {
    if (brand.re.test(input.fromName || '') && fromDomain && !brand.legitDomains.some(d => fromDomain === d || fromDomain.endsWith(`.${d}`))) {
      reasons.push(`Display name claims ${brand.name}, but sent from ${fromDomain}`)
      break
    }
  }

  // Display name contains a different email address than the actual sender address
  const embeddedEmail = (input.fromName || '').match(/[a-z0-9._%+-]+@([a-z0-9.-]+\.[a-z]{2,})/i)
  if (embeddedEmail && embeddedEmail[0].toLowerCase() !== fromEmail)
    reasons.push(`Display name spoofs address ${embeddedEmail[0]}`)

  // Reply-To domain mismatch on non-list mail
  const replyToMatch = (input.rawHeaders || '').match(/^reply-to:\s*(.+)$/im)
  if (replyToMatch?.[1] && fromDomain) {
    const rtEmail = replyToMatch[1].match(/[a-z0-9._%+-]+@([a-z0-9.-]+\.[a-z]{2,})/i)
    const rtDomain = rtEmail?.[1]?.toLowerCase()
    if (rtDomain && rtDomain !== fromDomain && !rtDomain.endsWith(`.${fromDomain}`) && !fromDomain.endsWith(`.${rtDomain}`)) {
      if (!/noreply|no-reply|bounce|notifications|zendesk|intercom|helpscout/i.test(fromEmail))
        reasons.push(`Replies redirect to different domain (${rtDomain})`)
    }
  }

  // Spoofed anchor links in HTML (e.g. text says paypal.com, href points elsewhere)
  if (input.html) {
    const aRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
    let m: RegExpExecArray | null = aRe.exec(input.html)
    while (m !== null) {
      const label = (m[2] || '').replace(/<[^>]+>/g, '').trim()
      const check = inspectLinkSpoof(label, m[1] || '')
      if (check.suspicious && check.reason) {
        reasons.push(check.reason)
        break
      }
      m = aRe.exec(input.html)
    }
  }

  return { suspicious: reasons.length > 0, reasons }
}

export function estimateReadingTimeMin(text: string): number {
  const words = (text || '').trim().split(/\s+/).filter(Boolean).length
  if (words < 80)
    return 0
  return Math.max(1, Math.round(words / 220))
}

export function checkRecipientGuardrails(input: {
  senderEmail: string
  to: string[]
  cc: string[]
  bcc: string[]
}): { externalDomains: string[], largeReplyAll: boolean, totalRecipients: number } {
  const senderDomain = input.senderEmail.includes('@') ? input.senderEmail.split('@')[1]!.toLowerCase() : ''
  const consumerDomains = new Set(['gmail.com', 'icloud.com', 'me.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'fastmail.com', 'proton.me'])
  const all = [...input.to, ...input.cc, ...input.bcc].map(s => s.trim().toLowerCase()).filter(Boolean)
  const externalSet = new Set<string>()
  if (senderDomain && !consumerDomains.has(senderDomain)) {
    for (const addr of all) {
      const m = addr.match(/@([a-z0-9.-]+\.[a-z]{2,})/)
      const dom = m?.[1]
      if (dom && dom !== senderDomain && !dom.endsWith(`.${senderDomain}`))
        externalSet.add(dom)
    }
  }
  return {
    externalDomains: [...externalSet].slice(0, 5),
    largeReplyAll: input.to.length + input.cc.length >= 6,
    totalRecipients: all.length,
  }
}

const TRACKING_QUERY_KEYS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'mkt_tok',
  'yclid',
  'igshid',
  'ref_src',
  'ref_url',
  'vero_id',
  'hsenc',
  'hsmi',
  '_hsenc',
  '_hsmi',
  'trk',
  'trkemail',
  'si',
])

export function stripUrlTrackingParams(rawUrl: string): { url: string, stripped: string[] } {
  const trimmed = (rawUrl || '').trim()
  if (!trimmed)
    return { url: '', stripped: [] }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return { url: trimmed, stripped: [] }
    const stripped: string[] = []
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase()
      if (lower.startsWith('utm_') || TRACKING_QUERY_KEYS.has(lower)) {
        parsed.searchParams.delete(key)
        stripped.push(key)
      }
    }
    return { url: parsed.toString(), stripped }
  }
  catch {
    return { url: trimmed, stripped: [] }
  }
}

export function inspectLinkSpoof(displayText: string, href: string): {
  suspicious: boolean
  displayDomain: string | null
  targetDomain: string | null
  reason?: string
} {
  let targetDomain: string | null = null
  try {
    const u = new URL((href || '').trim())
    if (u.protocol === 'http:' || u.protocol === 'https:')
      targetDomain = u.hostname.toLowerCase().replace(/^www\./, '')
    else if (u.protocol === 'javascript:' || u.protocol === 'data:')
      return { suspicious: true, displayDomain: null, targetDomain: u.protocol, reason: `Dangerous link scheme (${u.protocol})` }
  }
  catch {
    return { suspicious: false, displayDomain: null, targetDomain: null }
  }
  if (!targetDomain)
    return { suspicious: false, displayDomain: null, targetDomain: null }

  const m = (displayText || '').trim().match(/(?:https?:\/\/)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+)(?:[/?#]|$)/i)
  if (!m?.[1])
    return { suspicious: false, displayDomain: null, targetDomain }
  const displayDomain = m[1].toLowerCase().replace(/^www\./, '')
  if (/\.(?:pdf|png|jpg|jpeg|gif|csv|xlsx|docx|zip|txt|ics)$/i.test(displayDomain))
    return { suspicious: false, displayDomain: null, targetDomain }
  const matches = targetDomain === displayDomain || targetDomain.endsWith(`.${displayDomain}`) || displayDomain.endsWith(`.${targetDomain}`)
  if (!matches) {
    return {
      suspicious: true,
      displayDomain,
      targetDomain,
      reason: `Link text shows "${displayDomain}" but destination is "${targetDomain}"`,
    }
  }
  return { suspicious: false, displayDomain, targetDomain }
}

export interface ReceiptSummary {
  merchant: string
  amount: number
  currency: 'USD' | 'EUR' | 'GBP' | 'CAD' | 'AUD'
  formattedAmount: string
  invoiceNumber: string | null
  status: 'Paid' | 'Due' | 'Refunded' | 'Renewal'
}

export function extractReceiptSummary(input: {
  subject: string
  fromName: string
  fromEmail: string
  text: string
}): ReceiptSummary | null {
  const combined = `${input.subject}\n${input.text}`
  const isReceiptish = /\b(?:receipt|invoice|order\s*(?:confirmed|confirmation|#)|payment\s*(?:received|confirmed|due)|billing\s*statement|charged|refund|subscription\s*renewal)\b/i.test(combined)
  if (!isReceiptish)
    return null

  // Prioritize labeled total/amount lines first, then fallback to first prominent currency amount
  const amountPatterns = [
    /(?:total|amount\s*(?:paid|due|charged)?|charged|subtotal|balance\s*due|refunded?)[:\s-]*(\$|€|£|USD\s*|EUR\s*|GBP\s*)(\d{1,6}(?:,\d{3})*(?:\.\d{2})?)/i,
    /(\$|€|£)(\d{1,6}(?:,\d{3})*\.\d{2})\b/,
  ]
  let symbol = '$'
  let rawNum = ''
  for (const re of amountPatterns) {
    const m = combined.match(re)
    if (m?.[1] && m?.[2]) {
      symbol = m[1].trim().toUpperCase()
      rawNum = m[2].replace(/,/g, '')
      break
    }
  }
  if (!rawNum)
    return null
  const amount = Number.parseFloat(rawNum)
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000)
    return null

  const currency: ReceiptSummary['currency'] = symbol === '€' || symbol === 'EUR'
    ? 'EUR'
    : symbol === '£' || symbol === 'GBP'
      ? 'GBP'
      : 'USD'
  const symOut = currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : '$'
  const formattedAmount = `${symOut}${amount.toFixed(2)}`

  const invMatch = combined.match(/\b(?:invoice|order|receipt)\s*(?:#|no\.?|number)?\s*[:#-]?\s*(?=[A-Z0-9-]*\d)([A-Z0-9][A-Z0-9-]{2,20})\b/i)
  const invoiceNumber = invMatch?.[1] ?? null

  const status: ReceiptSummary['status'] = /\brefund(?:ed)?\b/i.test(combined)
    ? 'Refunded'
    : /\b(?:amount\s*due|payment\s*due|unpaid|past\s*due|action\s*required)\b/i.test(combined)
      ? 'Due'
      : /\brenew(?:al|ing|s)\b/i.test(combined)
        ? 'Renewal'
        : 'Paid'

  const merchant = (input.fromName || input.fromEmail.split('@')[1]?.split('.')[0] || 'Vendor')
    .replace(/\s*(?:billing|receipts|invoices|noreply|no-reply|support|team)\s*$/i, '')
    .trim() || 'Vendor'

  return { merchant, amount, currency, formattedAmount, invoiceNumber, status }
}

export function extractActionItems(text: string): string[] {
  if (!text)
    return []
  const ownLines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length >= 12 && l.length <= 180 && !l.startsWith('>'))

  const items: string[] = []
  const seen = new Set<string>()
  for (const line of ownLines) {
    if (items.length >= 4)
      break
    const isCheckbox = /^[-*]\s*\[\s\]\s+/.test(line)
    const isAsk = /\b(?:please\s+(?:review|send|confirm|approve|sign|share|update|complete|reply|let\s+me\s+know)|could\s+you\s+|can\s+you\s+|action\s+required|deadline\s*:|due\s+(?:by|on)\s+)/i.test(line)
    if (isCheckbox || isAsk) {
      const cleaned = line.replace(/^[-*]\s*\[\s\]\s+/, '').replace(/^[-*•]\s+/, '').trim()
      const key = cleaned.toLowerCase().slice(0, 48)
      if (!seen.has(key)) {
        seen.add(key)
        items.push(cleaned)
      }
    }
  }
  return items
}

export function checkAttachmentSizeGuard(totalBytes: number): { tooLarge: boolean, warning: string | null } {
  const limitBytes = 20 * 1024 * 1024
  if (totalBytes > limitBytes) {
    const mb = (totalBytes / (1024 * 1024)).toFixed(1)
    return {
      tooLarge: true,
      warning: `Attachments total ${mb} MB (exceeds 20 MB safe SMTP limit; some servers reject >25 MB after encoding).`,
    }
  }
  return { tooLarge: false, warning: null }
}

export function suggestOptimalSendTime(nowMs = Date.now()): {
  suggest: boolean
  label: string
  sendAtMs: number
} | null {
  const d = new Date(nowMs)
  const day = d.getDay() // 0 Sun .. 6 Sat
  const hour = d.getHours()
  if (day === 0 || day === 6) {
    const addDays = day === 6 ? 2 : 1
    const mon = new Date(d.getFullYear(), d.getMonth(), d.getDate() + addDays, 8, 30, 0, 0)
    return { suggest: true, label: 'Weekend - schedule for Mon 8:30 AM?', sendAtMs: mon.getTime() }
  }
  if (hour >= 20) {
    const tmr = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 8, 30, 0, 0)
    return { suggest: true, label: 'Late evening - schedule for tomorrow 8:30 AM?', sendAtMs: tmr.getTime() }
  }
  if (hour < 7) {
    const morning = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 8, 30, 0, 0)
    return { suggest: true, label: 'Early morning - schedule for 8:30 AM?', sendAtMs: morning.getTime() }
  }
  return null
}

