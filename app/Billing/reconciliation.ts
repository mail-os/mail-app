import type { Stripe } from '@stacksjs/payments'
import { stripe } from '@stacksjs/payments'
import type { HostedBillingConfig } from './config'
import { hostedBillingConfig } from './config'
import type { BillingStore, PaidCapacity, RecordedBillingEvent } from './store'
import { billingStore } from './store'

const retryDelay = 5 * 60
const retryBatchSize = 25

export const billingEventTypes: readonly Stripe.Event.Type[] = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
  'invoice.voided',
  'invoice.marked_uncollectible',
]

export function recordedBillingEvent(event: Stripe.Event): RecordedBillingEvent | null {
  const object = event.data?.object
  const customer = object && typeof object === 'object' && 'customer' in object && typeof object.customer === 'string' ? object.customer : null
  return customer && typeof event.id === 'string' && event.id.startsWith('evt_')
    ? { id: event.id, kind: event.type, customer }
    : null
}

export async function paidCapacity(customer: string, config: HostedBillingConfig, now: number): Promise<PaidCapacity | null> {
  let subscription: Stripe.Subscription | undefined
  for await (const current of stripe.subscriptions.list({ customer, status: 'all', limit: 100 })) {
    if (current.customer !== customer || current.livemode !== false)
      throw new Error('Stripe returned an unrelated subscription.')
    if (current.status === 'canceled' || current.status === 'incomplete_expired')
      continue
    if (subscription)
      throw new Error('Multiple current subscriptions require billing review.')
    subscription = current
  }

  if (!subscription || subscription.status !== 'active' || subscription.pending_update)
    return null
  const { items, latest_invoice: invoiceId } = subscription
  const item = items.data[0]
  if (!item || items.has_more || items.data.length !== 1 || !invoiceId || typeof invoiceId !== 'string')
    return null

  const { quantity, price, current_period_end: periodEnd } = item
  if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > config.maxSeats
    || !Object.values(config.prices).includes(price.id) || !Number.isSafeInteger(periodEnd) || periodEnd <= now)
    return null

  const invoice = await stripe.invoices.retrieve(invoiceId)
  if (invoice.customer !== customer || invoice.livemode !== false
    || invoice.parent?.subscription_details?.subscription !== subscription.id)
    throw new Error('Stripe returned an unrelated invoice.')
  if (invoice.status !== 'paid')
    return null

  let paidThrough = 0
  for await (const line of stripe.invoices.listLineItems(invoiceId, { limit: 100 })) {
    const parent = line.parent?.subscription_item_details
    if (line.livemode !== false || line.invoice !== invoiceId || parent?.subscription_item !== item.id
      || line.pricing?.price_details?.price !== price.id || line.quantity !== quantity || line.amount < 0
      || !Number.isSafeInteger(line.period.start) || !Number.isSafeInteger(line.period.end) || line.period.start > now)
      continue
    paidThrough = Math.max(paidThrough, Math.min(periodEnd, line.period.end))
  }
  return paidThrough > now
    ? {
        subscription: subscription.id, invoice: invoice.id, seats: quantity, paid_through: paidThrough,
        checkout_attempt: invoice.billing_reason === 'subscription_create'
          ? invoice.parent.subscription_details.metadata?.mail_billing_attempt
          : undefined,
      }
    : null
}

export async function reconcileBillingEvent(db: BillingStore, config: HostedBillingConfig, event: RecordedBillingEvent, now: number, retryThrough?: number): Promise<boolean> {
  const work = db.beginEvent(event, now, retryThrough)
  if (!work)
    return true

  const capacity = await paidCapacity(event.customer, config, now)
  return db.finishEvent(event.id, work.account, work.revision, capacity, now)
}

export async function retryPendingBillingEvents(): Promise<number> {
  const config = hostedBillingConfig()
  if (!config)
    return 0

  const db = billingStore(config.database)
  const now = Math.floor(Date.now() / 1000)
  const retryThrough = now - retryDelay
  let deferred = 0
  for (const event of db.pendingEvents(retryThrough, retryBatchSize)) {
    try {
      if (await reconcileBillingEvent(db, config, event, Math.floor(Date.now() / 1000), retryThrough))
        continue
    }
    catch {
      // A provider failure leaves this event pending. Other events can continue.
    }
    deferred++
  }
  return deferred
}
