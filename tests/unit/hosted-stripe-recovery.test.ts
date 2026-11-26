import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hostedBillingConfig } from '../../app/Billing/config'
import { BillingStore } from '../../app/Billing/store'
import { checkStripeRecovery } from '../../scripts/check-hosted-stripe-recovery'
import { billingFixture } from '../helpers/hosted-billing'

test('a restored ledger identifies missing sandbox receipts and checks current Stripe capacity without writes', async () => {
  const now = Math.floor(Date.now() / 1000)
  const capturedAt = new Date((now - 60) * 1000).toISOString()
  const paidThrough = now + 3600
  const account = 'checkpoint-owner'
  const customer = 'cus_bound'
  const unseenCustomer = 'cus_missing'
  const past = { id: 'evt_initial', kind: 'invoice.paid', customer }
  const reduction = { id: 'evt_reduce', kind: 'invoice.paid', customer }
  const unboundKey = 'aab999eb-dfe1-4670-b69f-2349a22d54f2'
  const invoiceEvent = (id: string, time: number) => ({
    id, created: time, livemode: false, type: 'invoice.paid', data: { object: { customer } },
  })
  let listPages = 0
  let unknownRecords = true
  const fixture = billingFixture('https://restore.example.test', (request) => {
    expect(request.method).toBe('GET')
    const url = new URL(request.url)
    const list = (data: object[], has_more = false) => Response.json({ object: 'list', has_more, data })
    if (url.pathname === '/v1/events') {
      listPages++
      expect(url.searchParams.get('created[gte]')).toBe(String(now - 60))
      expect(url.searchParams.get('created[lte]')).toBe(String(now))
      if (url.searchParams.has('starting_after'))
        return list([invoiceEvent(past.id, now - 60)])
      const unknown = unknownRecords ? [{
        id: 'evt_customer_outside_checkpoint', type: 'customer.created', created: now - 20, livemode: false,
        request: { idempotency_key: 'mail-customer:' + unboundKey }, data: { object: { id: unseenCustomer } },
      }, {
        id: 'evt_unrelated_checkout', type: 'checkout.session.expired', created: now - 30, livemode: false,
        data: { object: { customer: null, metadata: {} } },
      }] : []
      return list([invoiceEvent(reduction.id, now - 15), ...unknown], true)
    }
    if (url.pathname === '/v1/customers/' + customer)
      return Response.json({ id: customer, livemode: false })
    if (url.pathname === '/v1/checkout/sessions') {
      expect(url.searchParams.get('customer')).toBe(customer)
      expect(url.searchParams.get('status')).toBe('open')
      return list(unknownRecords ? [{
        id: 'cs_test_missing', customer, livemode: false, client_reference_id: 'missing-attempt',
        metadata: { mail_billing_attempt: 'missing-attempt' },
      }] : [])
    }
    if (url.pathname === '/v1/subscriptions')
      return list([{
        id: 'sub_bound', customer, livemode: false, status: 'active', latest_invoice: 'in_current',
        items: { has_more: false, data: [{ id: 'si_bound', quantity: 2, price: { id: 'price_month' }, current_period_end: paidThrough }] },
      }])
    if (url.pathname === '/v1/invoices/in_current') {
      return Response.json({
        id: 'in_current', customer, livemode: false, status: 'paid',
        parent: { subscription_details: { subscription: 'sub_bound' } },
      })
    }
    if (url.pathname === '/v1/invoices/in_current/lines') {
      return list([{
        invoice: 'in_current', livemode: false, quantity: 2, amount: 1000,
        period: { start: now - 60, end: paidThrough }, pricing: { price_details: { price: 'price_month' } },
        parent: { subscription_item_details: { subscription_item: 'si_bound' } },
      }])
    }
    return new Response(null, { status: 500 })
  }, { STRIPE_SECRET_KEY: 'sk_test_mailrestorefixture' })
  try {
    const config = hostedBillingConfig()!
    const ledger = new BillingStore(fixture.path)
    ledger.reserveCustomer(account, 'checkpoint@example.test', now)
    ledger.bindCustomer(account, customer)
    const first = ledger.beginEvent(past, now)!
    expect(ledger.finishEvent(past.id, account, first.revision, {
      subscription: 'sub_bound', invoice: 'in_old', seats: 4, paid_through: paidThrough,
    }, now)).toBe(true)
    using source = new Database(fixture.path)
    function checkpoint(name: string) {
      const path = join(dirname(fixture.path), name + '.sqlite')
      source.run('VACUUM INTO ?', [path])
      chmodSync(path, 0o600)
      return path
    }
    const older = checkpoint('before-reduction')
    const before = Bun.hash(await Bun.file(older).arrayBuffer())
    const report = await checkStripeRecovery(older, capturedAt, config, now)
    expect(report.state).toBe('reconciliation_required')
    expect(report.eventsToReplay).toEqual([reduction])
    expect(report.discrepancies).toEqual([
      { check: 'mail_customer_missing_or_changed', account: undefined, customer: unseenCustomer, event: 'evt_customer_outside_checkpoint' },
      { check: 'open_mail_checkout_missing_or_changed', account, customer },
      { check: 'paid_capacity_differs', account, customer },
    ])
    expect(listPages).toBe(2)
    expect(ledger.entitlement(account)?.seats).toBe(4)
    expect(Bun.hash(await Bun.file(older).arrayBuffer())).toBe(before)

    const later = ledger.beginEvent(reduction, now)!
    expect(ledger.finishEvent(reduction.id, account, later.revision, {
      subscription: 'sub_bound', invoice: 'in_current', seats: 2, paid_through: paidThrough,
    }, now)).toBe(true)
    unknownRecords = false
    const corrected = await checkStripeRecovery(checkpoint('after-reduction'), capturedAt, config, now)
    expect(corrected).toMatchObject({ state: 'stripe_matches_restored_ledger', eventsToReplay: [], discrepancies: [] })
    await expect(checkStripeRecovery(older, new Date((now - 31 * 86_400) * 1000).toISOString(), config, now)).rejects.toThrow('event history')
  }
  finally {
    fixture.close()
  }
})
