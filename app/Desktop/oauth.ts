import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'

/**
 * OAuth2 / XOAUTH2 helper for Gmail & Microsoft 365/Outlook IMAP/SMTP accounts.
 * Generates RFC 7636 PKCE challenges, SASL XOAUTH2 wire tokens, and handles
 * refresh-token exchange without storing plaintext tokens on disk.
 */

export type OAuthMailProvider = 'gmail' | 'outlook'

export interface OAuthProviderSpec {
  authorizeUrl: string
  tokenUrl: string
  scopes: string[]
}

export const OAUTH_PROVIDER_SPECS: Readonly<Record<OAuthMailProvider, OAuthProviderSpec>> = {
  gmail: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['https://mail.google.com/', 'openid', 'email', 'profile'],
  },
  outlook: {
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scopes: [
      'offline_access',
      'openid',
      'email',
      'https://outlook.office.com/IMAP.AccessAsUser.All',
      'https://outlook.office.com/SMTP.Send',
    ],
  },
}

/** Build the base64 SASL XOAUTH2 payload (`user=<email>\x01auth=Bearer <token>\x01\x01`). */
export function buildXoauth2Token(username: string, accessToken: string): string {
  return Buffer.from(`user=${username}\x01auth=Bearer ${accessToken}\x01\x01`, 'utf8').toString('base64')
}

export function createPkcePair(): { verifier: string, challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
  return { verifier, challenge }
}

export function buildOAuthAuthorizeUrl(input: {
  provider: OAuthMailProvider
  clientId: string
  redirectUri: string
  state: string
  codeChallenge: string
  loginHint?: string
}): string {
  const spec = OAUTH_PROVIDER_SPECS[input.provider]
  const qs = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    scope: spec.scopes.join(' '),
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: 'S256',
    access_type: 'offline',
    prompt: 'consent',
    ...(input.loginHint ? { login_hint: input.loginHint } : {}),
  })
  return `${spec.authorizeUrl}?${qs.toString()}`
}

export async function refreshOAuthAccessToken(input: {
  provider: OAuthMailProvider
  clientId: string
  clientSecret?: string
  refreshToken: string
}): Promise<{ accessToken: string, expiresInSec: number, refreshToken?: string }> {
  const spec = OAUTH_PROVIDER_SPECS[input.provider]
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: input.clientId,
    refresh_token: input.refreshToken,
    ...(input.clientSecret ? { client_secret: input.clientSecret } : {}),
  })
  const res = await fetch(spec.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  })
  const raw: unknown = await res.json().catch(() => ({}))
  const data = (raw && typeof raw === 'object' ? raw : {}) as {
    access_token?: string
    expires_in?: number
    refresh_token?: string
    error?: string
    error_description?: string
  }
  if (!res.ok || !data.access_token)
    throw new Error(String(data.error_description || data.error || `OAuth refresh failed (${res.status})`))
  return {
    accessToken: String(data.access_token),
    expiresInSec: Number(data.expires_in || 3600),
    ...(data.refresh_token ? { refreshToken: String(data.refresh_token) } : {}),
  }
}

export function extractEmailFromIdToken(idToken: string): string | null {
  try {
    const parts = idToken.split('.')
    if (parts.length < 2)
      return null
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>
    const email = payload.email || payload.preferred_username || payload.upn
    return typeof email === 'string' && email.includes('@') ? email.trim() : null
  }
  catch {
    return null
  }
}

export async function exchangeOAuthAuthorizationCode(input: {
  provider: OAuthMailProvider
  clientId: string
  clientSecret?: string
  code: string
  codeVerifier: string
  redirectUri: string
}): Promise<{ accessToken: string, refreshToken?: string, expiresInSec: number, email?: string }> {
  const spec = OAUTH_PROVIDER_SPECS[input.provider]
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: input.clientId,
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
    ...(input.clientSecret ? { client_secret: input.clientSecret } : {}),
  })
  const res = await fetch(spec.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  })
  const raw: unknown = await res.json().catch(() => ({}))
  const data = (raw && typeof raw === 'object' ? raw : {}) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    id_token?: string
    error?: string
    error_description?: string
  }
  if (!res.ok || !data.access_token)
    throw new Error(String(data.error_description || data.error || `OAuth code exchange failed (${res.status})`))
  const email = data.id_token ? extractEmailFromIdToken(String(data.id_token)) : null
  return {
    accessToken: String(data.access_token),
    expiresInSec: Number(data.expires_in || 3600),
    ...(data.refresh_token ? { refreshToken: String(data.refresh_token) } : {}),
    ...(email ? { email } : {}),
  }
}
