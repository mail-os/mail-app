import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { deleteSecret, readSecret, saveSecret } from './keychain'

export type MailProvider = 'gmail' | 'icloud' | 'fastmail' | 'outlook' | 'yahoo' | 'custom'
export type AccountWorkspace = 'work' | 'personal' | 'other'

export interface MailAccountConfig {
  id: string
  prefix: string
  label: string
  name: string
  email: string
  username: string
  password: string
  authMode?: 'password' | 'xoauth2'
  oauthClientId?: string
  oauthRefreshToken?: string
  oauthExpiresAtMs?: number
  provider: MailProvider
  imapHost?: string
  imapPort?: number
  imapTls?: boolean
  smtpHost?: string
  smtpPort?: number
  smtpSecure?: boolean
  sendOnly: boolean
  color: string
  source: 'env' | 'local'
}

export interface PublicMailAccount {
  id: string
  label: string
  name: string
  email: string
  username: string
  authMode: 'password' | 'xoauth2'
  provider: MailProvider
  imapHost?: string
  imapPort?: number
  smtpHost?: string
  smtpPort?: number
  sendOnly: boolean
  color: string
  source: 'env' | 'local'
  hasPassword: boolean
}

interface ProviderPreset {
  imapHost: string
  imapPort: number
  smtpHost: string
  smtpPort: number
  smtpSecure: boolean
  label: string
  color: string
}

const PROVIDER_PRESETS: Record<Exclude<MailProvider, 'custom'>, ProviderPreset> = {
  gmail: {
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpSecure: true,
    label: 'Gmail',
    color: '#d93025',
  },
  icloud: {
    imapHost: 'imap.mail.me.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.me.com',
    smtpPort: 587,
    smtpSecure: false,
    label: 'iCloud Mail',
    color: '#007aff',
  },
  fastmail: {
    imapHost: 'imap.fastmail.com',
    imapPort: 993,
    smtpHost: 'smtp.fastmail.com',
    smtpPort: 465,
    smtpSecure: true,
    label: 'Fastmail',
    color: '#2b6cb0',
  },
  outlook: {
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
    smtpSecure: false,
    label: 'Outlook',
    color: '#0078d4',
  },
  yahoo: {
    imapHost: 'imap.mail.yahoo.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.yahoo.com',
    smtpPort: 465,
    smtpSecure: true,
    label: 'Yahoo Mail',
    color: '#6001d2',
  },
}

const CUSTOM_COLORS = ['#075bb6', '#7c3aed', '#0d9488', '#d97706', '#dc2626', '#2563eb']

const KNOWN_SUFFIXES = [
  'EMAIL',
  'USERNAME',
  'PASSWORD',
  'NAME',
  'LABEL',
  'PROVIDER',
  'IMAP_HOST',
  'IMAP_PORT',
  'IMAP_TLS',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'COLOR',
] as const

type FieldSuffix = typeof KNOWN_SUFFIXES[number]

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === '\'' && last === '\''))
      return trimmed.slice(1, -1)
  }
  return trimmed
}

function normalizeProvider(raw: string | undefined, email: string): MailProvider {
  const value = (raw || '').trim().toLowerCase()
  if (value === 'gmail' || value === 'google')
    return 'gmail'
  if (value === 'icloud' || value === 'apple')
    return 'icloud'
  if (value === 'fastmail')
    return 'fastmail'
  if (value === 'outlook' || value === 'office365' || value === 'microsoft')
    return 'outlook'
  if (value === 'yahoo')
    return 'yahoo'
  const domain = email.split('@')[1]?.toLowerCase() ?? ''
  if (domain === 'gmail.com' || domain === 'googlemail.com')
    return 'gmail'
  if (domain === 'icloud.com' || domain === 'me.com' || domain === 'mac.com')
    return 'icloud'
  return 'custom'
}

function parsePort(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt((raw || '').trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback
}

function titleCase(value: string): string {
  return value
    .toLowerCase()
    .split(/[_-]+/)
    .filter(Boolean)
    .map(part => part[0]!.toUpperCase() + part.slice(1))
    .join(' ')
}

function normalizeAppPassword(provider: MailProvider, password: string): string {
  if (provider === 'gmail' || provider === 'icloud')
    return password.replace(/\s+/g, '')
  return password
}

/**
 * Parse `~/.config/mail-accounts.env` style env content into structured accounts.
 * Groups keys by uppercase prefix (e.g. `STACKS_*`, `GOOGLE_*`, `REVEAL_NOREPLY_*`).
 */
export function parseMailAccountsEnv(content: string): MailAccountConfig[] {
  const groups = new Map<string, Partial<Record<FieldSuffix, string>>>()
  const order: string[] = []

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#'))
      continue
    const clean = line.startsWith('export ') ? line.slice(7).trim() : line
    const eq = clean.indexOf('=')
    if (eq <= 0)
      continue
    const key = clean.slice(0, eq).trim()
    const val = unquoteEnvValue(clean.slice(eq + 1))

    // Match the longest known suffix so `REVEAL_NOREPLY_SMTP_HOST` resolves to
    // prefix `REVEAL_NOREPLY` + suffix `SMTP_HOST`.
    let matchedSuffix: FieldSuffix | null = null
    let prefix = ''
    for (const suffix of [...KNOWN_SUFFIXES].sort((a, b) => b.length - a.length)) {
      if (key.endsWith(`_${suffix}`) && key.length > suffix.length + 1) {
        matchedSuffix = suffix
        prefix = key.slice(0, -(suffix.length + 1))
        break
      }
    }
    if (!matchedSuffix || !prefix)
      continue

    if (!groups.has(prefix)) {
      groups.set(prefix, {})
      order.push(prefix)
    }
    groups.get(prefix)![matchedSuffix] = val
  }

  const accounts: MailAccountConfig[] = []
  let colorCursor = 0

  for (const prefix of order) {
    const fields = groups.get(prefix)!
    const email = (fields.EMAIL || (fields.USERNAME?.includes('@') ? fields.USERNAME : '') || '').trim()
    const username = (fields.USERNAME || email).trim()
    if (!email && !username)
      continue

    const provider = normalizeProvider(fields.PROVIDER, email)
    const preset = provider !== 'custom' ? PROVIDER_PRESETS[provider] : null
    const rawPassword = fields.PASSWORD || ''
    const password = normalizeAppPassword(provider, rawPassword)

    const imapHost = (fields.IMAP_HOST || preset?.imapHost || '').trim() || undefined
    const imapPort = imapHost ? parsePort(fields.IMAP_PORT, preset?.imapPort ?? 993) : undefined
    const smtpHost = (fields.SMTP_HOST || preset?.smtpHost || '').trim() || undefined
    const smtpPort = smtpHost ? parsePort(fields.SMTP_PORT, preset?.smtpPort ?? 465) : undefined
    const smtpSecure = fields.SMTP_SECURE
      ? fields.SMTP_SECURE.toLowerCase() !== 'false'
      : (preset ? preset.smtpSecure : smtpPort === 465)

    const sendOnly = !imapHost && Boolean(smtpHost)
    const domainLabel = email.includes('@') ? email.split('@')[1]! : prefix
    const label = (fields.LABEL || (preset ? preset.label : (prefix === 'STACKS' ? 'Stacks' : titleCase(prefix))) || domainLabel).trim()
    const color = fields.COLOR || preset?.color || CUSTOM_COLORS[colorCursor++ % CUSTOM_COLORS.length]!

    accounts.push({
      id: prefix.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      prefix,
      label,
      name: (fields.NAME || 'Chris Breuer').trim(),
      email: email || username,
      username,
      password,
      provider,
      imapHost,
      imapPort,
      imapTls: fields.IMAP_TLS ? fields.IMAP_TLS.toLowerCase() !== 'false' : true,
      smtpHost,
      smtpPort,
      smtpSecure,
      sendOnly,
      color,
      source: 'env',
    })
  }

  return accounts
}

export function defaultMailAccountsEnvPath(home = homedir()): string {
  return join(home, '.config', 'mail-accounts.env')
}

export function defaultLocalAccountsPath(dataDir: string): string {
  return join(dataDir, 'accounts.json')
}

export function loadDiscoveredAccounts(options: {
  envPath?: string
  dataDir?: string
} = {}): MailAccountConfig[] {
  const envPath = options.envPath ?? defaultMailAccountsEnvPath()
  const discovered: MailAccountConfig[] = []
  const seen = new Set<string>()

  if (existsSync(envPath)) {
    try {
      const content = readFileSync(envPath, 'utf8')
      for (const account of parseMailAccountsEnv(content)) {
        if (!seen.has(account.id)) {
          seen.add(account.id)
          discovered.push(account)
        }
      }
    }
    catch {}
  }

  if (options.dataDir) {
    const localPath = defaultLocalAccountsPath(options.dataDir)
    if (existsSync(localPath)) {
      try {
        const raw = JSON.parse(readFileSync(localPath, 'utf8'))
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (!item || typeof item !== 'object' || !item.email)
              continue
            const id = String(item.id || item.email).toLowerCase().replace(/[^a-z0-9]+/g, '-')
            if (seen.has(id))
              continue
            seen.add(id)
            const provider = normalizeProvider(item.provider, String(item.email))
            const preset = provider !== 'custom' ? PROVIDER_PRESETS[provider] : null
            const imapHost = String(item.imapHost || preset?.imapHost || '').trim() || undefined
            const smtpHost = String(item.smtpHost || preset?.smtpHost || '').trim() || undefined
            const smtpPort = smtpHost ? parsePort(String(item.smtpPort ?? ''), preset?.smtpPort ?? 465) : undefined
            const storedPass = readSecret(id, String(item.passwordSealed || item.password || ''))
            const authMode: 'password' | 'xoauth2' = item.authMode === 'xoauth2' ? 'xoauth2' : 'password'
            const oauthRefreshToken = authMode === 'xoauth2'
              ? readSecret(`${id}:oauth-refresh`, String(item.oauthRefreshSealed || ''))
              : ''
            discovered.push({
              id,
              prefix: id.toUpperCase(),
              label: String(item.label || preset?.label || item.email),
              name: String(item.name || item.label || item.email),
              email: String(item.email).trim(),
              username: String(item.username || item.email).trim(),
              password: authMode === 'xoauth2' ? storedPass : normalizeAppPassword(provider, storedPass),
              authMode,
              ...(item.oauthClientId ? { oauthClientId: String(item.oauthClientId) } : {}),
              ...(oauthRefreshToken ? { oauthRefreshToken } : {}),
              ...(item.oauthExpiresAtMs ? { oauthExpiresAtMs: Number(item.oauthExpiresAtMs) } : {}),
              provider,
              imapHost,
              imapPort: imapHost ? parsePort(String(item.imapPort ?? ''), preset?.imapPort ?? 993) : undefined,
              imapTls: item.imapTls !== false,
              smtpHost,
              smtpPort,
              smtpSecure: typeof item.smtpSecure === 'boolean' ? item.smtpSecure : smtpPort === 465,
              sendOnly: !imapHost && Boolean(smtpHost),
              color: String(item.color || preset?.color || CUSTOM_COLORS[0]),
              source: 'local',
            })
          }
        }
      }
      catch {}
    }
  }

  return discovered
}

export function saveLocalAccount(dataDir: string, input: {
  label?: string
  name?: string
  email: string
  username?: string
  password: string
  authMode?: 'password' | 'xoauth2'
  oauthClientId?: string
  oauthRefreshToken?: string
  oauthExpiresAtMs?: number
  provider?: MailProvider
  imapHost?: string
  imapPort?: number
  smtpHost?: string
  smtpPort?: number
  smtpSecure?: boolean
  color?: string
}): MailAccountConfig {
  const localPath = defaultLocalAccountsPath(dataDir)
  mkdirSync(dirname(localPath), { recursive: true })
  const existing: Record<string, unknown>[] = existsSync(localPath)
    ? (() => {
        try {
          const parsed = JSON.parse(readFileSync(localPath, 'utf8'))
          return Array.isArray(parsed) ? parsed : []
        }
        catch {
          return []
        }
      })()
    : []

  const email = input.email.trim()
  const id = `local-${email.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
  const provider = normalizeProvider(input.provider, email)
  const preset = provider !== 'custom' ? PROVIDER_PRESETS[provider] : null
  const imapHost = (input.imapHost || preset?.imapHost || '').trim() || undefined
  const imapPort = imapHost ? (input.imapPort || preset?.imapPort || 993) : undefined
  const smtpHost = (input.smtpHost || preset?.smtpHost || '').trim() || undefined
  const smtpPort = smtpHost ? (input.smtpPort || preset?.smtpPort || 465) : undefined
  const smtpSecure = typeof input.smtpSecure === 'boolean' ? input.smtpSecure : (preset ? preset.smtpSecure : smtpPort === 465)

  const authMode: 'password' | 'xoauth2' = input.authMode === 'xoauth2' ? 'xoauth2' : 'password'
  const normalizedPassword = authMode === 'xoauth2' ? input.password.trim() : normalizeAppPassword(provider, input.password)
  const storedSecret = saveSecret(id, normalizedPassword)
  const storedRefresh = input.oauthRefreshToken ? saveSecret(`${id}:oauth-refresh`, input.oauthRefreshToken.trim()) : null
  const record: MailAccountConfig = {
    id,
    prefix: id.toUpperCase(),
    label: (input.label || preset?.label || email.split('@')[1] || email).trim(),
    name: (input.name || input.label || email).trim(),
    email,
    username: (input.username || email).trim(),
    password: normalizedPassword,
    authMode,
    ...(input.oauthClientId ? { oauthClientId: input.oauthClientId.trim() } : {}),
    ...(input.oauthRefreshToken ? { oauthRefreshToken: input.oauthRefreshToken.trim() } : {}),
    ...(input.oauthExpiresAtMs ? { oauthExpiresAtMs: input.oauthExpiresAtMs } : {}),
    provider,
    imapHost,
    imapPort,
    imapTls: true,
    smtpHost,
    smtpPort,
    smtpSecure,
    sendOnly: !imapHost && Boolean(smtpHost),
    color: input.color || preset?.color || CUSTOM_COLORS[existing.length % CUSTOM_COLORS.length]!,
    source: 'local',
  }

  // Never persist raw plaintext passwords or OAuth tokens to disk; keep in macOS Keychain or AAD-sealed ciphertext.
  const diskRecord = {
    ...record,
    password: '',
    oauthRefreshToken: undefined,
    ...(storedSecret.sealed ? { passwordSealed: storedSecret.sealed } : {}),
    ...(storedRefresh?.sealed ? { oauthRefreshSealed: storedRefresh.sealed } : {}),
    secretStorage: storedSecret.storage,
  }
  const next: unknown[] = existing.filter(item => String(item.id) !== id)
  next.push(diskRecord)
  writeFileSync(localPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(localPath, 0o600)
  }
  catch {}
  return record
}

export function updateAccountOAuthToken(dataDir: string, id: string, patch: {
  accessToken: string
  refreshToken?: string
  expiresAtMs: number
}): boolean {
  const localPath = defaultLocalAccountsPath(dataDir)
  if (!existsSync(localPath))
    return false
  try {
    const parsed = JSON.parse(readFileSync(localPath, 'utf8'))
    if (!Array.isArray(parsed))
      return false
    let updated = false
    const next = parsed.map((item: any) => {
      if (String(item?.id) !== id)
        return item
      updated = true
      const storedAccess = saveSecret(id, patch.accessToken.trim())
      const storedRefresh = patch.refreshToken ? saveSecret(`${id}:oauth-refresh`, patch.refreshToken.trim()) : null
      return {
        ...item,
        password: '',
        oauthRefreshToken: undefined,
        oauthExpiresAtMs: patch.expiresAtMs,
        ...(storedAccess.sealed ? { passwordSealed: storedAccess.sealed } : { passwordSealed: undefined }),
        ...(storedRefresh ? (storedRefresh.sealed ? { oauthRefreshSealed: storedRefresh.sealed } : { oauthRefreshSealed: undefined }) : {}),
      }
    })
    if (!updated)
      return false
    writeFileSync(localPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    return true
  }
  catch {
    return false
  }
}

export function removeLocalAccount(dataDir: string, id: string): boolean {
  const localPath = defaultLocalAccountsPath(dataDir)
  if (!existsSync(localPath))
    return false
  try {
    const parsed = JSON.parse(readFileSync(localPath, 'utf8'))
    if (!Array.isArray(parsed))
      return false
    const next = parsed.filter((item: any) => String(item?.id) !== id)
    if (next.length === parsed.length)
      return false
    deleteSecret(id)
    deleteSecret(`${id}:oauth-refresh`)
    writeFileSync(localPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    return true
  }
  catch {
    return false
  }
}

/** Never expose raw passwords or OAuth tokens over the loopback desktop API. */
export function toPublicAccount(account: MailAccountConfig): PublicMailAccount {
  return {
    id: account.id,
    label: account.label,
    name: account.name,
    email: account.email,
    username: account.username,
    authMode: account.authMode === 'xoauth2' ? 'xoauth2' : 'password',
    provider: account.provider,
    imapHost: account.imapHost,
    imapPort: account.imapPort,
    smtpHost: account.smtpHost,
    smtpPort: account.smtpPort,
    sendOnly: account.sendOnly,
    color: account.color,
    source: account.source,
    hasPassword: account.password.length > 0,
  }
}
