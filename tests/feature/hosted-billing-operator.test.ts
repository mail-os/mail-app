import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { chmodSync } from 'node:fs'
import { Auth } from '@stacksjs/auth'
import { app } from '@stacksjs/config'
import { featureTest } from '@stacksjs/testing'
import { hostedBillingConfig } from '../../app/Billing/config'
import { billingStore } from '../../app/Billing/store'
import { checkHostedMailboxBilling } from '../../scripts/check-hosted-mailbox-billing'
import { billingFixture, prepareBillingAccounts } from '../helpers/hosted-billing'

test('billing operators verify invoice payments, recover a lost refund response, and keep paid mailbox access', async () => {
  const origin = new URL(app.url.startsWith('http') ? app.url : `https://${app.url}`).origin
  const initial = { seats: 2, invoice: 'in_mail', subscription: 'sub_mail', paid_through: Math.floor(Date.now() / 1000) + 10_000 }
  const charge = {
    id: 'ch_mail', customer: 'cus_mail', payment_intent: 'pi_mail', livemode: false, status: 'succeeded',
    amount_captured: 600, amount_refunded: 0, currency: 'usd', paid: true, captured: true, disputed: false,
  }
  const attempted: Array<{ key: string | null, amount: number, operation: string | null }> = []
  const refunds: Array<{ id: string, charge: string, currency: string, amount: number, status: string, metadata: { mail_refund_operation: string } }> = []
  let loseResponse = true
  let noRefundVisible = false
  let providerFailure = false
  let listScope = charge.payment_intent
  let linePrice = 'price_month'
  let providerReads = 0
  const list = (data: object[]) => Response.json({ object: 'list', data, has_more: false })
  const fixture = billingFixture(origin, async (request) => {
    const url = new URL(request.url)
    if (request.method === 'GET')
      providerReads++
    if (url.pathname.startsWith('/v1/invoices/') && !url.pathname.endsWith('/lines')) {
      const id = url.pathname.split('/').at(-1)
      return Response.json({ id, customer: id === 'in_foreign' ? 'cus_other' : 'cus_mail', status: 'paid', livemode: false, currency: 'usd', parent: { subscription_details: { subscription: 'sub_mail' } } })
    }
    if (url.pathname.endsWith('/lines')) {
      return list([{
        livemode: false, invoice: url.pathname.split('/')[3], parent: { subscription_item_details: {} },
        pricing: { price_details: { price: linePrice } },
      }])
    }
    if (url.pathname === '/v1/charges/ch_mail')
      return Response.json(charge)
    if (url.pathname === '/v1/invoice_payments') {
      return list([{
        invoice: url.searchParams.get('invoice'), payment: { type: 'payment_intent', payment_intent: listScope },
        status: 'paid', livemode: false, amount_paid: charge.amount_captured, currency: charge.currency,
      }])
    }
    if (url.pathname === '/v1/disputes') {
      return list(charge.disputed ? [{
        id: 'dp_mail', charge: charge.id, livemode: false, currency: charge.currency, amount: 250,
        status: 'needs_response', reason: 'fraudulent', evidence_details: { due_by: 1_800_000_000 },
        evidence: { customer_email_address: 'private@example.test' },
      }] : [])
    }
    if (url.pathname.startsWith('/v1/refunds/'))
      return Response.json(refunds.find(refund => url.pathname.endsWith(refund.id)))
    if (url.pathname === '/v1/refunds' && request.method === 'GET')
      return list(noRefundVisible ? [] : refunds)
    if (url.pathname === '/v1/refunds' && request.method === 'POST') {
      const fields = new URLSearchParams(await request.text())
      const operation = fields.get('metadata[mail_refund_operation]')
      const amount = Number(fields.get('amount'))
      attempted.push({ operation, amount, key: request.headers.get('idempotency-key') })
      if (providerFailure)
        return Response.json({ error: { type: 'api_error' } }, { status: 503 })
      const refund = refunds.find(entry => entry.metadata.mail_refund_operation === operation) ?? {
        id: `re_${refunds.length + 1}`, charge: fields.get('charge')!, currency: charge.currency, amount,
        status: 'succeeded', metadata: { mail_refund_operation: operation! },
      }
      if (!refunds.includes(refund)) {
        charge.amount_refunded += amount
        refunds.push(refund)
      }
      if (loseResponse) {
        loseResponse = false
        return Response.json({ error: { type: 'api_error' } }, { status: 503 })
      }
      return Response.json(refund)
    }
    return new Response(null, { status: 500 })
  }, { MAIL_BILLING_OPERATOR_ACCOUNTS: '' })

  try {
    await prepareBillingAccounts()
    const operator = await User.create({ name: 'Billing operator', email: 'operator@example.test', password: 'fixture-operator' })
    const customer = await User.create({ name: 'Customer', email: 'customer@example.test', password: 'fixture-customer' })
    const unverified = await User.create({ name: 'Unverified operator', email: 'unverified@example.test', password: 'fixture-unverified' })
    await db.unsafe('UPDATE users SET email_verified_at = ? WHERE id IN (?, ?)', [new Date().toISOString(), operator.id, customer.id]).execute()
    const account = String(customer.uuid)
    const operatorId = String(operator.uuid)
    process.env.MAIL_BILLING_OPERATOR_ACCOUNTS = `${operatorId},${unverified.uuid}`
    const ledger = billingStore(fixture.path)
    ledger.reserveCustomer(account, customer.email, 1)
    ledger.bindCustomer(account, 'cus_mail')
    const event = { id: 'evt_mail', kind: 'invoice.paid', customer: 'cus_mail' }
    const revision = ledger.beginEvent(event, 1)!.revision
    expect(ledger.finishEvent(event.id, account, revision, initial, 2)).toBe(true)
    const body = { account, invoice: 'in_mail', charge: charge.id }
    const operation = crypto.randomUUID()
    const partial = { ...body, operation, amount: 200, reason: 'Duplicate invoice correction' }
    const payment = '/api/operations/billing/payment'
    const refund = '/api/operations/billing/refund'
    const staff = featureTest(origin).actingAs(operator).withHeaders({ Origin: origin })
    const buyer = featureTest(origin).actingAs(customer).withHeaders({ Origin: origin })
    const noVerification = featureTest(origin).actingAs(unverified).withHeaders({ Origin: origin })

    expect((await featureTest(origin).post(payment, body)).status).toBe(401)
    expect((await buyer.post(payment, body)).status).toBe(403)
    expect((await noVerification.post(refund, partial)).status).toBe(403)
    expect((await staff.request('POST', refund, { body: partial, headers: { Origin: 'https://wrong.example.test' } })).status).toBe(403)
    const limited = await Auth.loginUsingId(Number(operator.id), { scopes: ['mail:read'] })
    const restricted = featureTest(origin).withHeaders({ Origin: origin, Authorization: `Bearer ${limited!.token}` })
    expect((await restricted.post(payment, body)).status).toBe(403)
    expect(providerReads).toBe(0)

    expect((await staff.post(payment, { ...body, invoice: 'in_foreign' })).status).toBe(404)
    listScope = 'pi_unrelated'
    expect((await staff.post(payment, body)).status).toBe(404)
    listScope = charge.payment_intent
    linePrice = 'price_other'
    expect((await staff.post(payment, body)).status).toBe(404)
    linePrice = 'price_month'
    expect(attempted).toHaveLength(0)
    await (await staff.post(payment, body)).assertStatus(200).assertJson({ refundable: 600, history: [], disputes: [] })

    expect((await staff.post(refund, partial)).status).toBe(503)
    expect(attempted).toEqual([{ key: `mail-refund:${operation}`, amount: 200, operation }])
    expect(ledger.refundOperation(operation)).toMatchObject({ operator: operatorId, account, reason: partial.reason, refund: null })
    expect((await staff.post(refund, { ...partial, amount: 201 })).status).toBe(409)
    expect((await staff.post(refund, { ...partial, operation: crypto.randomUUID() })).status).toBe(409)
    await (await staff.post(refund, partial)).assertStatus(200).assertJson({ operation, refund: 're_1', status: 'succeeded' })
    expect(attempted).toHaveLength(1)
    await (await staff.post(payment, body)).assertStatus(200).assertJson({ refundable: 400 })

    charge.disputed = true
    const disputed = await staff.post(payment, body)
    await disputed.assertStatus(200).assertJson({ refundable: 0, status: 'disputed' })
    const disputeText = await disputed.text()
    expect(disputeText).toContain('needs_response')
    expect(disputeText).not.toContain('private@example.test')
    expect((await staff.post(refund, { ...partial, operation: crypto.randomUUID() })).status).toBe(409)
    charge.disputed = false

    const remaining = { ...partial, operation: crypto.randomUUID(), amount: 400 }
    providerFailure = true
    expect((await staff.post(refund, remaining)).status).toBe(503)
    // The provider has no matching refund after losing its response. The next
    // operation sends the same body under the same Stripe idempotency key.
    noRefundVisible = true
    providerFailure = false
    await (await staff.post(refund, remaining)).assertStatus(200).assertJson({ refund: 're_2', status: 'succeeded' })
    expect(attempted[1]).toEqual(attempted[2])
    noRefundVisible = false
    await (await staff.post(payment, body)).assertStatus(200).assertJson({ refundable: 0, status: 'refunded' })
    expect((await staff.post(refund, { ...partial, operation: crypto.randomUUID(), amount: 1 })).status).toBe(409)
    expect(ledger.entitlement(account)).toMatchObject({ seats: initial.seats, paid_through: initial.paid_through })
  }
  finally {
    fixture.close()
  }
})

test('operators approve a paid renewal roster once and preserve existing mailbox deadlines', async () => {
  const origin = new URL(app.url.startsWith('http') ? app.url : `https://${app.url}`).origin
  const now = Math.floor(Date.now() / 1000)
  const paidThrough = now + 3600
  const paid = { subscription: 'sub_seat_review', invoice: 'in_seat_review', seats: 2, paid_through: paidThrough }
  const customerId = 'cus_seat_review'
  const nativeRoster = new Map<string, { id: string, service_until: number, read_until: number }>()
  const token = 'af'.repeat(32)
  const domain = 'hosted.example.test'
  let nativeReads = 0
  let forceNativeMismatch = false
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      nativeReads++
      expect(request.method).toBe('GET')
      expect(request.headers.get('authorization')).toBe('Bearer ' + token)
      const url = new URL(request.url)
      if (url.pathname === '/provisioning/v1/status')
        return Response.json({ version: 1, domain })
      const mailbox = url.searchParams.get('mailbox')!
      const saved = nativeRoster.get(mailbox)
      if (url.pathname !== '/provisioning/v1/mailbox' || !saved || saved.id !== url.searchParams.get('actor'))
        return Response.json({ error: { code: 'mailbox_not_found' } }, { status: 404 })
      return Response.json({ mailbox, revision: 1, enabled: true, quota_bytes: 1024, send_recipients_per_day: 5,
        access_window: { service_until: saved.service_until, read_until: saved.read_until + Number(forceNativeMismatch) } })
    },
  })
  let providerReads = 0
  let beforeProviderRead: (() => void) | undefined
  const fixture = billingFixture(origin, (request) => {
    expect(request.method).toBe('GET')
    providerReads++
    const url = new URL(request.url)
    const list = (data: object[]) => Response.json({ object: 'list', has_more: false, data })
    if (url.pathname === '/v1/subscriptions') {
      const before = beforeProviderRead
      beforeProviderRead = undefined
      before?.()
      return list([{ id: paid.subscription, customer: customerId, livemode: false, status: 'active', latest_invoice: paid.invoice,
        items: { has_more: false, data: [{ id: 'si_review', price: { id: 'price_month' }, quantity: 2, current_period_end: paidThrough }] } }])
    }
    if (url.pathname === '/v1/invoices/' + paid.invoice)
      return Response.json({ id: paid.invoice, customer: customerId, livemode: false, status: 'paid',
        parent: { subscription_details: { subscription: paid.subscription } } })
    if (url.pathname === '/v1/invoices/' + paid.invoice + '/lines')
      return list([{ invoice: paid.invoice, livemode: false, quantity: 2, amount: 1000, period: { start: now - 60, end: paidThrough },
        pricing: { price_details: { price: 'price_month' } }, parent: { subscription_item_details: { subscription_item: 'si_review' } } }])
    return new Response(null, { status: 500 })
  }, {
    MAIL_BILLING_OPERATOR_ACCOUNTS: '',
    MAIL_HOSTED_PAID_MAILBOXES_ENABLED: 'true',
    MAIL_HOSTED_PAID_MAILBOX_DOMAIN: domain,
    MAIL_HOSTED_PAID_MAILBOX_QUOTA_BYTES: '1024',
    MAIL_HOSTED_PAID_MAILBOX_SEND_RECIPIENTS_PER_DAY: '5',
    MAIL_PROVISIONING_URL: `http://127.0.0.1:${native.port}`,
    MAIL_PROVISIONING_TOKEN: token,
    MAIL_PROVISIONING_SDK_CANDIDATE: '',
  })

  try {
    await prepareBillingAccounts()
    process.env.MAIL_PROVISIONING_SDK_CANDIDATE = fixture.path + '.mjs'
    await Bun.write(process.env.MAIL_PROVISIONING_SDK_CANDIDATE, `
      export function createMailProvisioningClient({ baseUrl, token }) {
        async function get(path) {
          const response = await fetch(baseUrl + '/provisioning/v1/' + path, { headers: { Authorization: 'Bearer ' + token } })
          const result = await response.json()
          if (!response.ok) throw Object.assign(new Error('Fixture refused the request'), { code: result.error })
          return result
        }
        return { status: () => get('status'), mailbox: (mailbox, actor) => get('mailbox?' + new URLSearchParams({ mailbox, actor })) }
      }
    `)
    const owner = await User.create({ name: 'Seat review owner', email: 'seat-review-owner@example.test', password: 'test-password' })
    const operator = await User.create({ name: 'Seat review operator', email: 'seat-review-operator@example.test', password: 'test-password' })
    await db.unsafe('UPDATE users SET email_verified_at = ? WHERE id IN (?, ?)', [new Date().toISOString(), owner.id, operator.id]).execute()
    const account = String(owner.uuid)
    process.env.MAIL_BILLING_OPERATOR_ACCOUNTS = String(operator.uuid)
    const customer = featureTest(origin).actingAs(owner).withHeaders({ Origin: origin })
    const ops = featureTest(origin).actingAs(operator).withHeaders({ Origin: origin })
    const inspect = '/api/operations/billing/seat-review'
    const apply = inspect + '/apply'
    const ledger = billingStore(fixture.path)
    ledger.reserveCustomer(account, owner.email, now)
    ledger.bindCustomer(account, customerId)
    const reconcile = (id: string, capacity = paid) => {
      const revision = ledger.beginEvent({ id, kind: 'invoice.paid', customer: customerId }, now)!.revision
      expect(ledger.finishEvent(id, account, revision, capacity, now)).toBe(true)
    }
    reconcile('evt_original_roster', { ...paid, seats: 3 })
    const earned = { service_until: paidThrough, read_until: paidThrough + 1200 }
    const roster = ['alpha', 'bravo', 'charlie'].map((name) => {
      const reservation = ledger.reserveMailbox(account, name + '@hosted.example.test', owner.email, { quotaBytes: 1024, dailyRecipients: 5 }, now)
      if (reservation.result !== 'reserved')
        throw new Error('Expected a synthetic mailbox reservation.')
      ledger.confirmMailbox(reservation.assignment.id, reservation.lease, now, earned)
      nativeRoster.set(reservation.assignment.mailbox, { id: reservation.assignment.id, ...earned })
      return reservation.assignment
    })
    const [alpha, bravo, charlie] = roster as [typeof roster[number], typeof roster[number], typeof roster[number]]
    const authorized = { service_until: earned.service_until + 60, read_until: earned.read_until + 60 }
    expect(ledger.beginMailboxAccessWrite(charlie.id, account, paidThrough, authorized)).toBe(true)
    reconcile('evt_reduced_roster')
    expect((await customer.post(inspect, { account })).status).toBe(403)
    const blocked = await ops.post(inspect, { account })
    expect(blocked.status).toBe(200)
    expect((await blocked.json() as { blocked: boolean }).blocked).toBe(true)
    expect(ledger.pendingMailboxAccess(0, 1200, now, 20).map(row => row.id)).toEqual([charlie.id])
    // A lost reply can be replayed to the already authorized bound while over capacity.
    expect(ledger.beginMailboxAccessWrite(charlie.id, account, paidThrough, authorized, authorized)).toBe(true)
    ledger.recordMailboxAccess(charlie.id, account, authorized)
    nativeRoster.set(charlie.mailbox, { id: charlie.id, ...authorized })
    expect(ledger.pendingMailboxAccess(0, 1200, now, 20)).toEqual([])

    const preview = async () => {
      const response = await ops.post(inspect, { account })
      expect(response.status).toBe(200)
      return await response.json() as { review: string, revision: number, seats: number, blocked: boolean }
    }
    const first = await preview()
    expect(first).toMatchObject({ seats: 2, blocked: false })
    const operation = crypto.randomUUID()
    const decision = { account, review: first.review, operation, renew: [alpha.id, bravo.id], reason: 'Owner confirmed the renewed mailbox roster', confirm: true }
    expect((await ops.post(apply, { ...decision, renew: [alpha.id, crypto.randomUUID()] })).status).toBe(409)
    beforeProviderRead = () => reconcile('evt_concurrent_renewal')
    await (await ops.post(apply, decision)).assertStatus(409)
    expect(ledger.seatReviewReceipt(operation)).toBeNull()
    expect(ledger.entitlement(account)?.review_from).toBe(3)

    const refreshed = await preview()
    expect(refreshed.revision).toBeGreaterThan(first.revision)
    decision.review = refreshed.review
    forceNativeMismatch = true
    expect((await ops.post(apply, decision)).status).toBe(409)
    expect(ledger.seatReviewReceipt(operation)).toBeNull()
    forceNativeMismatch = false
    const accepted = await ops.post(apply, decision)
    await accepted.assertStatus(200)
    const receipt = await accepted.json()
    expect(receipt).toMatchObject({ operation, operator: String(operator.uuid), revision: refreshed.revision, seats: 2 })
    expect((receipt as { mailboxes: object[] }).mailboxes).toContainEqual({ id: charlie.id, mailbox: charlie.mailbox, ...authorized, renew: false })
    const reads = providerReads
    const provisionReads = nativeReads
    const repeated = await ops.post(apply, { ...decision, renew: [bravo.id, alpha.id] })
    expect(repeated.status).toBe(200)
    expect(await repeated.json()).toEqual(receipt)
    expect((await ops.post(apply, { ...decision, renew: [alpha.id, charlie.id] })).status).toBe(409)
    expect(providerReads).toBe(reads)
    expect(nativeReads).toBe(provisionReads)

    expect(ledger.entitlement(account)?.review_from).toBeNull()
    expect(ledger.signInMailbox(account, charlie.mailbox)).toEqual({ id: charlie.id })
    expect(ledger.mailboxes(account)).toContainEqual({ mailbox: charlie.mailbox, provisioned_at: now, accessEnds: authorized })
    expect((await customer.get('/api/billing')).status).toBe(200)

    using source = new Database(fixture.path)
    const copy = (suffix: string) => {
      const file = fixture.path + suffix
      source.run('VACUUM INTO ?', [file])
      chmodSync(file, 0o600)
      return file
    }
    const evidenceInput = { ledger: copy('.approved'), caseRef: 'case-review', mailboxId: charlie.id, peerId: alpha.id, reviewId: operation }
    const config = hostedBillingConfig()!
    const checkedAt = ledger.seatReviewReceipt(operation)!.applied_at
    const evidence = await checkHostedMailboxBilling(evidenceInput, config, checkedAt)
    expect(evidence).toMatchObject({
      state: 'mailbox_renewal_excluded', caseRef: 'case-review', mailboxId: charlie.id, peerId: alpha.id,
      reviewId: operation, paidSeats: 2, paidThrough, checkedAt,
      serviceUntil: authorized.service_until, readUntil: authorized.read_until,
    })
    expect(evidence.evidenceSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(evidence)).not.toContain(customerId)
    expect(JSON.stringify(evidence)).not.toContain(charlie.mailbox)
    const observedReads = providerReads
    await expect(checkHostedMailboxBilling({ ...evidenceInput, peerId: 'f1811f01-21df-4a72-9c79-100642d2ca62' }, config, checkedAt))
      .rejects.toThrow('renewing peer')
    expect(providerReads).toBe(observedReads)
    expect(await checkHostedMailboxBilling(evidenceInput, config, checkedAt)).toEqual(evidence)

    reconcile('evt_next_paid_term', { ...paid, paid_through: paidThrough + 86_400 })
    await expect(checkHostedMailboxBilling({ ...evidenceInput, ledger: copy('.unmatched') }, config, checkedAt)).rejects.toThrow('Stripe sandbox does not match')
    expect(ledger.pendingMailboxAccess(0, 1200, now, 20).map(row => row.id).sort()).toEqual([alpha.id, bravo.id].sort())
    expect(ledger.beginMailboxAccessWrite(charlie.id, account, paidThrough + 86_400, authorized)).toBe(false)
    expect(ledger.entitlement(account)?.review_from).toBeNull()
  }
  finally {
    fixture.close()
    native.stop(true)
  }
})
