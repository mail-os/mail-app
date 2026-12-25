import type { EnhancedRequest } from '@stacksjs/router'
import { isThemeId, themeCookie } from '../Support/web-theme'

function requestSchemeAndHost(request: EnhancedRequest): { proto: string, host: string } {
  const rawUrl = String(request.url || '')
  const match = rawUrl.match(/^(https?):\/\/([^/?#]+)/i)
  const proto = (request.headers.get('x-forwarded-proto') || match?.[1] || 'http').split(',', 1)[0]!.trim().toLowerCase()
  const host = (request.headers.get('x-forwarded-host') || request.headers.get('host') || match?.[2] || '').split(',', 1)[0]!.trim()
  return { proto, host }
}

function isSameOrigin(request: EnhancedRequest): boolean {
  const origin = request.headers.get('origin')
  if (!origin)
    return true
  const { proto, host } = requestSchemeAndHost(request)
  if (!host)
    return false
  return origin === `${proto}://${host}` || origin === `https://${host}` || origin === `http://${host}`
}

function safeReturnPath(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value.startsWith('/') && !value.startsWith('//') && !value.includes('\r') && !value.includes('\n'))
    return value
  return '/appearance'
}

/**
 * Persist a light or dark Rex theme cookie for Mail's web UI.
 *
 * Accepts both standard HTML form submissions (303 redirect back to the picker)
 * and JSON fetch requests (200 JSON), guarded by same-origin validation.
 */
export async function saveTheme(request: EnhancedRequest): Promise<Response> {
  if (!isSameOrigin(request))
    return Response.json({ message: 'Forbidden.' }, { status: 403, headers: { 'Cache-Control': 'no-store' } })

  const contentType = request.headers.get('content-type') || ''
  let scheme = ''
  let theme = ''
  let redirectTo = '/appearance'

  try {
    if (contentType.includes('application/json')) {
      const body = await request.clone().json() as Record<string, unknown>
      scheme = String(body.scheme ?? '')
      theme = String(body.theme ?? '')
      redirectTo = safeReturnPath(body.returnTo)
    }
    else {
      const form = await request.clone().formData()
      scheme = String(form.get('scheme') ?? '')
      theme = String(form.get('theme') ?? '')
      redirectTo = safeReturnPath(form.get('returnTo'))
    }
  }
  catch {
    return Response.json({ message: 'Invalid theme request.' }, { status: 400, headers: { 'Cache-Control': 'no-store' } })
  }

  if ((scheme !== 'light' && scheme !== 'dark') || !isThemeId(scheme, theme))
    return Response.json({ message: 'Unknown theme.' }, { status: 422, headers: { 'Cache-Control': 'no-store' } })

  const { proto } = requestSchemeAndHost(request)
  const cookie = themeCookie(scheme, theme, proto === 'https')

  if ((request.headers.get('accept') || '').includes('application/json') || contentType.includes('application/json')) {
    return Response.json(
      { ok: true, scheme, theme },
      {
        status: 200,
        headers: {
          'Cache-Control': 'no-store',
          'Set-Cookie': cookie,
        },
      },
    )
  }

  return new Response(null, {
    status: 303,
    headers: {
      'Location': redirectTo,
      'Set-Cookie': cookie,
      'Cache-Control': 'no-store',
    },
  })
}
