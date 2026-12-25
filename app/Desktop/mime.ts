import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'

export interface ParsedAddress {
  name: string
  address: string
}

export interface ParsedAttachment {
  filename: string
  contentType: string
  size: number
}

export interface ExtractedAttachment extends ParsedAttachment {
  content: Buffer
}

export interface ParsedLink {
  label: string
  url: string
}

export interface ParsedMimeMessage {
  subject: string
  from: ParsedAddress
  to: ParsedAddress[]
  cc: ParsedAddress[]
  replyTo: ParsedAddress[]
  date: string
  dateMs: number
  messageId: string
  inReplyTo: string
  references: string
  rawHeaders: string
  text: string
  html: string
  snippet: string
  links: ParsedLink[]
  attachments: ParsedAttachment[]
}

function decodeCharset(bytes: Buffer, charset: string): string {
  const norm = charset.trim().toLowerCase()
  if (norm === 'utf-8' || norm === 'utf8' || norm === 'us-ascii' || norm === 'ascii')
    return bytes.toString('utf8')
  try {
    return new TextDecoder(norm, { fatal: false }).decode(bytes)
  }
  catch {
    return bytes.toString('latin1')
  }
}

export function decodeQuotedPrintableBuffer(input: string): Buffer {
  const unfolded = input.replace(/=\r?\n/g, '')
  const out: number[] = []
  for (let i = 0; i < unfolded.length; i++) {
    const ch = unfolded[i]!
    if (ch === '=' && i + 2 < unfolded.length && /^[0-9a-fA-F]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      out.push(Number.parseInt(unfolded.slice(i + 1, i + 3), 16))
      i += 2
    }
    else {
      out.push(unfolded.charCodeAt(i) & 0xFF)
    }
  }
  return Buffer.from(out)
}

export function decodeQuotedPrintable(input: string, charset = 'utf-8'): string {
  return decodeCharset(decodeQuotedPrintableBuffer(input), charset)
}

/** Decode RFC 2047 encoded words (`=?UTF-8?B?...?=` and `=?UTF-8?Q?...?=`). */
export function decodeMimeWords(input: string): string {
  if (!input || !input.includes('=?'))
    return input
  const normalized = input.replace(/\?=\s+=\?/g, '?==?')
  return normalized.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_full, charset: string, encoding: string, text: string) => {
    try {
      if (encoding.toUpperCase() === 'B')
        return decodeCharset(Buffer.from(text, 'base64'), charset)
      return decodeQuotedPrintable(text.replace(/_/g, ' '), charset)
    }
    catch {
      return text
    }
  })
}

export function normalizeThreadSubject(subject: string): string {
  return (subject || '')
    .trim()
    .replace(/^(?:(?:re|fwd|fw|aw|sv|vs)\s*(?:\[\d+\])?:\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function computeThreadKey(input: {
  subject: string
  messageId?: string
  inReplyTo?: string
  references?: string
}): string {
  const refTokens = `${input.references || ''} ${input.inReplyTo || ''}`
    .match(/<[^>]+>/g)
    ?.map(item => item.trim().toLowerCase())
    .filter(Boolean)
  if (refTokens && refTokens.length > 0)
    return `ref:${refTokens[0]!}`
  const normSubject = normalizeThreadSubject(input.subject)
  if (normSubject)
    return `sub:${normSubject}`
  if (input.messageId)
    return `id:${input.messageId.trim().toLowerCase()}`
  return 'misc:untitled'
}

export function parseAddressList(raw: string): ParsedAddress[] {
  const decoded = decodeMimeWords(raw || '').trim()
  if (!decoded)
    return []

  const parts: string[] = []
  let current = ''
  let inQuotes = false
  let depth = 0
  for (let i = 0; i < decoded.length; i++) {
    const ch = decoded[i]!
    if (ch === '"' && decoded[i - 1] !== '\\')
      inQuotes = !inQuotes
    else if (!inQuotes && ch === '<')
      depth++
    else if (!inQuotes && ch === '>' && depth > 0)
      depth--
    if (ch === ',' && !inQuotes && depth === 0) {
      if (current.trim())
        parts.push(current.trim())
      current = ''
    }
    else {
      current += ch
    }
  }
  if (current.trim())
    parts.push(current.trim())

  return parts.map((part) => {
    const angle = part.match(/^(.*)<([^>]+)>\s*$/)
    if (angle) {
      const name = angle[1]!.trim().replace(/^"(.*)"$/, '$1').trim()
      const address = angle[2]!.trim()
      return { name: name || address, address }
    }
    const clean = part.replace(/^"(.*)"$/, '$1').trim()
    return { name: clean, address: clean }
  }).filter(item => item.address.length > 0)
}

export function htmlToReadableText(html: string): string {
  if (!html)
    return ''
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\s*(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|tr|h[1-6]|blockquote|section|article)\s*>/gi, '\n\n')
    .replace(/<\s*li[^>]*>/gi, '- ')
    .replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const cleanLabel = label.replace(/<[^>]+>/g, '').trim()
      if (!cleanLabel || cleanLabel === href || href.startsWith('mailto:'))
        return cleanLabel || href
      return `${cleanLabel} (${href})`
    })
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, '\'')
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

export function extractSafeLinks(text: string, html = '', maxLinks = 8): ParsedLink[] {
  const seen = new Set<string>()
  const links: ParsedLink[] = []
  const add = (rawUrl: string, rawLabel?: string) => {
    if (links.length >= maxLinks)
      return
    const cleaned = rawUrl.trim().replace(/[).,;!?]+$/, '')
    if (!/^https?:\/\/\S+$/i.test(cleaned))
      return
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        return
      const normalized = parsed.toString()
      if (seen.has(normalized))
        return
      seen.add(normalized)
      const label = (rawLabel || parsed.hostname.replace(/^www\./, '')).replace(/\s+/g, ' ').trim().slice(0, 48)
      links.push({ label: label || parsed.hostname, url: normalized })
    }
    catch {}
  }

  if (html) {
    const anchorRe = /<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
    let match: RegExpExecArray | null = anchorRe.exec(html)
    while (match !== null) {
      const label = match[2]!.replace(/<[^>]+>/g, '').trim()
      add(match[1]!, label)
      match = anchorRe.exec(html)
    }
  }

  const urlRe = /\bhttps?:\/\/[^\s<>()"']+/gi
  let match: RegExpExecArray | null = urlRe.exec(text || '')
  while (match !== null) {
    add(match[0]!)
    match = urlRe.exec(text || '')
  }

  return links
}

export function parseHeaders(headerBlock: string): Record<string, string> {
  const headers: Record<string, string> = {}
  const lines = headerBlock.split(/\r?\n/)
  let lastKey = ''
  for (const line of lines) {
    if (/^[ \t]/.test(line) && lastKey) {
      headers[lastKey] = `${headers[lastKey]} ${line.trim()}`
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0)
      continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const val = line.slice(colon + 1).trim()
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val
    lastKey = key
  }
  return headers
}

function splitHeaderAndBody(raw: string): { rawHeaderBlock: string, headers: Record<string, string>, body: string } {
  const sep = raw.match(/\r?\n\r?\n/)
  if (!sep || sep.index === undefined)
    return { rawHeaderBlock: raw, headers: parseHeaders(raw), body: '' }
  const rawHeaderBlock = raw.slice(0, sep.index)
  return {
    rawHeaderBlock,
    headers: parseHeaders(rawHeaderBlock),
    body: raw.slice(sep.index + sep[0].length),
  }
}

function headerParam(value: string, param: string): string {
  const re = new RegExp(`(?:^|;)\\s*${param}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i')
  const match = value.match(re)
  return (match?.[1] || match?.[2] || '').trim()
}

function decodeBodyBytes(body: string, transferEncoding: string): Buffer {
  const enc = transferEncoding.trim().toLowerCase()
  if (enc === 'base64') {
    const cleaned = body.replace(/[^A-Za-z0-9+/=]/g, '')
    return Buffer.from(cleaned, 'base64')
  }
  if (enc === 'quoted-printable')
    return decodeQuotedPrintableBuffer(body)
  return Buffer.from(body, 'latin1')
}

function decodeBodyContent(body: string, transferEncoding: string, charset: string): string {
  return decodeCharset(decodeBodyBytes(body, transferEncoding), charset)
}

function walkMimeEntity(
  raw: string,
  acc: {
    textParts: string[]
    htmlParts: string[]
    attachments: ParsedAttachment[]
    extracted?: ExtractedAttachment[]
  },
  depth = 0,
): void {
  if (depth > 8)
    return
  const { headers, body } = splitHeaderAndBody(raw)
  const contentType = headers['content-type'] || 'text/plain; charset=utf-8'
  const mimeType = contentType.split(';', 1)[0]!.trim().toLowerCase()
  const charset = headerParam(contentType, 'charset') || 'utf-8'
  const encoding = headers['content-transfer-encoding'] || '7bit'
  const disposition = headers['content-disposition'] || ''

  if (mimeType.startsWith('multipart/')) {
    const boundary = headerParam(contentType, 'boundary')
    if (!boundary)
      return
    const delimiter = `--${boundary}`
    const sections = body.split(delimiter).slice(1)
    for (const section of sections) {
      if (section.startsWith('--'))
        break
      const trimmed = section.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
      if (trimmed)
        walkMimeEntity(trimmed, acc, depth + 1)
    }
    return
  }

  const filename = decodeMimeWords(headerParam(disposition, 'filename') || headerParam(contentType, 'name') || '')
  const isAttachment = disposition.toLowerCase().startsWith('attachment') || (Boolean(filename) && !mimeType.startsWith('text/'))
  if (isAttachment) {
    if (acc.extracted) {
      const content = decodeBodyBytes(body, encoding)
      acc.extracted.push({
        filename: filename || 'attachment',
        contentType: mimeType,
        size: content.length,
        content,
      })
    }
    const estSize = encoding.toLowerCase() === 'base64'
      ? Math.floor(body.replace(/\s+/g, '').length * 0.75)
      : Buffer.byteLength(body, 'utf8')
    acc.attachments.push({
      filename: filename || 'attachment',
      contentType: mimeType,
      size: estSize,
    })
    return
  }

  if (mimeType === 'text/plain')
    acc.textParts.push(decodeBodyContent(body, encoding, charset))
  else if (mimeType === 'text/html')
    acc.htmlParts.push(decodeBodyContent(body, encoding, charset))
}

export function buildSnippet(text: string, maxLen = 160): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length <= maxLen)
    return compact
  return `${compact.slice(0, maxLen - 1).trimEnd()}…`
}

/**
 * Clean a partial IMAP `BODY.PEEK[TEXT]<0.768>` chunk into a crisp 1-2 line preview.
 */
export function buildPreviewFromImapBodyChunk(rawChunk: string): string {
  if (!rawChunk || !rawChunk.trim())
    return ''
  let text = rawChunk

  // Strip leading MIME boundary & part headers if this is a multipart body preview.
  if (/^\s*--[^\r\n]+\r?\n/.test(text)) {
    const sections = text.split(/--[^\r\n]+\r?\n/).slice(1)
    const firstReadable = sections.find(section => !/content-disposition:\s*attachment/i.test(section)) ?? sections[0] ?? ''
    const sep = firstReadable.match(/\r?\n\r?\n/)
    if (sep && sep.index !== undefined) {
      const partHeaders = parseHeaders(firstReadable.slice(0, sep.index))
      const bodyPart = firstReadable.slice(sep.index + sep[0].length)
      const enc = (partHeaders['content-transfer-encoding'] || '').toLowerCase()
      if (enc === 'quoted-printable')
        text = decodeQuotedPrintable(bodyPart)
      else if (enc === 'base64')
        text = Buffer.from(bodyPart.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64').toString('utf8')
      else
        text = bodyPart
    }
  }
  else if (/=[0-9A-F]{2}/i.test(text)) {
    text = decodeQuotedPrintable(text)
  }

  if (/<[a-z][\s\S]*>/i.test(text))
    text = htmlToReadableText(text)

  // Drop dangling MIME boundary tokens or long base64 noise.
  const cleaned = text
    .replace(/--[A-Za-z0-9_=-]{8,}/g, ' ')
    .replace(/[A-Za-z0-9+/]{64,}={0,2}/g, ' ')
  return buildSnippet(cleaned, 150)
}

export function sanitizeDownloadFilename(name: string): string {
  const leaf = (name || 'attachment')
    .split(/[/\\]+/)
    .filter(seg => seg && seg !== '.' && seg !== '..')
    .pop() || 'attachment'
  const clean = leaf
    .replace(/[:\0\r\n]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
  return clean.slice(0, 140) || 'attachment'
}

export function extractAttachmentsFromRaw(raw: string): ExtractedAttachment[] {
  const acc = {
    textParts: [] as string[],
    htmlParts: [] as string[],
    attachments: [] as ParsedAttachment[],
    extracted: [] as ExtractedAttachment[],
  }
  walkMimeEntity(raw, acc)
  return acc.extracted
}

export function parseMimeMessage(raw: string): ParsedMimeMessage {
  const { rawHeaderBlock, headers } = splitHeaderAndBody(raw)
  const fromList = parseAddressList(headers.from || '')
  const from = fromList[0] ?? { name: 'Unknown sender', address: '' }
  const to = parseAddressList(headers.to || '')
  const cc = parseAddressList(headers.cc || '')
  const replyTo = parseAddressList(headers['reply-to'] || '')
  const subject = decodeMimeWords(headers.subject || '').trim() || '(No subject)'
  const dateRaw = headers.date || ''
  const parsedMs = dateRaw ? Date.parse(dateRaw) : Number.NaN
  const dateMs = Number.isFinite(parsedMs) ? parsedMs : Date.now()
  const date = new Date(dateMs).toISOString()

  const acc = { textParts: [] as string[], htmlParts: [] as string[], attachments: [] as ParsedAttachment[] }
  walkMimeEntity(raw, acc)

  const html = acc.htmlParts.join('\n').trim()
  const text = (acc.textParts.join('\n').trim() || htmlToReadableText(html)).trim()
  const links = extractSafeLinks(text, html)

  return {
    subject,
    from,
    to,
    cc,
    replyTo,
    date,
    dateMs,
    messageId: (headers['message-id'] || '').trim(),
    inReplyTo: (headers['in-reply-to'] || '').trim(),
    references: (headers.references || '').trim(),
    rawHeaders: rawHeaderBlock.trim(),
    text,
    html,
    snippet: buildSnippet(text),
    links,
    attachments: acc.attachments,
  }
}

function encodeHeaderIfNeeded(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value))
    return value
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`
}

function formatMailboxHeader(name: string, email: string): string {
  const cleanName = name.replace(/[\r\n"]/g, '').trim()
  if (!cleanName || cleanName.toLowerCase() === email.toLowerCase())
    return `<${email}>`
  return `"${encodeHeaderIfNeeded(cleanName)}" <${email}>`
}

export function buildRfc5322Message(input: {
  fromName: string
  fromEmail: string
  to: string[]
  cc?: string[]
  subject: string
  text: string
  inReplyTo?: string
  references?: string
}): { messageId: string, raw: string } {
  const domain = input.fromEmail.split('@')[1] || 'mail.stacksjs.com'
  const messageId = `<${Date.now()}.${randomBytes(8).toString('hex')}@${domain}>`
  const lines = [
    `From: ${formatMailboxHeader(input.fromName, input.fromEmail)}`,
    `To: ${input.to.join(', ')}`,
  ]
  if (input.cc && input.cc.length > 0)
    lines.push(`Cc: ${input.cc.join(', ')}`)
  lines.push(
    `Subject: ${encodeHeaderIfNeeded(input.subject.replace(/[\r\n]+/g, ' ').trim())}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
  )
  if (input.inReplyTo)
    lines.push(`In-Reply-To: ${input.inReplyTo.replace(/[\r\n]+/g, '')}`)
  if (input.references)
    lines.push(`References: ${input.references.replace(/[\r\n]+/g, ' ')}`)
  lines.push(
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    'X-Mailer: Mail (Stacks + Craft)',
    '',
    input.text.replace(/\r?\n/g, '\r\n'),
  )
  return { messageId, raw: `${lines.join('\r\n')}\r\n` }
}
