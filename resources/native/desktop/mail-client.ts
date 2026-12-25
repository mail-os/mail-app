import { readCraftStorage, writeCraftStorage } from '../desktop-sync'

export const DEFAULT_MAIL_ORIGIN = 'https://mail.stacksjs.com'
const ORIGIN_STORAGE_KEY = 'mail.native.origin.v1'
const WEBMAIL_STORAGE_KEY = 'mail.native.webmail.v1'

export interface MailHealthSnapshot {
  ok: boolean
  checkedAt: string
  origin: string
  statusText: string
  signupEnabled: boolean
  billingEnabled: boolean
  domainsEnabled: boolean
  error?: string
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

export async function fetchMailHealth(origin: string): Promise<MailHealthSnapshot> {
  const base = normalizeOrigin(origin)
  const checkedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  try {
    const res = await fetch(`${base}/api/operations/health`, {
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
        error: `Health endpoint returned ${res.status}.`,
      }
    }
    const data = await res.json() as Record<string, any>
    return {
      ok: data.ok !== false,
      checkedAt,
      origin: base,
      statusText: data.ok !== false ? 'Healthy' : 'Degraded',
      signupEnabled: Boolean(data.signup?.configured),
      billingEnabled: Boolean(data.billing?.configured),
      domainsEnabled: Boolean(data.domains?.configured),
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
