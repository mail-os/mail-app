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
  text: string
  html: string
  snippet: string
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

export function decodeQuotedPrintable(input: string, charset = 'utf-8'): string {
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
  return decodeCharset(Buffer.from(out), charset)
}

/** Decode RFC 2047 encoded words (`=?UTF-8?B?...?=` and `=?UTF-8?Q?...?=`). */
export function decodeMimeWords(input: string): string {
  if (!input || !input.includes('=?'))
    return input
  // Remove whitespace between adjacent encoded-words per RFC 2047 §6.2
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

function splitHeaderAndBody(raw: string): { headers: Record<string, string>, body: string } {
  const sep = raw.match(/\r?\n\r?\n/)
  if (!sep || sep.index === undefined)
    return { headers: parseHeaders(raw), body: '' }
  return {
    headers: parseHeaders(raw.slice(0, sep.index)),
    body: raw.slice(sep.index + sep[0].length),
  }
}

function headerParam(value: string, param: string): string {
  const re = new RegExp(`(?:^|;)\\s*${param}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i')
  const match = value.match(re)
  return (match?.[1] || match?.[2] || '').trim()
}

function decodeBodyContent(body: string, transferEncoding: string, charset: string): string {
  const enc = transferEncoding.trim().toLowerCase()
  if (enc === 'base64') {
    const cleaned = body.replace(/[^A-Za-z0-9+/=]/g, '')
    return decodeCharset(Buffer.from(cleaned, 'base64'), charset)
  }
  if (enc === 'quoted-printable')
    return decodeQuotedPrintable(body, charset)
  return decodeCharset(Buffer.from(body, 'latin1'), charset)
}

function walkMimeEntity(
  raw: string,
  acc: { textParts: string[], htmlParts: string[], attachments: ParsedAttachment[] },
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

  if (mimeType === 'text/plain') {
    acc.textParts.push(decodeBodyContent(body, encoding, charset))
  }
  else if (mimeType === 'text/html') {
    acc.htmlParts.push(decodeBodyContent(body, encoding, charset))
  }
}

export function buildSnippet(text: string, maxLen = 160): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length <= maxLen)
    return compact
  return `${compact.slice(0, maxLen - 1).trimEnd()}…`
}

export function parseMimeMessage(raw: string): ParsedMimeMessage {
  const { headers } = splitHeaderAndBody(raw)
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
    text,
    html,
    snippet: buildSnippet(text),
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
