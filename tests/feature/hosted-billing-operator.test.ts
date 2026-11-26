import { expect, test } from 'bun:test'
import { Auth } from '@stacksjs/auth'
import { app } from '@stacksjs/config'
import { featureTest } from '@stacksjs/testing'
import { billingStore } from '../../app/Billing/store'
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
