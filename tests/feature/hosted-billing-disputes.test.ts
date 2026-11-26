import { expect, test } from 'bun:test'
import { app } from '@stacksjs/config'
import { stripe } from '@stacksjs/payments'
import { featureTest } from '@stacksjs/testing'
import { billingStore } from '../../app/Billing/store'
import { billingFixture, prepareBillingAccounts } from '../helpers/hosted-billing'

test('operators confirm and audit one final decision for a verified Stripe dispute', async () => {
  const origin = new URL(app.url.startsWith('http') ? app.url : `https://${app.url}`).origin
  const now = Math.floor(Date.now() / 1000)
  const invoice = 'in_disputed'
  const charge = 'ch_disputed'
  const customer = 'cus_disputed'
  const subscription = 'sub_disputed'
  const disputeFixture = (id: string, dueBy = now + 3_600, parentCharge = charge) => ({
    id, charge: parentCharge, livemode: false, currency: 'usd', amount: 600, status: 'needs_response', reason: 'fraudulent',
    evidence_details: { has_evidence: false, past_due: dueBy <= now, due_by: dueBy, submission_count: 0 },
    metadata: {} as Record<string, string>,
  })
  const submitted = disputeFixture('du_submit')
  const accepted = disputeFixture('du_accept')
  const existingDraft = disputeFixture('du_draft')
  existingDraft.evidence_details.has_evidence = true
  const cases = [submitted, accepted, existingDraft, disputeFixture('du_foreign', now + 3_600, 'ch_foreign'), disputeFixture('du_expired', now - 1)]
  const updates: Array<{ dispute: string, key: string | null, fields: URLSearchParams }> = []
  let loseEvidenceReply = true
  let loseAcceptanceReply = true
  const secret = 'whsec_dispute_fixture'
  const list = (data: object[]) => Response.json({ object: 'list', data, has_more: false })
  const fixture = billingFixture(origin, async (request) => {
    const url = new URL(request.url)
    if (url.pathname === `/v1/invoices/${invoice}`) {
      return Response.json({ id: invoice, customer, status: 'paid', livemode: false, currency: 'usd', parent: { subscription_details: { subscription } } })
    }
    if (url.pathname === `/v1/invoices/${invoice}/lines`)
      return list([{ livemode: false, invoice, parent: { subscription_item_details: {} }, pricing: { price_details: { price: 'price_month' } } }])
    if (url.pathname === `/v1/charges/${charge}`) {
      return Response.json({ id: charge, customer, livemode: false, currency: 'usd', paid: true, captured: true, status: 'succeeded',
        disputed: true, amount_captured: 600, amount_refunded: 0, payment_intent: 'pi_disputed' })
    }
    if (url.pathname === '/v1/invoice_payments') {
      return list([{ invoice, status: 'paid', currency: 'usd', livemode: false, amount_paid: 600,
        payment: { type: 'payment_intent', payment_intent: 'pi_disputed' } }])
    }
    if (url.pathname === '/v1/refunds')
      return list([])
    if (url.pathname === '/v1/disputes')
      return list(cases.filter(item => item.charge === url.searchParams.get('charge')))
    if (url.pathname.startsWith('/v1/disputes/')) {
      const dispute = cases.find(item => item.id === url.pathname.split('/')[3])
      if (!dispute)
        return Response.json({ error: { type: 'invalid_request_error', code: 'resource_missing' } }, { status: 404 })
      if (request.method === 'GET')
        return Response.json(dispute)
      const fields = new URLSearchParams(await request.text())
      updates.push({ dispute: dispute.id, key: request.headers.get('idempotency-key'), fields })
      if (url.pathname.endsWith('/close')) {
        dispute.status = 'lost'
        if (loseAcceptanceReply) {
          loseAcceptanceReply = false
          return Response.json({ error: { type: 'api_error' } }, { status: 503 })
        }
        return Response.json(dispute)
      }
      dispute.metadata.mail_dispute_operation = fields.get('metadata[mail_dispute_operation]')!
      dispute.evidence_details.submission_count++
      dispute.status = 'under_review'
      if (loseEvidenceReply) {
        loseEvidenceReply = false
        return Response.json({ error: { type: 'api_error' } }, { status: 503 })
      }
      return Response.json(dispute)
    }
    return new Response(null, { status: 500 })
  }, { MAIL_BILLING_OPERATOR_ACCOUNTS: '', STRIPE_WEBHOOK_SECRET: secret })

  try {
    await prepareBillingAccounts()
    const operator = await User.create({ name: 'Dispute operator', email: 'dispute-operator@example.test', password: 'fixture-operator' })
    const buyer = await User.create({ name: 'Buyer', email: 'dispute-buyer@example.test', password: 'fixture-buyer' })
    await db.unsafe('UPDATE users SET email_verified_at = ? WHERE id IN (?, ?)', [new Date().toISOString(), operator.id, buyer.id]).execute()
    process.env.MAIL_BILLING_OPERATOR_ACCOUNTS = String(operator.uuid)
    const account = String(buyer.uuid)
    const ledger = billingStore(fixture.path)
    ledger.reserveCustomer(account, buyer.email, now)
    ledger.bindCustomer(account, customer)
    const event = { id: 'evt_disputed', kind: 'invoice.paid', customer }
    expect(ledger.finishEvent(event.id, account, ledger.beginEvent(event, now)!.revision, {
      subscription, invoice, seats: 2, paid_through: now + 10_000,
    }, now)).toBe(true)
    const staff = featureTest(origin).actingAs(operator).withHeaders({ Origin: origin })
    const customerSession = featureTest(origin).actingAs(buyer).withHeaders({ Origin: origin })
    const endpoint = '/api/operations/billing/dispute'
    const payment = '/api/operations/billing/payment'
    const selection = { account, charge, invoice }
    const submit = { ...selection, operation: crypto.randomUUID(), dispute: submitted.id, action: 'submit_evidence', confirm: true,
      reason: 'Service was available', evidence: 'Service usage confirmed on the disputed date.' }

    await (await customerSession.post(endpoint, submit)).assertStatus(403)
    await (await staff.post(endpoint, { ...submit, confirm: false })).assertStatus(400)
    await (await staff.post(endpoint, { ...submit, dispute: 'du_foreign' })).assertStatus(404)
    await (await staff.post(endpoint, { ...submit, dispute: 'du_expired' })).assertStatus(409)
    expect(updates).toHaveLength(0)
    const before = await staff.post(payment, selection)
    const beforeBody = JSON.parse(await before.text())
    expect(beforeBody.disputes.find((item: { id: string }) => item.id === submitted.id).actions).toEqual(['submit_evidence', 'accept'])
    expect(beforeBody.disputes.find((item: { id: string }) => item.id === 'du_expired').actions).toEqual([])
    expect(beforeBody.disputes.find((item: { id: string }) => item.id === existingDraft.id).actions).toEqual([])

    await (await staff.post(endpoint, submit)).assertStatus(503)
    expect(updates).toHaveLength(1)
    expect(updates[0]?.key).toBe(`mail-dispute:${submit.operation}`)
    expect(updates[0]?.fields.get('evidence[uncategorized_text]')).toBe(submit.evidence)
    expect(updates[0]?.fields.get('submit')).toBe('true')
    expect(ledger.disputeDecision(submit.operation)).toMatchObject({ completed_at: null, reason: submit.reason, operator: operator.uuid })
    await (await staff.post(endpoint, { ...submit, evidence: 'Different evidence' })).assertStatus(409)
    submitted.status = 'won'
    await (await staff.post(endpoint, submit)).assertStatus(200).assertJson({ status: 'won', operation: submit.operation })
    expect(updates).toHaveLength(1)

    const accept = { ...selection, operation: crypto.randomUUID(), dispute: accepted.id, action: 'accept', confirm: true, reason: 'Accept in test mode' }
    await (await staff.post(endpoint, accept)).assertStatus(503)
    await (await staff.post(endpoint, accept)).assertStatus(200).assertJson({ status: 'lost' })
    await (await staff.post(endpoint, accept)).assertStatus(200).assertJson({ status: 'lost' })
    expect(updates).toHaveLength(3)
    expect(updates[1]?.key).toBe(`mail-dispute:${accept.operation}`)
    expect(updates[2]?.key).toBe(updates[1]?.key)

    async function providerEvent(id: string, type: string, occurred: number, dispute: object) {
      const body = JSON.stringify({ id, type, created: occurred, livemode: false, data: { object: dispute } })
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload: body, secret })
      return featureTest(origin).request('POST', '/api/billing/stripe-events', { body, headers: { 'Stripe-Signature': signature } })
    }
    await (await providerEvent('evt_closed', 'charge.dispute.closed', now + 1, submitted)).assertStatus(204)
    await (await providerEvent('evt_review', 'charge.dispute.updated', now, { ...submitted, status: 'under_review' })).assertStatus(204)
    await (await providerEvent('evt_closed', 'charge.dispute.closed', now + 1, submitted)).assertStatus(204)
    await (await providerEvent('evt_foreign', 'charge.dispute.updated', now + 2, { ...submitted, charge: 'ch_other' })).assertStatus(204)
    const inspection = await staff.post(payment, selection)
    const inspectionText = await inspection.text()
    expect(inspectionText).not.toContain(submit.evidence)
    const after = JSON.parse(inspectionText)
    expect(after.disputeHistory).toHaveLength(2)
    expect(after.disputeEvents.map((event: { id: string }) => event.id)).toEqual(['evt_closed', 'evt_review'])
    expect(after.disputes.find((item: { id: string }) => item.id === submitted.id)).toMatchObject({ status: 'won', actions: [] })
    expect(after.disputes.find((item: { id: string }) => item.id === accepted.id)).toMatchObject({ status: 'lost', actions: [] })
    expect(ledger.entitlement(account)).toMatchObject({ seats: 2, paid_through: now + 10_000 })
  }
  finally {
    fixture.close()
  }
})
