import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { app } from '@stacksjs/config'
import { stripe } from '@stacksjs/payments'
import { resetRateLimiters } from '@stacksjs/router'
import { featureTest } from '@stacksjs/testing'
import { synchronizePaidMailboxAccess } from '../../app/Billing/mailbox-access'
import { billingStore } from '../../app/Billing/store'
import { billingFixture, prepareBillingAccounts } from '../helpers/hosted-billing'

const native = process.env.MAIL_TEST_PAID_PROVISIONING_URL
const domain = 'hosted.example.test'
const path = '/api/billing/mailboxes'

test.skipIf(!native)('verified paid seats provision real Mail mailboxes and recover a lost reply', async () => {
  const sdk = process.env.MAIL_TEST_PAID_PROVISIONING_SDK
  const restoredNative = process.env.MAIL_TEST_PAID_RESTORED_PROVISIONING_URL
  const token = process.env.MAIL_TEST_PAID_PROVISIONING_TOKEN
  const webmail = process.env.MAIL_TEST_PAID_WEBMAIL_ORIGIN
  const certificate = process.env.MAIL_TEST_PAID_WEBMAIL_CA
  expect(native).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  expect(webmail).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/)
  if (!token || !certificate)
    throw new Error('Provide the private listener token and disposable Mail certificate.')
  const ca = await Bun.file(certificate).text()
  const signInOrigin = process.env.MAIL_TEST_PAID_SIGN_IN_ORIGIN
  const origin = signInOrigin ?? new URL(app.url.startsWith('http') ? app.url : `https://${app.url}`).origin
  const now = Math.floor(Date.now() / 1000)
  const secret = 'whsec_mail_paid_mailboxes_fixture'
  let paidThrough = now + 3600
  let paid = false
  let seats = 1
  let privateRequests = 0
  let privateWrites = 0
  let nativeTarget = native
  let loseReply = true
  const created = Promise.withResolvers<void>()
  const releaseReply = Promise.withResolvers<void>()
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      privateRequests++
      const url = new URL(request.url)
      const response = await fetch(`${nativeTarget}${url.pathname}${url.search}`, {
        method: request.method,
        headers: request.headers,
        body: request.body,
      })
      if (request.method === 'POST') {
        privateWrites++
        if (response.ok && loseReply) {
          loseReply = false
          created.resolve()
          await releaseReply.promise
          return new Response(null, { status: 503 })
        }
      }
      return response
    },
  })

  const fixture = billingFixture(origin, (request) => {
    const url = new URL(request.url)
    if (url.pathname === '/v1/subscriptions' && url.searchParams.get('customer') === 'cus_paid_mailboxes') {
      return Response.json({
        object: 'list', has_more: false, data: [{
          id: 'sub_mailboxes', customer: 'cus_paid_mailboxes', livemode: false, status: 'active',
          pending_update: null, latest_invoice: 'in_mailboxes',
          items: { has_more: false, data: [{ id: 'si_mailboxes', quantity: seats, price: { id: 'price_month' }, current_period_end: paidThrough }] },
        }],
      })
    }
    if (url.pathname === '/v1/invoices/in_mailboxes') {
      return Response.json({
        id: 'in_mailboxes', customer: 'cus_paid_mailboxes', livemode: false, status: paid ? 'paid' : 'open',
        parent: { subscription_details: { subscription: 'sub_mailboxes' } },
      })
    }
    if (url.pathname === '/v1/invoices/in_mailboxes/lines') {
      return Response.json({
        object: 'list', has_more: false, data: [{
          invoice: 'in_mailboxes', livemode: false, quantity: seats, amount: 1000, period: { start: now - 60, end: paidThrough },
          pricing: { price_details: { price: 'price_month' } },
          parent: { subscription_item_details: { subscription_item: 'si_mailboxes' } },
        }],
      })
    }
    return new Response('Unexpected Stripe request', { status: 500 })
  }, {
    STRIPE_WEBHOOK_SECRET: secret,
    MAIL_HOSTED_BILLING_GRACE_SECONDS: '60',
    MAIL_HOSTED_BILLING_READ_ONLY_SECONDS: '120',
    MAIL_HOSTED_PAID_MAILBOXES_ENABLED: 'true',
    MAIL_HOSTED_PAID_MAILBOX_DOMAIN: domain,
    MAIL_HOSTED_PAID_MAILBOX_QUOTA_BYTES: '1048576',
    MAIL_HOSTED_PAID_MAILBOX_SEND_RECIPIENTS_PER_DAY: '7',
    MAIL_PROVISIONING_URL: `http://127.0.0.1:${proxy.port}`,
    MAIL_PROVISIONING_TOKEN: token,
    MAIL_PROVISIONING_SDK_CANDIDATE: sdk ?? '',
    MAIL_WEBMAIL_ORIGIN: webmail!,
    MAIL_HOSTED_WEBMAIL_SIGN_IN_ENABLED: signInOrigin ? 'true' : 'false',
  })

  try {
    await prepareBillingAccounts()
    const owner = await User.create({ name: 'Mailbox Owner', email: 'buyer@example.test', password: 'fixture-account-password' })
    const other = await User.create({ name: 'Another Account', email: 'other-buyer@example.test', password: 'fixture-account-password' })
    const client = featureTest(origin)
    const password = crypto.randomUUID()
    const form = { name: 'paid-studio', password }

    await (await client.post(path, form)).assertStatus(401)
    await (await featureTest(origin).actingAs(other).post(path, form)).assertStatus(403)
    for (const user of [owner, other])
      await db.unsafe('UPDATE users SET email_verified_at = ? WHERE id = ?', [new Date().toISOString(), user.id]).execute()
    const buyerUser = (await User.find(owner.id))!
    const buyer = featureTest(origin).actingAs(buyerUser).withHeaders({ Origin: origin })
    const outsider = featureTest(origin).actingAs((await User.find(other.id))!).withHeaders({ Origin: origin })
    const account = buyerUser.uuid!
    const store = billingStore(fixture.path)
    const mailboxProvisioning = (availableSeats: number, readyMailboxes: string[] = []) => ({
      domain, availableSeats, signIn: `${webmail}/login`,
      ...(signInOrigin ? { webmailMailboxes: readyMailboxes } : {}),
    })
    store.reserveCustomer(account, buyerUser.email, now)
    store.bindCustomer(account, 'cus_paid_mailboxes')

    async function nativeAccess(name: string) {
      const mailbox = `${name}@${domain}`
      const ledger = new Database(fixture.path)
      let actor: string
      try {
        actor = ledger.query<{ id: string }, [string]>('SELECT id FROM billing_mailbox WHERE mailbox = ?').get(mailbox)!.id
      }
      finally {
        ledger.close()
      }
      const query = new URLSearchParams({ mailbox, actor })
      const response = await fetch(`${native}/provisioning/v1/mailbox?${query}`, { headers: { Authorization: `Bearer ${token}` } })
      expect(response.status).toBe(200)
      return await response.json() as { revision: number, access_window: { service_until: number, read_until: number } }
    }

    async function stripeEvent(id: string, type = 'invoice.paid') {
      const payload = JSON.stringify({ id, type, livemode: false, data: { object: { customer: 'cus_paid_mailboxes' } } })
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret })
      await (await client.request('POST', '/api/billing/stripe-events', {
        headers: { 'Stripe-Signature': signature }, body: payload,
      })).assertStatus(204)
    }

    await stripeEvent('evt_checkout_pending', 'checkout.session.completed')
    await (await buyer.post(path, form)).assertStatus(409)
    expect(privateRequests).toBe(0)
    paid = true
    await stripeEvent('evt_paid_mailboxes')
    expect(privateRequests).toBe(0)
    await (await buyer.post(path, { ...form, name: 'occupied' })).assertStatus(409)
    await (await buyer.get('/api/billing')).assertJson({ mailboxes: [], mailboxProvisioning: mailboxProvisioning(1) })

    const first = buyer.post(path, form)
    try {
      await Promise.race([
        created.promise,
        first.then(async response => { throw new Error(`Mailbox request completed before its native reply was held (${response.status}).`) }),
      ])
      await (await buyer.post(path, { name: 'another-seat', password })).assertStatus(409)
      await (await outsider.get('/api/billing')).assertJson({ mailboxes: [] })
    }
    finally {
      releaseReply.resolve()
    }
    await (await first).assertStatus(503)
    await (await buyer.get('/api/billing')).assertJson({
      mailboxes: [{ mailbox: `paid-studio@${domain}`, status: 'pending' }],
      mailboxProvisioning: mailboxProvisioning(0),
    })
    const writes = privateWrites
    await (await buyer.post(path, { ...form, password: 'a-different-retry-password' })).assertStatus(200).assertJson({
      mailbox: `paid-studio@${domain}`, reused: true,
    })
    expect(privateWrites).toBe(writes)
    if (restoredNative) {
      expect(restoredNative).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      resetRateLimiters()
      nativeTarget = restoredNative
      try {
        const requests = privateRequests
        const retry = await buyer.post(path, form)
        await retry.assertStatus(409).assertJson({ message: 'This mailbox needs recovery. Contact your Mail operator.' })
        expect(privateRequests).toBeGreaterThan(requests)
        expect(privateWrites).toBe(writes)
      }
      finally {
        nativeTarget = native
      }
      await (await buyer.post(path, form)).assertStatus(200).assertJson({ reused: true })
      expect(privateWrites).toBe(writes)
    }
    const initial = await nativeAccess('paid-studio')
    expect(initial.access_window).toEqual({ service_until: paidThrough + 60, read_until: paidThrough + 180 })

    const signIn = await fetch(`${webmail}/webmail/auth/login`, {
      method: 'POST',
      headers: { 'Origin': webmail, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: `paid-studio@${domain}`, password }),
      tls: { ca },
    })
    expect(signIn.status).toBe(200)

    if (signInOrigin) {
      const mailbox = `paid-studio@${domain}`
      const launchPath = path + '/sign-in'
      await (await client.post(launchPath, { mailbox })).assertStatus(401)
      await (await outsider.post(launchPath, { mailbox })).assertStatus(404)
      await (await buyer.withHeaders({ Origin: 'https://foreign.example.test' }).post(launchPath, { mailbox })).assertStatus(403)
      const blocked = new Database(fixture.path)
      try {
        blocked.run('UPDATE billing_mailbox SET retained_access = 1 WHERE mailbox = ?', [mailbox])
        await (await buyer.withHeaders({ Origin: origin }).post(launchPath, { mailbox })).assertStatus(404)
        blocked.run('UPDATE billing_mailbox SET retained_access = 0 WHERE mailbox = ?', [mailbox])
      }
      finally {
        blocked.close()
      }
      const launch = await (await buyer.withHeaders({ Origin: origin }).post(launchPath, { mailbox })).assertStatus(200)
      const { proof, exchange } = await launch.json() as { proof: string, exchange: string }
      expect(exchange).toBe(`${webmail}/webmail/auth/hosted`)
      const form = () => fetch(exchange, {
        method: 'POST', headers: { 'Origin': origin, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ proof }).toString(), redirect: 'manual', tls: { ca },
      })
      const cookieResponse = await form()
      expect(cookieResponse.status).toBe(303)
      const cookie = cookieResponse.headers.get('Set-Cookie')!.split(';')[0]
      const identity = await fetch(`${webmail}/webmail/auth/me`, { headers: { Cookie: cookie }, tls: { ca } })
      expect(await identity.json()).toMatchObject({ user: { username: mailbox } })
      expect((await form()).status).toBe(401)
    }

    paidThrough += 3600
    await stripeEvent('evt_renew_mailbox_access')
    expect(await synchronizePaidMailboxAccess()).toBe(0)
    const renewed = await nativeAccess('paid-studio')
    expect(renewed.revision).toBe(initial.revision + 1)
    expect(renewed.access_window).toEqual({ service_until: paidThrough + 60, read_until: paidThrough + 180 })
    const writesAfterRenewal = privateWrites
    expect(await synchronizePaidMailboxAccess()).toBe(0)
    expect(privateWrites).toBe(writesAfterRenewal)

    seats = 2
    await stripeEvent('evt_add_mailbox_seat')
    await (await buyer.post(path, { name: 'second-seat', password })).assertStatus(201)
    seats = 1
    paidThrough += 3600
    await stripeEvent('evt_remove_mailbox_seat')
    expect(await synchronizePaidMailboxAccess()).toBe(0)
    expect(await nativeAccess('paid-studio')).toEqual(renewed)
    await (await buyer.post(path, { name: 'third-seat', password })).assertStatus(409)
    await (await buyer.get('/api/billing')).assertJson({
      mailboxes: [{ mailbox: `paid-studio@${domain}`, status: 'ready' }, { mailbox: `second-seat@${domain}`, status: 'ready' }],
      mailboxProvisioning: mailboxProvisioning(0, [`paid-studio@${domain}`, `second-seat@${domain}`]),
    })
    const ledger = new Database(fixture.path)
    try {
      ledger.run('UPDATE billing_entitlement SET paid_through = ? WHERE account = ?', [now - 1, account])
      const mailboxData = ledger.query('SELECT * FROM billing_mailbox').all()
      expect(JSON.stringify(mailboxData)).not.toContain(password)
    }
    finally {
      ledger.close()
    }
    await (await buyer.post(path, { name: 'expired-seat', password })).assertStatus(409)
  }
  finally {
    releaseReply.resolve()
    proxy.stop(true)
    fixture.close()
  }
}, 45_000)
