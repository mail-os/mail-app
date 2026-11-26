import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { app } from '@stacksjs/config'
import { stripe } from '@stacksjs/payments'
import { schedule } from '@stacksjs/scheduler'
import type { FeatureTestResponse } from '@stacksjs/testing'
import { featureTest } from '@stacksjs/testing'
import { retryPendingBillingEvents } from '../../app/Billing/reconciliation'
import { BillingStore, billingStore } from '../../app/Billing/store'
import { productActivationReport } from '../../scripts/report-product-activation'
import configureScheduler from '../../app/Scheduler'
import { billingFixture, prepareBillingAccounts } from '../helpers/hosted-billing'

async function expectStatus(request: Promise<FeatureTestResponse>, status: number): Promise<void> {
  const response = await request
  expect(response.status, await response.text()).toBe(status)
}

test('signed billing events reconcile paid capacity from Stripe and preserve it during failures', async () => {
  const origin = new URL(app.url.startsWith('http') ? app.url : `https://${app.url}`).origin
  const secret = 'whsec_mail_entitlement_fixture'

  const now = Math.floor(Date.now() / 1000)
  let periodEnd = now + 3600
  let seats = 3
  let paidInvoice = false
  let checkoutAttempt = 'unrelated'
  let billingReason = 'subscription_create'
  let subscriptionStatus = 'incomplete'
  let lineQuantity = 3
  let requests = 0
  let outage = false
  let holdLines: { reached: PromiseWithResolvers<void>, release: PromiseWithResolvers<void> } | undefined
  const fixture = billingFixture(origin, async (request) => {
    requests++
    if (outage)
      return Response.json({ error: { type: 'api_error' } }, { status: 503 })
    const url = new URL(request.url)
    if (url.pathname === '/v1/subscriptions' && url.searchParams.get('customer') === 'cus_entitlements') {
      return Response.json({
        object: 'list',
        has_more: false,
        data: [{
          id: 'sub_mail', customer: 'cus_entitlements', livemode: false, status: subscriptionStatus,
          pending_update: null, latest_invoice: 'in_mail',
          items: { has_more: false, data: [{ id: 'si_mail', quantity: seats, price: { id: 'price_month' }, current_period_end: periodEnd }] },
        }],
      })
    }
    if (url.pathname === '/v1/invoices/in_mail') {
      return Response.json({
        id: 'in_mail', customer: 'cus_entitlements', livemode: false, status: paidInvoice ? 'paid' : 'open',
        billing_reason: billingReason,
        parent: { subscription_details: { subscription: 'sub_mail', metadata: { mail_billing_attempt: checkoutAttempt } } },
      })
    }
    if (url.pathname === '/v1/invoices/in_mail/lines') {
      const response = Response.json({
        object: 'list', has_more: false, data: [{
          invoice: 'in_mail', livemode: false, quantity: lineQuantity, amount: 1000,
          period: { start: now - 60, end: periodEnd },
          pricing: { price_details: { price: 'price_month' } },
          parent: { subscription_item_details: { subscription_item: 'si_mail' } },
        }],
      })
      const hold = holdLines
      if (hold) {
        holdLines = undefined
        hold.reached.resolve()
        await hold.release.promise
      }
      return response
    }
    return new Response(`Unexpected Stripe call: ${url.pathname}`, { status: 500 })
  }, {
    STRIPE_WEBHOOK_SECRET: secret,
    MAIL_HOSTED_BILLING_GRACE_SECONDS: '600',
    MAIL_HOSTED_BILLING_READ_ONLY_SECONDS: '1200',
  })

  try {
    await prepareBillingAccounts()
    const owner = await User.create({ name: 'Entitlement Owner', email: 'entitlement@example.test', password: 'fixture-password-1' })
    await db.unsafe('UPDATE users SET email_verified_at = ? WHERE id = ?', [new Date().toISOString(), owner.id]).execute()
    const account = (await User.find(owner.id))!.uuid!
    const legacyLedger = new Database(fixture.path)
    try {
      legacyLedger.exec(`
        CREATE TABLE billing_event (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          customer TEXT NOT NULL,
          received_at INTEGER NOT NULL,
          processed_at INTEGER
        );
      `)
      legacyLedger.run('INSERT INTO billing_event VALUES (?, ?, ?, ?, ?)', ['evt_recorded', 'invoice.paid', 'cus_entitlements', now, now])
    }
    finally {
      legacyLedger.close()
    }
    const store = billingStore(fixture.path)
    store.reserveCustomer(account, 'entitlement@example.test', now)
    store.bindCustomer(account, 'cus_entitlements')
    const checkout = store.reserveCheckout(account, null, { mode: 'subscription' }, now)!
    const report = () => productActivationReport(new Date(now * 1000).toISOString().slice(0, 10),
      new Date((now + 86400) * 1000).toISOString().slice(0, 10)).totals.paid_checkout_verified

    const client = featureTest(origin)
    const authenticated = featureTest(origin).actingAs(owner)
    async function event(id: string, type: string, options: { valid?: boolean, live?: boolean, customer?: string, created?: number } = {}) {
      const payload = JSON.stringify({
        id, type, created: options.created ?? now, livemode: options.live ?? false,
        data: { object: { customer: options.customer ?? 'cus_entitlements', status: 'active', quantity: 19 } },
      }, null, 2)
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret })
      return client.request('POST', '/api/billing/stripe-events', {
        headers: { 'Stripe-Signature': signature },
        body: options.valid === false ? payload + ' ' : payload,
      })
    }

    await expectStatus(event('evt_tampered', 'invoice.paid', { valid: false }), 400)
    await expectStatus(event('evt_live', 'invoice.paid', { live: true }), 400)
    await expectStatus(event('evt_foreign', 'invoice.paid', { customer: 'cus_other' }), 204)
    await expectStatus(event('evt_recorded', 'invoice.paid'), 204)
    expect(requests).toBe(0)
    await expectStatus(event('evt_checkout', 'checkout.session.completed'), 204)
    await (await authenticated.get('/api/billing')).assertStatus(200).assertJson({ access: 'none', paidSeats: 0 })

    subscriptionStatus = 'active'
    await expectStatus(event('evt_open_invoice', 'customer.subscription.updated'), 204)
    expect(store.entitlement(account)?.seats).toBe(0)
    paidInvoice = true
    await expectStatus(event('evt_unrelated_checkout', 'invoice.paid'), 204)
    expect(report()).toBe(0)
    checkoutAttempt = checkout.id
    await expectStatus(event('evt_invoice_paid', 'invoice.paid'), 204)
    await (await authenticated.get('/api/billing')).assertStatus(200).assertJson({ access: 'paid', paidSeats: 3, paidThrough: periodEnd })
    expect(report()).toBe(1)
    store.bindSession(account, checkout.id, 'cs_test_entitlements')

    const callsBeforeReplay = requests
    await expectStatus(event('evt_invoice_paid', 'invoice.paid'), 204)
    expect(requests).toBe(callsBeforeReplay)
    expect(report()).toBe(1)

    seats = 5
    await expectStatus(event('evt_unbilled_upgrade', 'customer.subscription.updated'), 204)
    expect(store.entitlement(account)?.seats).toBe(3)

    const verifiedPeriod = periodEnd
    periodEnd += 3600
    billingReason = 'subscription_cycle'
    lineQuantity = 5
    outage = true
    await expectStatus(event('evt_renewal', 'invoice.paid'), 503)
    expect(store.entitlement(account)?.paid_through).toBe(verifiedPeriod)
    outage = false
    configureScheduler()
    await Promise.resolve()
    const requestsDuringBackoff = requests
    await schedule.runNow('mail-billing-reconcile', { inProcess: true })
    expect(requests).toBe(requestsDuringBackoff)

    // Age the pending event on the disposable ledger without touching the
    // login or Stripe signature clocks. No new webhook delivery is needed.
    const retryLedger = new Database(fixture.path)
    try {
      retryLedger.run('UPDATE billing_event SET last_attempt_at = ? WHERE id = ?', [now - 360, 'evt_renewal'])
    }
    finally {
      retryLedger.close()
    }
    const heldRetry = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
    holdLines = heldRetry
    const recovery = schedule.runNow('mail-billing-reconcile', { inProcess: true })
    try {
      await Promise.race([
        heldRetry.reached.promise,
        recovery.then(() => { throw new Error('Scheduled reconciliation did not reach the invoice fixture.') }),
      ])
      const claimedRequests = requests
      expect(await retryPendingBillingEvents()).toBe(0)
      expect(requests).toBe(claimedRequests)
    }
    finally {
      heldRetry.release.resolve()
    }
    await recovery
    expect(store.entitlement(account)?.paid_through).toBe(periodEnd)
    expect(store.operations(now - 900).checkedAt).toBeGreaterThanOrEqual(now)
    expect(report()).toBe(1)
    const requestsAfterRecovery = requests
    await expectStatus(event('evt_renewal', 'invoice.paid'), 204)
    expect(requests).toBe(requestsAfterRecovery)
    expect(store.entitlement(account)?.seats).toBe(5)

    seats = 2
    lineQuantity = 2
    await expectStatus(event('evt_reduce', 'customer.subscription.updated'), 204)
    // A late delivery says checkout completed with 19 seats, but Stripe's
    // current paid item still has two. Reconciliation must not replay 19.
    await expectStatus(event('evt_late', 'checkout.session.completed', { created: now - 3600 }), 204)
    await (await authenticated.get('/api/billing')).assertStatus(200).assertJson({ paidSeats: 2, seatReductionPending: null })

    // An older in-flight Stripe read must not replace a faster, newer result.
    seats = lineQuantity = 5
    const obstruction = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
    holdLines = obstruction
    const slow = event('evt_slow', 'invoice.paid')
    try {
      await Promise.race([
        obstruction.reached.promise,
        slow.then(() => { throw new Error('The older reconciliation did not reach the invoice fixture.') }),
      ])
      seats = lineQuantity = 2
      await expectStatus(event('evt_fast', 'invoice.paid'), 204)
      expect(store.entitlement(account)?.seats).toBe(2)
    }
    finally {
      obstruction.release.resolve()
    }
    await expectStatus(slow, 503)
    expect(store.entitlement(account)?.seats).toBe(2)
    await expectStatus(event('evt_slow', 'invoice.paid'), 204)

    // Move only the fixture's paid boundary, leaving login and signature
    // clocks alone, to exercise the configured access phases.
    const ledger = new Database(fixture.path)
    try {
      const setThrough = ledger.prepare('UPDATE billing_entitlement SET paid_through = ? WHERE account = ?')
      setThrough.run(now - 60, account)
      await (await authenticated.get('/api/billing')).assertStatus(200).assertJson({ access: 'grace', paidSeats: 0 })
      setThrough.run(now - 900, account)
      await (await authenticated.get('/api/billing')).assertStatus(200).assertJson({ access: 'read_only', paidSeats: 0 })
      setThrough.run(now - 2000, account)
      await (await authenticated.get('/api/billing')).assertStatus(200).assertJson({ access: 'expired', paidSeats: 0 })
    }
    finally {
      ledger.close()
    }
  }
  finally {
    await schedule.gracefulShutdown()
    fixture.close()
  }
}, 30_000)


test('paid seat reduction review counts confirmed and in-flight assignments under the same entitlement revision', () => {
  const store = new BillingStore(':memory:')
  const now = Math.floor(Date.now() / 1000)
  const account = 'reduction-fixture'
  const customer = 'cus_reduction_fixture'
  const window = { service_until: now + 3600, read_until: now + 7200 }
  store.reserveCustomer(account, 'owner@example.test', now)
  store.bindCustomer(account, customer)

  function begin(id: string) {
    return store.beginEvent({ id, kind: 'invoice.paid', customer }, now)
  }
  function finish(id: string, revision: number, seats: number) {
    return store.finishEvent(id, account, revision, { subscription: 'sub_reduction_fixture', invoice: id, seats,
      paid_through: window.service_until }, now)
  }
  function reserve(name: string) {
    return store.reserveMailbox(account, `${name}@example.test`, `${name}-owner@example.test`,
      { quotaBytes: 1024, dailyRecipients: 10 }, now)
  }
  expect(finish('evt_initial_fixture', begin('evt_initial_fixture')!.revision, 4)).toBe(true)
  const ready = reserve('ready')
  const pending = reserve('pending')
  if (ready.result !== 'reserved' || pending.result !== 'reserved')
    throw new Error('Expected the two fixture assignments to reserve seats.')
  store.confirmMailbox(ready.assignment.id, ready.lease, now, window)
  store.beginMailboxCreation(pending.assignment.id, pending.lease, now)
  expect(finish('evt_exact_fit', begin('evt_exact_fit')!.revision, 2)).toBe(true)
  expect(store.entitlement(account)?.review_from).toBeNull()
  expect(reserve('would_exceed').result).toBe('no_capacity')

  expect(finish('evt_raise_cap', begin('evt_raise_cap')!.revision, 4)).toBe(true)
  const decrease = begin('evt_over_assigned')!
  const concurrent = reserve('in_flight')
  if (concurrent.result !== 'reserved')
    throw new Error('Expected the concurrent assignment to reserve a seat under the current capacity.')
  store.beginMailboxCreation(concurrent.assignment.id, concurrent.lease, now)
  expect(finish('evt_over_assigned', decrease.revision, 2)).toBe(true)
  expect(store.entitlement(account)?.review_from).toBe(4)
  expect(store.mailboxes(account)).toHaveLength(3)
  expect(reserve('would_exceed').result).toBe('no_capacity')

  store.releaseMailboxLease(concurrent.assignment.id, concurrent.lease, true)
  expect(store.mailboxes(account)).toHaveLength(2)
  expect(store.entitlement(account)?.review_from).toBeNull()
  expect(begin('evt_over_assigned')).toBeNull()
  expect(finish('evt_delayed_fixture', begin('evt_delayed_fixture')!.revision, 2)).toBe(true)
  expect(store.entitlement(account)).toMatchObject({ seats: 2, review_from: null, paid_through: window.service_until })
})
