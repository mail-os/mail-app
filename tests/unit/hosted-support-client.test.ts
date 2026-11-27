import { expect, test } from 'bun:test'
import { openAccountSupport } from '../../resources/support/client'

const project = { project: 'mail-fixture', endpoint: 'https://hq.support', loaderUrl: 'https://hq.support/support.js' }

test.each([503, 200])('account support reports unavailable configuration and permits retry after HTTP %i', async (status) => {
  const notices: string[] = []
  const requests: string[] = []
  let available = false
  const mount = openAccountSupport(project, {} as HTMLElement, {} as HTMLElement, {
    getCsrfToken: () => 'fixture-token',
    unavailable: () => notices.push('unavailable'),
    signInRequired: () => notices.push('sign-in'),
    async fetch(path) {
      requests.push(path)
      if (path === '/api/support/config') {
        return available
          ? Response.json({ ...project, enabled: true, sessionEndpoint: '/api/support/session' })
          : Response.json({ enabled: false }, { status })
      }
      expect(path).toBe('/api/support/session')
      return new Response(null, { status: 401 })
    },
  })

  try {
    await mount.refresh()
    expect(notices).toEqual(['unavailable'])
    expect(requests).toEqual(['/api/support/config'])

    available = true
    await mount.refresh()
    expect(notices).toEqual(['unavailable', 'sign-in'])
    expect(requests).toEqual(['/api/support/config', '/api/support/config', '/api/support/session'])
  }
  finally {
    mount.shutdown()
  }
})
