import { Buffer } from 'node:buffer'
import * as net from 'node:net'
import * as tls from 'node:tls'
import type { MailAccountConfig } from './accounts'
import type { OutgoingAttachment } from './mime'
import { buildRfc5322Message } from './mime'
import { buildXoauth2Token } from './oauth'

export interface SmtpSendRequest {
  fromAlias?: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  text: string
  html?: string
  calendarIcs?: string
  inReplyTo?: string
  references?: string
  attachments?: OutgoingAttachment[]
}

export interface SmtpSendResult {
  messageId: string
  raw: string
  accepted: string[]
}

export function dotStuffSmtpBody(raw: string): string {
  return raw
    .replace(/\r?\n/g, '\r\n')
    .split('\r\n')
    .map(line => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n')
}

class SmtpConnection {
  private socket: net.Socket | tls.TLSSocket
  private buffer = ''
  private waiters: Array<() => void> = []
  private closed = false
  private error: Error | null = null

  constructor(socket: net.Socket | tls.TLSSocket, private readonly timeoutMs: number) {
    this.socket = socket
    this.attachListeners(socket)
  }

  private attachListeners(socket: net.Socket | tls.TLSSocket): void {
    socket.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8')
      this.notify()
    })
    socket.on('error', (err) => {
      this.error = err
      this.closed = true
      this.notify()
    })
    socket.on('close', () => {
      this.closed = true
      this.notify()
    })
  }

  private notify(): void {
    for (const wake of this.waiters.splice(0, this.waiters.length))
      wake()
  }

  private async waitForChunk(): Promise<void> {
    if (this.error)
      throw this.error
    if (this.closed)
      throw new Error('SMTP connection closed unexpectedly.')
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onWake)
        if (idx >= 0)
          this.waiters.splice(idx, 1)
        reject(new Error(`SMTP timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      const onWake = () => {
        clearTimeout(timer)
        if (this.error)
          reject(this.error)
        else
          resolve()
      }
      this.waiters.push(onWake)
    })
  }

  async readResponse(): Promise<{ code: number, lines: string[] }> {
    const lines: string[] = []
    while (true) {
      const idx = this.buffer.indexOf('\r\n')
      if (idx < 0) {
        await this.waitForChunk()
        continue
      }
      const line = this.buffer.slice(0, idx)
      this.buffer = this.buffer.slice(idx + 2)
      lines.push(line)
      if (/^\d{3} /.test(line)) {
        return { code: Number.parseInt(line.slice(0, 3), 10), lines }
      }
    }
  }

  async command(cmd: string, expectedCodes: number[]): Promise<{ code: number, lines: string[] }> {
    this.socket.write(`${cmd}\r\n`)
    const res = await this.readResponse()
    if (!expectedCodes.includes(res.code))
      throw new Error(`SMTP error (${res.code}): ${res.lines.join(' | ')}`)
    return res
  }

  async upgradeStartTls(host: string): Promise<void> {
    this.socket.removeAllListeners('data')
    this.socket.removeAllListeners('error')
    this.socket.removeAllListeners('close')
    this.closed = false
    this.error = null
    this.buffer = ''

    const upgraded = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const tlsSocket = tls.connect({
        socket: this.socket,
        servername: host,
        rejectUnauthorized: true,
      })
      const timer = setTimeout(() => {
        tlsSocket.destroy()
        reject(new Error(`STARTTLS handshake timed out for ${host}`))
      }, this.timeoutMs)
      tlsSocket.once('secureConnect', () => {
        clearTimeout(timer)
        resolve(tlsSocket)
      })
      tlsSocket.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
    this.socket = upgraded
    this.attachListeners(upgraded)
  }

  writeRaw(payload: string): void {
    this.socket.write(payload)
  }

  close(): void {
    try {
      this.socket.end()
      this.socket.destroy()
    }
    catch {}
  }
}

async function openSmtpConnection(account: MailAccountConfig, timeoutMs: number): Promise<SmtpConnection> {
  if (!account.smtpHost || !account.smtpPort)
    throw new Error(`No SMTP server configured for ${account.email}.`)
  const host = account.smtpHost
  const port = account.smtpPort
  const implicitTls = account.smtpSecure ?? port === 465

  const socket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
    const raw = implicitTls
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
      : net.connect({ host, port })
    const timer = setTimeout(() => {
      raw.destroy()
      reject(new Error(`Timed out connecting to SMTP ${host}:${port}`))
    }, timeoutMs)
    const event = implicitTls ? 'secureConnect' : 'connect'
    raw.once(event, () => {
      clearTimeout(timer)
      resolve(raw)
    })
    raw.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })

  const conn = new SmtpConnection(socket, timeoutMs)
  const greeting = await conn.readResponse()
  if (greeting.code !== 220) {
    conn.close()
    throw new Error(`Unexpected SMTP greeting (${greeting.code}): ${greeting.lines.join(' | ')}`)
  }

  let ehlo = await conn.command('EHLO mail.stacksjs.com', [250])
  if (!implicitTls) {
    const supportsStartTls = ehlo.lines.some(line => line.toUpperCase().includes('STARTTLS'))
    if (!supportsStartTls) {
      conn.close()
      throw new Error(`SMTP server ${host}:${port} does not advertise STARTTLS.`)
    }
    await conn.command('STARTTLS', [220])
    await conn.upgradeStartTls(host)
    ehlo = await conn.command('EHLO mail.stacksjs.com', [250])
  }

  const authLine = ehlo.lines.find(line => line.toUpperCase().includes('AUTH'))?.toUpperCase() ?? ''
  if (account.authMode === 'xoauth2' || account.password.startsWith('ya29.') || account.password.startsWith('eyJ')) {
    if (authLine.includes('XOAUTH2')) {
      const sasl = buildXoauth2Token(account.username, account.password)
      await conn.command(`AUTH XOAUTH2 ${sasl}`, [235])
      return conn
    }
  }
  if (authLine.includes('PLAIN')) {
    const token = Buffer.from(`\0${account.username}\0${account.password}`, 'utf8').toString('base64')
    await conn.command(`AUTH PLAIN ${token}`, [235])
  }
  else {
    await conn.command('AUTH LOGIN', [334])
    await conn.command(Buffer.from(account.username, 'utf8').toString('base64'), [334])
    await conn.command(Buffer.from(account.password, 'utf8').toString('base64'), [235])
  }

  return conn
}

export async function verifySmtpAccount(account: MailAccountConfig, timeoutMs = 15_000): Promise<void> {
  const conn = await openSmtpConnection(account, timeoutMs)
  try {
    await conn.command('QUIT', [221]).catch(() => {})
  }
  finally {
    conn.close()
  }
}

export async function sendSmtpMessage(
  account: MailAccountConfig,
  request: SmtpSendRequest,
  timeoutMs = 25_000,
): Promise<SmtpSendResult> {
  const recipients = [...request.to, ...(request.cc ?? []), ...(request.bcc ?? [])]
    .map(addr => addr.trim())
    .filter(Boolean)
  if (recipients.length === 0)
    throw new Error('At least one recipient email address is required.')

  const fromEmail = request.fromAlias?.trim() || account.email
  const built = buildRfc5322Message({
    fromName: account.name,
    fromEmail,
    to: request.to,
    cc: request.cc,
    subject: request.subject,
    text: request.text,
    html: request.html,
    calendarIcs: request.calendarIcs,
    inReplyTo: request.inReplyTo,
    references: request.references,
    attachments: request.attachments,
  })

  const conn = await openSmtpConnection(account, timeoutMs)
  try {
    await conn.command(`MAIL FROM:<${fromEmail}>`, [250])
    for (const rcpt of recipients)
      await conn.command(`RCPT TO:<${rcpt}>`, [250, 251])
    await conn.command('DATA', [354])
    const stuffed = dotStuffSmtpBody(built.raw)
    conn.writeRaw(stuffed.endsWith('\r\n') ? `${stuffed}.\r\n` : `${stuffed}\r\n.\r\n`)
    const done = await conn.readResponse()
    if (done.code !== 250)
      throw new Error(`SMTP DATA rejected (${done.code}): ${done.lines.join(' | ')}`)
    await conn.command('QUIT', [221]).catch(() => {})
    return { messageId: built.messageId, raw: built.raw, accepted: recipients }
  }
  finally {
    conn.close()
  }
}
