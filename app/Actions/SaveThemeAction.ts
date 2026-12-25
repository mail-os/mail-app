import type { EnhancedRequest } from '@stacksjs/router'
import { isThemeId, themeCookie } from '../Support/web-theme'

function isSameOrigin(request: EnhancedRequest): boolean {
  const origin = request.headers.get('origin')
  if (!origin)
    return true
  try {
    const requestUrl = new URL(request.url)
    const proto = request.headers.get('x-forwarded-proto') || requestUrl.protocol.replace(':', '')
    const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || requestUrl.host
    return origin === `${proto}://${host}` || origin === requestUrl.origin
  }
  catch {
    return false
  }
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

  const proto = request.headers.get('x-forwarded-proto') || new URL(request.url).protocol.replace(':', '')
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
