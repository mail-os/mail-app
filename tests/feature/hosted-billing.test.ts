import { expect, test } from 'bun:test'
import { Auth } from '@stacksjs/auth'
import { authCookieName } from '@stacksjs/auth/cookie'
import { app } from '@stacksjs/config'
import type { FeatureTestResponse } from '@stacksjs/testing'
import { featureTest } from '@stacksjs/testing'
import { billingFixture, prepareBillingAccounts } from '../helpers/hosted-billing'

async function expectStatus(response: Promise<FeatureTestResponse>, status: number): Promise<void> {
  const result = await response
  expect(result.status, await result.text()).toBe(status)
}

test('authenticated hosted billing retries the same Stripe Checkout and scopes the portal to its owner', async () => {
  const origin = new URL(app.url.startsWith('http') ? app.url : `https://${app.url}`).origin

  interface FixtureSession {
    id: string
    livemode: false
    customer: string
    client_reference_id: string | null
    status: string
    url: string
    subscription?: { status: string }
  }

  const sessions = new Map<string, FixtureSession>()
  const checkoutRequests: Array<{ key: string, body: string }> = []
  const portalRequests: URLSearchParams[] = []
  const customerRequests: URLSearchParams[] = []
  let subscriptionStatus: string | undefined
  let loseFirstResponse = true
  const fixture = billingFixture(origin, async (request) => {
    const url = new URL(request.url)
    if (request.method === 'GET' && url.pathname === '/v1/subscriptions')
      return Response.json({ object: 'list', data: subscriptionStatus ? [{ status: subscriptionStatus }] : [], has_more: false })
    if (request.method === 'GET' && url.pathname.startsWith('/v1/prices/')) {
      const interval = url.pathname.endsWith('price_month') ? 'month' : 'year'
      return Response.json({ livemode: false, active: true, billing_scheme: 'per_unit', recurring: { usage_type: 'licensed', interval, interval_count: 1 } })
    }
    if (request.method === 'GET' && url.pathname.startsWith('/v1/checkout/sessions/')) {
      const session = [...sessions.values()].find(session => url.pathname.endsWith(session.id))
      return session ? Response.json(session) : new Response(null, { status: 404 })
    }
    const body = await request.text()
    const fields = new URLSearchParams(body)
    if (request.method === 'POST' && url.pathname === '/v1/customers') {
      customerRequests.push(fields)
      return Response.json({ livemode: false, id: 'cus_owner' })
    }
    if (request.method === 'POST' && url.pathname === '/v1/checkout/sessions') {
      const key = request.headers.get('idempotency-key') ?? ''
      checkoutRequests.push({ key, body })
      let session = sessions.get(key)
      if (!session) {
        const id = `cs_test_${sessions.size + 1}`
        session = { id, livemode: false, client_reference_id: fields.get('client_reference_id'), customer: fields.get('customer')!, status: 'open', url: `https://checkout.stripe.com/c/pay/${id}` }
        sessions.set(key, session)
      }
      if (loseFirstResponse) {
        loseFirstResponse = false
        return Response.json({ error: { type: 'api_error' } }, { status: 503 })
      }
      return Response.json(session)
    }
    if (request.method === 'POST' && url.pathname === '/v1/billing_portal/sessions') {
      portalRequests.push(fields)
      return Response.json({ livemode: false, customer: fields.get('customer'), url: 'https://billing.stripe.com/p/session/test_mail' })
    }
    return new Response(`Unexpected Stripe call: ${request.method} ${url.pathname}`, { status: 500 })
  }, {
    MAIL_HOSTED_BILLING_AUTOMATIC_TAX: 'true',
    MAIL_HOSTED_BILLING_PROMOTIONS: 'true',
  })

  try {
    await prepareBillingAccounts()
    const owner = await User.create({ name: 'Mail Owner', email: 'owner@example.test', password: 'fixture-password-1' })
    const other = await User.create({ name: 'Mail Other', email: 'other@example.test', password: 'fixture-password-2' })
    const missingVerification = await User.create({ name: 'Mail Unverified', email: 'unverified@example.test', password: 'fixture-password-3' })
    await db.unsafe('UPDATE users SET email_verified_at = ? WHERE id IN (?, ?)', [new Date().toISOString(), owner.id, other.id]).execute()
    const session = featureTest(origin).actingAs(owner).withHeaders({ Origin: origin })
    const stranger = featureTest(origin).actingAs(other).withHeaders({ Origin: origin })
    const monthly = { interval: 'monthly', seats: 3 }

    await expectStatus(featureTest(origin).get('/api/billing'), 401)
    await expectStatus(featureTest(origin).actingAs(missingVerification).get('/api/billing'), 403)
    await expectStatus(session.request('POST', '/api/billing/checkout', { body: monthly, headers: { Origin: 'https://elsewhere.example.test' } }), 403)
    await expectStatus(session.post('/api/billing/checkout', { ...monthly, seats: 21 }), 400)
    expect(customerRequests).toHaveLength(0)

    await expectStatus(session.post('/api/billing/checkout', monthly), 503)
    await expectStatus(session.post('/api/billing/checkout', { ...monthly, seats: 2 }), 409)
    const retry = await session.post('/api/billing/checkout', { ...monthly, customer: 'cus_stranger', price: 'price_wrong' })
    await retry.assertStatus(200).assertJson({ url: 'https://checkout.stripe.com/c/pay/cs_test_1' })
    expect(customerRequests).toHaveLength(1)
    expect(customerRequests[0]?.get('email')).toBe('owner@example.test')
    expect(checkoutRequests).toHaveLength(2)
    expect(checkoutRequests[0]).toEqual(checkoutRequests[1])
    expect(checkoutRequests[0]?.key).toMatch(/^mail-checkout:/)
    const checkout = new URLSearchParams(checkoutRequests[0]?.body)
    expect(checkout.get('customer')).toBe('cus_owner')
    expect(checkout.get('line_items[0][price]')).toBe('price_month')
    expect(checkout.get('line_items[0][quantity]')).toBe('3')
    expect(checkout.get('automatic_tax[enabled]')).toBe('true')
    expect(checkout.get('allow_promotion_codes')).toBe('true')
    expect(checkout.get('metadata[mail_billing_attempt]')).toBe(checkout.get('client_reference_id'))
    await (await session.post('/api/billing/checkout', monthly)).assertStatus(200).assertJson({ url: 'https://checkout.stripe.com/c/pay/cs_test_1' })
    expect(checkoutRequests).toHaveLength(2)

    const limited = await Auth.loginUsingId(Number(owner.id), { scopes: ['mail:read'] })
    await expectStatus(featureTest(origin).withHeaders({ Authorization: `Bearer ${limited!.token}`, Origin: origin }).post('/api/billing/portal'), 403)

    const login = await Auth.loginUsingId(Number(owner.id))
    const authCookie = `${authCookieName()}=${login!.token}`
    const cookieClient = featureTest(origin).withHeaders({ Cookie: authCookie, Origin: origin })
    const status = await cookieClient.get('/api/billing')
    await status.assertStatus(200).assertJson({ maxSeats: 20, hasBillingAccount: true })
    await expectStatus(cookieClient.post('/api/billing/portal'), 403)
    const csrfCookie = status.headers.getSetCookie().find(value => value.startsWith('X-CSRF-Token='))?.split(';')[0]
    expect(csrfCookie).toBeDefined()
    cookieClient.withHeaders({ Cookie: `${authCookie}; ${csrfCookie}`, 'X-CSRF-Token': decodeURIComponent(csrfCookie!.slice('X-CSRF-Token='.length)) })

    await expectStatus(stranger.post('/api/billing/portal', { customer: 'cus_owner' }), 409)
    await (await cookieClient.post('/api/billing/portal', { customer: 'cus_stranger' })).assertStatus(200).assertJson({ url: 'https://billing.stripe.com/p/session/test_mail' })
    expect(portalRequests).toHaveLength(1)
    expect(portalRequests[0]?.get('customer')).toBe('cus_owner')
    expect(portalRequests[0]?.get('configuration')).toBe('bpc_mail')

    const first = [...sessions.values()][0]!
    first.status = 'complete'
    await expectStatus(session.post('/api/billing/checkout', monthly), 409)
    subscriptionStatus = 'incomplete'
    first.subscription = { status: subscriptionStatus }
    await expectStatus(session.post('/api/billing/checkout', monthly), 409)
    subscriptionStatus = 'canceled'
    first.subscription.status = subscriptionStatus
    await (await session.post('/api/billing/checkout', { interval: 'annual', seats: 4 })).assertStatus(200).assertJson({ url: 'https://checkout.stripe.com/c/pay/cs_test_2' })
    const annual = new URLSearchParams(checkoutRequests[2]?.body)
    expect(annual.get('line_items[0][price]')).toBe('price_year')
    expect(annual.get('line_items[0][quantity]')).toBe('4')
  }
  finally {
    fixture.close()
  }
}, 30_000)
