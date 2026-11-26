import { constants, Database } from 'bun:sqlite'
import { existsSync, lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { awaitConfig } from '@stacksjs/config'
import type { Stripe } from '@stacksjs/payments'
import { stripe } from '@stacksjs/payments'
import type { HostedBillingConfig } from '../app/Billing/config'
import { hostedBillingConfig } from '../app/Billing/config'
import { billingEventTypes, paidCapacity, recordedBillingEvent } from '../app/Billing/reconciliation'
import type { RecordedBillingEvent } from '../app/Billing/store'
import { verifyCheckpoint } from './hosted-recovery-checkpoint'

interface Binding {
  account: string
  key: string
  customer: string | null
  subscription: string | null
  invoice: string | null
  seats: number
  paid_through: number
  attempt: string | null
  session: string | null
}

interface Discrepancy {
  check: string
  account?: string
  customer?: string
  event?: string
}

const mailCustomerRequest = /^mail-customer:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const eventHistorySeconds = 30 * 86_400

function hasMailCheckoutMarker(object: Stripe.Event.Data.Object): boolean {
  return 'metadata' in object && Boolean(object.metadata?.mail_billing_attempt)
}

function missingAtStripe(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'resource_missing'
}

export async function checkStripeRecovery(ledger: string, capturedAt: string, config: HostedBillingConfig, now = Math.floor(Date.now() / 1000)) {
  if (!process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_'))
    throw new Error('Use the hosted Mail Stripe sandbox credentials.')
  const since = Math.floor(Date.parse(capturedAt) / 1000)
  if (!Number.isSafeInteger(since) || since > now || now - since >= eventHistorySeconds)
    throw new Error('The checkpoint is outside Stripe’s available event history.')

  const file = resolve(ledger)
  const info = lstatSync(file)
  if (!info.isFile() || (info.mode & 0o077) !== 0 || ['-wal', '-shm', '-journal'].some(suffix => existsSync(file + suffix)))
    throw new Error('Use a complete private SQLite copy of the restored billing ledger.')
  const uri = pathToFileURL(file).href + '?mode=ro&immutable=1'
  using db = new Database(uri, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI)
  db.exec('PRAGMA trusted_schema = OFF')
  if (db.query<{ quick_check: string }, []>('PRAGMA quick_check(1)').get()?.quick_check !== 'ok')
    throw new Error('The restored billing ledger failed SQLite verification.')

  const bindings = db.query<Binding, []>(`
    SELECT c.account,c.key,c.customer,e.subscription,e.invoice,COALESCE(e.seats,0) AS seats,
           COALESCE(e.paid_through,0) AS paid_through,t.id AS attempt,t.session
    FROM billing_customer c
    LEFT JOIN billing_entitlement e ON e.account=c.account
    LEFT JOIN billing_checkout t ON t.account=c.account
    ORDER BY c.account
  `).all()
  const byCustomer = new Map(bindings.filter(binding => binding.customer).map(binding => [binding.customer!, binding]))
  const byKey = new Map(bindings.map(binding => [binding.key, binding]))
  const discrepancies: Discrepancy[] = []
  const replay: RecordedBillingEvent[] = []
  const receipt = db.query<{ kind: string, customer: string, processed_at: number | null }, [string]>(`
    SELECT kind, customer, processed_at FROM billing_event WHERE id=?
  `)
  const changes = ['customer.created', 'checkout.session.expired', ...billingEventTypes] satisfies Stripe.Event.Type[]
  await awaitConfig()
  for await (const event of stripe.events.list({ types: changes, created: { gte: since, lte: now }, limit: 100 })) {
    if (event.livemode !== false || event.account || !Number.isSafeInteger(event.created) || event.created < since || event.created > now)
      throw new Error('Stripe returned an event outside the selected sandbox window.')
    if (event.type === 'customer.created') {
      const key = event.request?.idempotency_key
      if (key && mailCustomerRequest.test(key)) {
        const binding = byKey.get(key.slice('mail-customer:'.length))
        const customer = event.data.object.id
        if (!binding || binding.customer !== customer)
          discrepancies.push({ check: 'mail_customer_missing_or_changed', account: binding?.account, customer, event: event.id })
      }
      continue
    }

    const row = recordedBillingEvent(event)
    if (!row) {
      if (hasMailCheckoutMarker(event.data.object))
        discrepancies.push({ check: 'mail_event_missing_customer', event: event.id })
      continue
    }
    const binding = byCustomer.get(row.customer)
    if (!binding) {
      if (hasMailCheckoutMarker(event.data.object))
        discrepancies.push({ check: 'mail_checkout_customer_missing', customer: row.customer, event: row.id })
      continue
    }
    if (!billingEventTypes.includes(event.type))
      continue
    const saved = receipt.get(row.id)
    if (saved && (saved.kind !== row.kind || saved.customer !== row.customer))
      throw new Error('A Stripe event conflicts with the restored receipt.')
    if (saved?.processed_at == null)
      replay.push(row)
  }

  for (const binding of bindings) {
    const { account, customer } = binding
    if (!customer) {
      discrepancies.push({ check: 'unbound_mail_account', account })
      continue
    }
    try {
      const current = await stripe.customers.retrieve(customer)
      if (current.id !== customer || current.deleted || current.livemode !== false) {
        discrepancies.push({ check: 'provider_customer_unavailable', account, customer })
        continue
      }
    }
    catch (error) {
      if (!missingAtStripe(error))
        throw error
      discrepancies.push({ check: 'provider_customer_unavailable', account, customer })
      continue
    }

    for await (const session of stripe.checkout.sessions.list({ customer, status: 'open', limit: 100 })) {
      if (session.livemode !== false || session.customer !== customer)
        throw new Error('Stripe returned an unrelated open checkout.')
      if (session.metadata?.mail_billing_attempt && (session.client_reference_id !== binding.attempt || session.id !== binding.session))
        discrepancies.push({ check: 'open_mail_checkout_missing_or_changed', account, customer })
    }
    const capacity = await paidCapacity(customer, config, now)
    if (capacity) {
      if (capacity.subscription !== binding.subscription || capacity.invoice !== binding.invoice
        || capacity.seats !== binding.seats || capacity.paid_through !== binding.paid_through)
        discrepancies.push({ check: 'paid_capacity_differs', account, customer })
    }
    else if (binding.seats > 0 && binding.paid_through + config.graceSeconds + config.readOnlySeconds > now) {
      discrepancies.push({ check: 'retained_paid_term_requires_review', account, customer })
    }
  }

  const listed = new Set(replay.map(event => event.id))
  const pending = db.query<RecordedBillingEvent, []>('SELECT id, kind, customer FROM billing_event WHERE processed_at IS NULL ORDER BY id').all()
  for (const event of pending) {
    if (byCustomer.has(event.customer) && !listed.has(event.id))
      discrepancies.push({ check: 'pending_receipt_outside_replay_window', customer: event.customer, event: event.id })
  }

  const after = lstatSync(file)
  if (after.ino !== info.ino || after.dev !== info.dev || after.ctimeMs !== info.ctimeMs
    || ['-wal', '-shm', '-journal'].some(suffix => existsSync(file + suffix)))
    throw new Error('The restored billing ledger changed during verification.')

  return {
    version: 1,
    state: replay.length || discrepancies.length ? 'reconciliation_required' : 'stripe_matches_restored_ledger',
    capturedAt,
    checkedThrough: new Date(now * 1000).toISOString(),
    checkedCustomers: byCustomer.size,
    eventsToReplay: replay.reverse(),
    discrepancies,
  }
}

if (import.meta.main) {
  const [directory, workingLedger, ...extra] = Bun.argv.slice(2)
  try {
    if (!directory || extra.length)
      throw new Error('Supply the sealed checkpoint directory and, optionally, a reconciled billing SQLite copy.')
    const config = hostedBillingConfig()
    if (!config)
      throw new Error('Load the hosted Mail sandbox configuration.')
    const checkpoint = await verifyCheckpoint(resolve(directory))
    const report = await checkStripeRecovery(workingLedger ?? join(directory, 'billing.sqlite'), checkpoint.capturedAt, config)
    console.log(JSON.stringify(report, null, 2))
    process.exitCode = report.state === 'reconciliation_required' ? 1 : 0
  }
  catch {
    // Provider errors can contain request details, so keep stdout and stderr free of raw Stripe responses.
    console.error('Stripe recovery verification could not complete. Check the sealed checkpoint, private ledger, sandbox configuration, and event history.')
    process.exitCode = 2
  }
}
