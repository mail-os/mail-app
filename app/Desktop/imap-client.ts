import { Buffer } from 'node:buffer'
import * as tls from 'node:tls'
import type { MailAccountConfig } from './accounts'
import type { MessageAuthStatus, ParsedLink, UnsubscribeInfo } from './mime'
import {
  buildPreviewFromImapBodyChunk,
  computeThreadKey,
  extractAttachmentsFromRaw,
  parseHeaders,
  parseMimeMessage,
} from './mime'
import { buildXoauth2Token } from './oauth'

export type FolderRole = 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk' | 'starred' | 'other'

export interface ImapFolder {
  name: string
  displayName?: string
  delimiter: string
  flags: string[]
  role: FolderRole
}

/** Decode RFC 3501 §5.1.3 Modified UTF-7 IMAP mailbox names into Unicode display text. */
export function decodeImapModifiedUtf7(raw: string): string {
  if (!raw || !raw.includes('&'))
    return raw
  return raw.replace(/&([^-]*)-/g, (_match, encoded: string) => {
    if (encoded === '')
      return '&'
    try {
      const b64 = encoded.replace(/,/g, '/')
      const padded = b64.length % 4 === 0 ? b64 : b64 + '='.repeat(4 - (b64.length % 4))
      const buf = Buffer.from(padded, 'base64')
      let out = ''
      for (let i = 0; i + 1 < buf.length; i += 2)
        out += String.fromCharCode((buf[i]! << 8) | buf[i + 1]!)
      return out || `&${encoded}-`
    }
    catch {
      return `&${encoded}-`
    }
  })
}

export interface ImapMessageSummary {
  uid: number
  flags: string[]
  isRead: boolean
  isStarred: boolean
  size: number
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
  snippet: string
  hasAttachments: boolean
}

export interface ImapFullMessage extends ImapMessageSummary {
  rawHeaders: string
  authStatus: MessageAuthStatus
  unsubscribe: UnsubscribeInfo | null
  calendarIcs: string
  text: string
  html: string
  links: ParsedLink[]
  attachments: Array<{ filename: string, contentType: string, size: number }>
}

interface ImapLine {
  line: string
  literals: Buffer[]
}

export function imapQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function classifyFolderRole(name: string, flags: string[]): FolderRole {
  const lowerFlags = flags.map(f => f.toLowerCase())
  const lowerName = name.toLowerCase()
  if (lowerName === 'inbox' || lowerFlags.includes('\\inbox'))
    return 'inbox'
  if (lowerFlags.includes('\\sent'))
    return 'sent'
  if (lowerFlags.includes('\\drafts'))
    return 'drafts'
  if (lowerFlags.includes('\\trash'))
    return 'trash'
  if (lowerFlags.includes('\\junk'))
    return 'junk'
  if (lowerFlags.includes('\\archive') || lowerFlags.includes('\\all'))
    return 'archive'
  if (lowerFlags.includes('\\flagged'))
    return 'starred'

  if (/^(?:sent|sent items|sent messages|\[gmail\]\/sent mail)$/i.test(lowerName))
    return 'sent'
  if (/^(?:drafts|\[gmail\]\/drafts)$/i.test(lowerName))
    return 'drafts'
  if (/^(?:trash|deleted|deleted messages|deleted items|bin|\[gmail\]\/trash)$/i.test(lowerName))
    return 'trash'
  if (/^(?:junk|spam|\[gmail\]\/spam)$/i.test(lowerName))
    return 'junk'
  if (/^(?:archive|all mail|\[gmail\]\/all mail)$/i.test(lowerName))
    return 'archive'
  return 'other'
}

export function parseImapListLine(line: string): ImapFolder | null {
  const match = line.match(/^\* LIST \(([^)]*)\) (?:"([^"]*)"|NIL) (?:"((?:\\.|[^"])*)"|(.+))$/i)
  if (!match)
    return null
  const flags = match[1]!.split(/\s+/).filter(Boolean)
  const delimiter = match[2] ?? '/'
  const rawName = match[3] !== undefined ? match[3].replace(/\\([\\"])/g, '$1') : (match[4] || '').trim()
  if (!rawName)
    return null
  const displayName = decodeImapModifiedUtf7(rawName)
  return {
    name: rawName,
    displayName,
    delimiter,
    flags,
    role: classifyFolderRole(displayName, flags),
  }
}

export class ImapClient {
  private socket: tls.TLSSocket | null = null
  private buffer = Buffer.alloc(0)
  private tagCounter = 0
  private waiters: Array<() => void> = []
  private closed = false
  private closeError: Error | null = null
  private timeoutMs: number

  constructor(private readonly options: {
    host: string
    port: number
    username: string
    password: string
    authMode?: 'password' | 'xoauth2'
    timeoutMs?: number
  }) {
    this.timeoutMs = options.timeoutMs ?? 20_000
  }

  private notify(): void {
    const pending = this.waiters.splice(0, this.waiters.length)
    for (const wake of pending)
      wake()
  }

  private async waitForData(): Promise<void> {
    if (this.closeError)
      throw this.closeError
    if (this.closed)
      throw new Error('IMAP connection closed unexpectedly.')
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onData)
        if (idx >= 0)
          this.waiters.splice(idx, 1)
        reject(new Error(`IMAP timed out after ${this.timeoutMs}ms waiting for ${this.options.host}`))
      }, this.timeoutMs)
      const onData = () => {
        clearTimeout(timer)
        if (this.closeError)
          reject(this.closeError)
        else
          resolve()
      }
      this.waiters.push(onData)
    })
  }

  private async readLine(): Promise<string> {
    while (true) {
      const idx = this.buffer.indexOf('\r\n')
      if (idx >= 0) {
        const line = this.buffer.subarray(0, idx).toString('utf8')
        this.buffer = this.buffer.subarray(idx + 2)
        return line
      }
      await this.waitForData()
    }
  }

  private async readExact(length: number): Promise<Buffer> {
    while (this.buffer.length < length)
      await this.waitForData()
    const chunk = Buffer.from(this.buffer.subarray(0, length))
    this.buffer = this.buffer.subarray(length)
    return chunk
  }

  private async readImapEntry(): Promise<ImapLine> {
    const parts: string[] = []
    const literals: Buffer[] = []
    while (true) {
      const line = await this.readLine()
      const litMatch = line.match(/\{(\d+)\}$/)
      if (litMatch) {
        parts.push(line)
        const size = Number.parseInt(litMatch[1]!, 10)
        const payload = await this.readExact(size)
        literals.push(payload)
        continue
      }
      parts.push(line)
      return { line: parts.join('\r\n'), literals }
    }
  }

  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = tls.connect({
        host: this.options.host,
        port: this.options.port,
        servername: this.options.host,
        rejectUnauthorized: true,
      })
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error(`Timed out connecting to IMAP ${this.options.host}:${this.options.port}`))
      }, this.timeoutMs)

      socket.once('secureConnect', () => {
        clearTimeout(timer)
        this.socket = socket
        resolve()
      })
      socket.once('error', (err) => {
        clearTimeout(timer)
        this.closeError = err
        this.closed = true
        this.notify()
        reject(err)
      })
      socket.on('data', (chunk: Buffer) => {
        this.buffer = Buffer.concat([this.buffer, chunk])
        this.notify()
      })
      socket.on('close', () => {
        this.closed = true
        this.notify()
      })
    })

    const greeting = await this.readImapEntry()
    if (!greeting.line.startsWith('* OK') && !greeting.line.startsWith('* PREAUTH'))
      throw new Error(`Unexpected IMAP greeting from ${this.options.host}: ${greeting.line}`)

    if (this.options.authMode === 'xoauth2') {
      const sasl = buildXoauth2Token(this.options.username, this.options.password)
      await this.command(`AUTHENTICATE XOAUTH2 ${sasl}`)
    }
    else {
      await this.command(`LOGIN ${imapQuote(this.options.username)} ${imapQuote(this.options.password)}`)
    }
  }

  async command(cmd: string): Promise<{ status: string, lines: ImapLine[] }> {
    if (!this.socket || this.closed)
      throw new Error('IMAP socket is not connected.')
    const tag = `A${++this.tagCounter}`
    this.socket.write(`${tag} ${cmd}\r\n`)
    const lines: ImapLine[] = []
    while (true) {
      const entry = await this.readImapEntry()
      if (entry.line.startsWith(`${tag} `)) {
        const rest = entry.line.slice(tag.length + 1)
        if (!rest.startsWith('OK'))
          throw new Error(`IMAP ${cmd.split(' ', 1)[0]} failed: ${rest}`)
        return { status: rest, lines }
      }
      lines.push(entry)
    }
  }

  async listFolders(): Promise<ImapFolder[]> {
    const res = await this.command('LIST "" "*"')
    const folders: ImapFolder[] = []
    for (const entry of res.lines) {
      const parsed = parseImapListLine(entry.line)
      if (parsed && !parsed.flags.some(f => f.toLowerCase() === '\\noselect'))
        folders.push(parsed)
    }
    return folders
  }

  async selectFolder(folderName: string): Promise<{ exists: number, uidValidity: number }> {
    const res = await this.command(`SELECT ${imapQuote(folderName)}`)
    let exists = 0
    let uidValidity = 0
    for (const entry of res.lines) {
      const existsMatch = entry.line.match(/^\* (\d+) EXISTS$/i)
      if (existsMatch)
        exists = Number.parseInt(existsMatch[1]!, 10)
      const uvMatch = entry.line.match(/UIDVALIDITY (\d+)/i)
      if (uvMatch)
        uidValidity = Number.parseInt(uvMatch[1]!, 10)
    }
    return { exists, uidValidity }
  }

  async fetchRecentHeaders(folderName: string, limit = 50): Promise<ImapMessageSummary[]> {
    const { exists } = await this.selectFolder(folderName)
    if (exists === 0)
      return []

    const start = Math.max(1, exists - limit + 1)
    return this.fetchHeaderRange(`${start}:${exists}`, false)
  }

  async fetchHeadersSinceUid(folderName: string, minUid: number, limit = 50): Promise<{
    uidValidity: number
    items: ImapMessageSummary[]
  }> {
    const { exists, uidValidity } = await this.selectFolder(folderName)
    if (exists === 0)
      return { uidValidity, items: [] }
    if (minUid <= 0) {
      const start = Math.max(1, exists - limit + 1)
      return { uidValidity, items: await this.fetchHeaderRange(`${start}:${exists}`, false) }
    }
    const items = await this.fetchHeaderRange(`${minUid + 1}:*`, true)
    return { uidValidity, items: items.filter(item => item.uid > minUid).slice(0, limit) }
  }

  async fetchOlderHeaders(folderName: string, beforeUid: number, limit = 40): Promise<ImapMessageSummary[]> {
    const { exists } = await this.selectFolder(folderName)
    if (exists === 0 || beforeUid <= 1)
      return []
    const low = Math.max(1, beforeUid - limit * 3)
    const high = beforeUid - 1
    const items = await this.fetchHeaderRange(`${low}:${high}`, true)
    return items.filter(item => item.uid < beforeUid).slice(0, limit)
  }

  private async fetchHeaderRange(range: string, byUid: boolean): Promise<ImapMessageSummary[]> {
    const fields = 'FROM TO CC SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE LIST-UNSUBSCRIBE LIST-UNSUBSCRIBE-POST LIST-ID PRECEDENCE AUTO-SUBMITTED'
    const prefix = byUid ? 'UID FETCH' : 'FETCH'
    const res = await this.command(
      `${prefix} ${range} (UID FLAGS RFC822.SIZE BODY.PEEK[HEADER.FIELDS (${fields})] BODY.PEEK[TEXT]<0.768>)`,
    )

    const items: ImapMessageSummary[] = []
    for (const entry of res.lines) {
      if (!entry.line.startsWith('* ') || !entry.line.includes('FETCH'))
        continue
      const uidMatch = entry.line.match(/UID (\d+)/i)
      if (!uidMatch)
        continue
      const uid = Number.parseInt(uidMatch[1]!, 10)
      const flagsMatch = entry.line.match(/FLAGS \(([^)]*)\)/i)
      const flags = flagsMatch ? flagsMatch[1]!.split(/\s+/).filter(Boolean) : []
      const sizeMatch = entry.line.match(/RFC822\.SIZE (\d+)/i)
      const size = sizeMatch ? Number.parseInt(sizeMatch[1]!, 10) : 0

      // Order of literals matches IMAP response order; detect header vs text literal safely.
      const lit0 = entry.literals[0]?.toString('utf8') ?? ''
      const lit1 = entry.literals[1]?.toString('utf8') ?? ''
      const textFirst = /BODY\[TEXT\]/i.test(entry.line.split(/BODY\[HEADER/i)[0] ?? '')
      const headerRaw = textFirst && entry.literals.length > 1 ? lit1 : lit0
      const textChunk = textFirst && entry.literals.length > 1 ? lit0 : lit1

      const parsed = parseMimeMessage(`${headerRaw}\r\n\r\n`)
      const rawHeaders = parseHeaders(headerRaw)
      const contentType = (rawHeaders['content-type'] || '').toLowerCase()
      const hasAttachments = contentType.includes('multipart/mixed')
      const snippet = buildPreviewFromImapBodyChunk(textChunk)

      items.push({
        uid,
        flags,
        isRead: flags.some(f => f.toLowerCase() === '\\seen'),
        isStarred: flags.some(f => f.toLowerCase() === '\\flagged'),
        size,
        subject: parsed.subject,
        fromName: parsed.from.name,
        fromEmail: parsed.from.address,
        toList: parsed.to.map(item => item.address),
        ccList: parsed.cc.map(item => item.address),
        date: parsed.date,
        dateMs: parsed.dateMs,
        messageId: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        references: parsed.references,
        threadKey: computeThreadKey({
          subject: parsed.subject,
          messageId: parsed.messageId,
          inReplyTo: parsed.inReplyTo,
          references: parsed.references,
        }),
        snippet,
        hasAttachments,
      })
    }

    return items.sort((a, b) => b.dateMs - a.dateMs)
  }

  async fetchRawMessage(folderName: string, uid: number): Promise<{ raw: string, flags: string[], size: number } | null> {
    await this.selectFolder(folderName)
    const res = await this.command(`UID FETCH ${uid} (UID FLAGS RFC822.SIZE BODY.PEEK[])`)
    for (const entry of res.lines) {
      if (!entry.line.includes('FETCH') || entry.literals.length === 0)
        continue
      const flagsMatch = entry.line.match(/FLAGS \(([^)]*)\)/i)
      const flags = flagsMatch ? flagsMatch[1]!.split(/\s+/).filter(Boolean) : []
      const sizeMatch = entry.line.match(/RFC822\.SIZE (\d+)/i)
      const size = sizeMatch ? Number.parseInt(sizeMatch[1]!, 10) : entry.literals[0]!.length
      return {
        raw: entry.literals[0]!.toString('latin1'),
        flags,
        size,
      }
    }
    return null
  }

  async fetchFullMessage(folderName: string, uid: number): Promise<ImapFullMessage | null> {
    const fetched = await this.fetchRawMessage(folderName, uid)
    if (!fetched)
      return null
    const parsed = parseMimeMessage(fetched.raw)
    return {
      uid,
      flags: fetched.flags,
      isRead: fetched.flags.some(f => f.toLowerCase() === '\\seen'),
      isStarred: fetched.flags.some(f => f.toLowerCase() === '\\flagged'),
      size: fetched.size,
      subject: parsed.subject,
      fromName: parsed.from.name,
      fromEmail: parsed.from.address,
      toList: parsed.to.map(item => item.address),
      ccList: parsed.cc.map(item => item.address),
      date: parsed.date,
      dateMs: parsed.dateMs,
      messageId: parsed.messageId,
      inReplyTo: parsed.inReplyTo,
      references: parsed.references,
      threadKey: computeThreadKey({
        subject: parsed.subject,
        messageId: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        references: parsed.references,
      }),
      hasAttachments: parsed.attachments.length > 0,
      rawHeaders: parsed.rawHeaders,
      authStatus: parsed.authStatus,
      unsubscribe: parsed.unsubscribe,
      calendarIcs: parsed.calendarIcs,
      text: parsed.text,
      html: parsed.html,
      snippet: parsed.snippet,
      links: parsed.links,
      attachments: parsed.attachments,
    }
  }

  async fetchAttachment(folderName: string, uid: number, index: number) {
    const fetched = await this.fetchRawMessage(folderName, uid)
    if (!fetched)
      return null
    const attachments = extractAttachmentsFromRaw(fetched.raw)
    return attachments[index] ?? null
  }

  async setFlag(folderName: string, uid: number, flag: '\\Seen' | '\\Flagged' | '\\Deleted', enabled: boolean): Promise<void> {
    await this.selectFolder(folderName)
    const op = enabled ? '+FLAGS.SILENT' : '-FLAGS.SILENT'
    await this.command(`UID STORE ${uid} ${op} (${flag})`)
  }

  async setFlagBatch(folderName: string, uids: number[], flag: '\\Seen' | '\\Flagged' | '\\Deleted', enabled: boolean): Promise<void> {
    if (uids.length === 0)
      return
    await this.selectFolder(folderName)
    const op = enabled ? '+FLAGS.SILENT' : '-FLAGS.SILENT'
    await this.command(`UID STORE ${uids.join(',')} ${op} (${flag})`)
  }

  async moveMessage(fromFolder: string, uid: number, targetFolder: string): Promise<void> {
    await this.moveMessageBatch(fromFolder, [uid], targetFolder)
  }

  async moveMessageBatch(fromFolder: string, uids: number[], targetFolder: string): Promise<void> {
    if (uids.length === 0)
      return
    await this.selectFolder(fromFolder)
    const seq = uids.join(',')
    try {
      await this.command(`UID MOVE ${seq} ${imapQuote(targetFolder)}`)
      return
    }
    catch {
      await this.command(`UID COPY ${seq} ${imapQuote(targetFolder)}`)
      await this.command(`UID STORE ${seq} +FLAGS.SILENT (\\Deleted)`)
      await this.command('EXPUNGE')
    }
  }

  /** Enter RFC 2177 IMAP IDLE on a selected folder until an EXISTS/EXPUNGE event or timeout. */
  async idleOnce(folderName: string, durationMs = 240_000): Promise<'changed' | 'timeout'> {
    if (!this.socket || this.closed)
      throw new Error('IMAP socket is not connected.')
    await this.selectFolder(folderName)
    const tag = `A${++this.tagCounter}`
    this.socket.write(`${tag} IDLE\r\n`)
    const cont = await this.readImapEntry()
    if (!cont.line.startsWith('+'))
      throw new Error(`IMAP IDLE rejected: ${cont.line}`)

    const prevTimeout = this.timeoutMs
    this.timeoutMs = durationMs
    let outcome: 'changed' | 'timeout' = 'timeout'
    try {
      const entry = await this.readImapEntry()
      if (/\b(?:EXISTS|EXPUNGE|RECENT)\b/i.test(entry.line))
        outcome = 'changed'
    }
    catch {
      outcome = 'timeout'
    }
    finally {
      this.timeoutMs = prevTimeout
    }

    if (this.socket && !this.closed) {
      this.socket.write('DONE\r\n')
      try {
        while (true) {
          const entry = await this.readImapEntry()
          if (entry.line.startsWith(`${tag} `))
            break
        }
      }
      catch {}
    }
    return outcome
  }

  async emptyFolder(folderName: string): Promise<void> {
    const { exists } = await this.selectFolder(folderName)
    if (exists === 0)
      return
    await this.command('STORE 1:* +FLAGS.SILENT (\\Deleted)')
    await this.command('EXPUNGE')
  }

  async appendMessage(folderName: string, rawMessage: string, flags = '\\Seen'): Promise<void> {
    if (!this.socket || this.closed)
      throw new Error('IMAP socket is not connected.')
    const bytes = Buffer.from(rawMessage, 'utf8')
    const tag = `A${++this.tagCounter}`
    this.socket.write(`${tag} APPEND ${imapQuote(folderName)} (${flags}) {${bytes.length}}\r\n`)
    const cont = await this.readImapEntry()
    if (!cont.line.startsWith('+'))
      throw new Error(`IMAP APPEND continuation rejected: ${cont.line}`)
    this.socket.write(bytes)
    this.socket.write('\r\n')
    while (true) {
      const entry = await this.readImapEntry()
      if (entry.line.startsWith(`${tag} `)) {
        const rest = entry.line.slice(tag.length + 1)
        if (!rest.startsWith('OK'))
          throw new Error(`IMAP APPEND failed: ${rest}`)
        return
      }
    }
  }

  async close(): Promise<void> {
    if (!this.socket || this.closed)
      return
    try {
      await this.command('LOGOUT')
    }
    catch {}
    try {
      this.socket.end()
      this.socket.destroy()
    }
    catch {}
    this.socket = null
    this.closed = true
  }
}

export async function withImapClient<T>(
  account: MailAccountConfig,
  fn: (client: ImapClient) => Promise<T>,
  timeoutMs = 20_000,
): Promise<T> {
  if (!account.imapHost || !account.imapPort)
    throw new Error(`Account ${account.email} is send-only (no IMAP server configured).`)
  if (!account.password)
    throw new Error(`Account ${account.email} has no password configured.`)

  const client = new ImapClient({
    host: account.imapHost,
    port: account.imapPort,
    username: account.username,
    password: account.password,
    authMode: account.authMode,
    timeoutMs,
  })
  await client.connect()
  try {
    return await fn(client)
  }
  finally {
    await client.close()
  }
}
