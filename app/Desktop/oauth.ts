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
