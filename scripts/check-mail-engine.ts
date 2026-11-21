import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getBinaryPath } from '@stacksjs/mail'

const mailbox = 'mail-app@example.test'
const password = randomBytes(18).toString('hex')
const subject = 'Mail app compatibility check'
const binary = getBinaryPath()
if (!binary)
  throw new Error('The pinned Mail SDK has no binary for this platform.')

const work = await mkdtemp(join(tmpdir(), 'mail-app-check-'))
const sockets = Array.from({ length: 3 }, () => Bun.listen({
  hostname: '127.0.0.1',
  port: 0,
  socket: { data() {} },
}))
const [smtp, webmail, submission] = sockets.map(socket => socket.port)
const origin = `http://127.0.0.1:${webmail}`
const env = {
  PATH: process.env.PATH,
  SMTP_DB_PATH: join(work, 'smtp.db'),
  SMTP_HOSTNAME: 'mail.example.test',
  SMTP_LOCAL_DOMAINS: 'example.test',
  SMTP_ANTISPAM_CHECK: 'false',
  SMTP_SPAM_FILTER: 'false',
  SMTP_ENABLE_WEBMAIL: 'true',
  SMTP_WEBMAIL_PORT: String(webmail),
  SMTP_WEBMAIL_TLS: 'false',
  SMTP_WEBMAIL_SECURE_COOKIES: 'false',
  IMAP_ENABLED: 'false',
  CALDAV_ENABLED: 'false',
  SUBMISSION_PORT: String(submission),
}

function accepted(response: Response, operation: string): Response {
  if (!response.ok)
    throw new Error(`${operation} returned HTTP ${response.status}.`)
  return response
}

let daemon: ReturnType<typeof Bun.spawn> | undefined
try {
  const added = Bun.spawnSync([binary, 'user:local', 'create', mailbox, password, mailbox], {
    cwd: work,
    env,
    stdout: 'ignore',
    stderr: 'ignore',
  })
  if (!added.success)
    throw new Error('The Mail binary could not create the temporary test mailbox.')

  for (const socket of sockets)
    socket.stop()
  daemon = Bun.spawn([binary, 'serve', '--host', '127.0.0.1', '--port', String(smtp), '--disable-tls', '--enable-auth'], {
    cwd: work,
    env,
    stdout: 'ignore',
    stderr: 'inherit',
  })

  let listening = false
  for (let attempt = 0; attempt < 50 && daemon.exitCode === null; attempt++) {
    const response = await fetch(`${origin}/login`, { signal: AbortSignal.timeout(500) }).catch(() => null)
    if (response?.ok) {
      await response.body?.cancel()
      listening = true
      break
    }
    await Bun.sleep(100)
  }
  if (!listening)
    throw new Error('The pinned Mail binary did not start native webmail.')

  const login = accepted(await fetch(`${origin}/webmail/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ username: mailbox, password }),
    signal: AbortSignal.timeout(5_000),
  }), 'Webmail sign-in')
  const cookie = login.headers.get('set-cookie')?.split(';', 1)[0]
  if (!cookie)
    throw new Error('The webmail sign-in returned no session cookie.')

  const headers = { 'Content-Type': 'application/json', 'Origin': origin, 'Cookie': cookie, 'X-Webmail-Account': encodeURIComponent(mailbox) }
  const sent = accepted(await fetch(`${origin}/webmail/api/compose`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ to: [mailbox], subject, text: 'Loopback delivery through the published Mail binary.' }),
    signal: AbortSignal.timeout(5_000),
  }), 'Loopback send')
  const delivery = await sent.json() as { delivered?: number }
  if (delivery.delivered !== 1)
    throw new Error('Mail did not deliver the test message to the local recipient.')
  for (const folder of ['INBOX', 'Sent']) {
    const list = accepted(await fetch(`${origin}/webmail/api/messages?folder=${folder}`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    }), `Read ${folder}`)
    const { items } = await list.json() as { items?: { subject?: string }[] }
    if (!items?.some(item => item.subject === subject))
      throw new Error(`The test message did not appear in ${folder}.`)
  }
  console.info('Pinned Mail binary passed sign-in, local delivery, and Inbox/Sent verification.')
}
finally {
  for (const socket of sockets)
    socket.stop()
  if (daemon && daemon.exitCode === null) {
    daemon.kill()
    await Promise.race([daemon.exited, Bun.sleep(2_000)])
    if (daemon.exitCode === null) {
      daemon.kill('SIGKILL')
      await daemon.exited
    }
  }
  await rm(work, { recursive: true, force: true })
}
