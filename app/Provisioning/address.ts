export const hostedDomainPattern = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/

export function hostedOrigin(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash)
      return
    if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
      return url.origin
  }
  catch {}
}

export function hostedWebmailExchange(origin: string, inbox: string | undefined): string | undefined {
  if (process.env.MAIL_HOSTED_WEBMAIL_SIGN_IN_ENABLED === 'true' && origin.startsWith('https://') && inbox?.startsWith('https://'))
    return `${inbox}/webmail/auth/hosted`
}

const reservedNames = new Set(['abuse', 'admin', 'hostmaster', 'mailer-daemon', 'postmaster', 'root', 'security', 'support'])

export function hostedMailboxName(value: unknown): string | undefined {
  if (typeof value !== 'string')
    return
  const name = value.trim().toLowerCase()
  if (/^[a-z0-9][a-z0-9._-]{0,30}[a-z0-9]$/.test(name) && !name.includes('..') && !reservedNames.has(name))
    return name
}

export function hostedMailboxPassword(value: unknown): value is string {
  if (typeof value !== 'string')
    return false
  const bytes = Buffer.byteLength(value, 'utf8')
  return bytes >= 12 && bytes <= 1024
}
