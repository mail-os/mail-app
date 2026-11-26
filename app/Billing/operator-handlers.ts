import type { Stripe } from '@stacksjs/payments'
import { stripe } from '@stacksjs/payments'
import { readJsonBody } from '@stacksjs/router'
import type { HostedBillingConfig } from './config'
import { billingRoute, json, problem } from './handlers'
import type { BillingStore, RefundOperation } from './store'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const invoicePattern = /^in_[a-z0-9]{1,96}$/i
const chargePattern = /^ch_[a-z0-9]{1,96}$/i
const refundRetrySeconds = 23 * 60 * 60
const definitiveRefusals = new Set(['charge_already_refunded', 'charge_disputed', 'refund_amount_too_large'])

function authorizedOperator(account: string): boolean {
  return uuid.test(account) && Boolean(process.env.MAIL_BILLING_OPERATOR_ACCOUNTS?.split(',').some(value => value.trim() === account))
}

function id(value: string | { id: string } | null | undefined): string | undefined {
  return typeof value === 'string' ? value : value?.id
}

function providerCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

interface SelectedCharge {
  account: string
  invoice: string
  charge: string
}

function selectedCharge(value: unknown): SelectedCharge | undefined {
  if (value && typeof value === 'object' && 'account' in value && typeof value.account === 'string' && uuid.test(value.account)
    && 'invoice' in value && typeof value.invoice === 'string' && invoicePattern.test(value.invoice)
    && 'charge' in value && typeof value.charge === 'string' && chargePattern.test(value.charge))
    return { account: value.account, invoice: value.invoice, charge: value.charge }
}

async function verifiedCharge(config: HostedBillingConfig, db: BillingStore, selected: SelectedCharge): Promise<Stripe.Charge | undefined> {
  const customer = db.customer(selected.account)?.customer
  if (!customer)
    return
  try {
    const invoice = await stripe.invoices.retrieve(selected.invoice)
    const subscription = id(invoice.parent?.subscription_details?.subscription)
    if (invoice.id !== selected.invoice || invoice.livemode !== false || id(invoice.customer) !== customer || invoice.status !== 'paid'
      || !subscription || !db.ownsPaidSubscription(selected.account, subscription))
      return

    const prices = Object.values(config.prices)
    let hasMailItem = false
    for await (const line of stripe.invoices.listLineItems(invoice.id, { limit: 100 })) {
      if (line.livemode !== false || line.invoice !== invoice.id || !line.parent?.subscription_item_details
        || !prices.includes(id(line.pricing?.price_details?.price) ?? ''))
        return
      hasMailItem = true
    }
    if (!hasMailItem)
      return

    const charge = await stripe.charges.retrieve(selected.charge)
    if (charge.id !== selected.charge || charge.livemode !== false || id(charge.customer) !== customer || charge.currency !== invoice.currency
      || !charge.paid || !charge.captured || charge.status !== 'succeeded'
      || !Number.isSafeInteger(charge.amount_captured) || charge.amount_captured <= 0
      || !Number.isSafeInteger(charge.amount_refunded) || charge.amount_refunded < 0 || charge.amount_refunded > charge.amount_captured)
      return

    const intent = id(charge.payment_intent)
    let credited = 0
    for await (const entry of stripe.invoicePayments.list({ invoice: invoice.id, status: 'paid', limit: 100 })) {
      const payment = entry.payment
      if (entry.livemode !== false || id(entry.invoice) !== invoice.id || entry.status !== 'paid' || entry.currency !== charge.currency)
        return
      if ((intent && payment.type === 'payment_intent' && id(payment.payment_intent) === intent)
        || (!intent && payment.type === 'charge' && id(payment.charge) === charge.id)) {
        if (entry.amount_paid === null || !Number.isSafeInteger(entry.amount_paid) || entry.amount_paid < 0)
          return
        credited += entry.amount_paid
      }
    }
    // Refunding a charge is only safe when the selected invoice received the entire charge.
    // This also excludes PaymentIntents shared between invoices from the operator workflow.
    if (credited === charge.amount_captured)
      return charge
  }
  catch (error) {
    if (providerCode(error) !== 'resource_missing')
      throw error
  }
}

async function refundsFor(charge: Stripe.Charge): Promise<Stripe.Refund[]> {
  const refunds: Stripe.Refund[] = []
  for await (const refund of stripe.refunds.list({ charge: charge.id, limit: 100 })) {
    if (id(refund.charge) !== charge.id || refund.currency !== charge.currency || !Number.isSafeInteger(refund.amount) || refund.amount <= 0)
      throw new Error('Stripe returned an unrelated refund.')
    refunds.push(refund)
  }
  return refunds
}

function remainingAmount(charge: Stripe.Charge, refunds: Stripe.Refund[]): number {
  const reserved = refunds.reduce((total, refund) =>
    refund.status === 'failed' || refund.status === 'canceled' ? total : total + refund.amount, 0)
  return Math.max(0, charge.amount_captured - Math.max(charge.amount_refunded, reserved))
}

export const inspectBillingPayment = billingRoute(async (request, config, db, operator) => {
  if (!authorizedOperator(operator))
    return problem(403, 'Billing operator access is required.')
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
    return problem(415, 'Send the payment selection as JSON.')
  const selected = selectedCharge(await readJsonBody(request.clone(), 4096))
  if (!selected)
    return problem(400, 'Select a Mail account, invoice, and charge.')
  const charge = await verifiedCharge(config, db, selected)
  if (!charge)
    return problem(404, 'Mail could not verify this payment.')
  const refunds = await refundsFor(charge)
  const remaining = remainingAmount(charge, refunds)
  const disputes = []
  for await (const dispute of stripe.disputes.list({ charge: charge.id, limit: 100 })) {
    if (dispute.livemode !== false || id(dispute.charge) !== charge.id || dispute.currency !== charge.currency)
      throw new Error('Stripe returned an unrelated dispute.')
    disputes.push({ id: dispute.id, amount: dispute.amount, status: dispute.status, reason: dispute.reason, responseDueAt: dispute.evidence_details.due_by || null })
  }
  return json(200, {
    currency: charge.currency,
    captured: charge.amount_captured,
    refundable: charge.disputed ? 0 : remaining,
    status: charge.disputed ? 'disputed' : remaining === 0 ? 'refunded' : 'refundable',
    disputes,
    history: db.refundAudit(selected.account, selected.invoice, selected.charge),
  })
})

function refundResponse(operation: RefundOperation): Response {
  if (operation.status === 'rejected')
    return problem(409, 'Stripe refused this refund. Review the current payment before starting another request.')
  return json(200, { operation: operation.id, refund: operation.refund, status: operation.status })
}

function saveRefund(db: BillingStore, operation: RefundOperation, charge: Stripe.Charge, refund: Stripe.Refund): Response {
  if (id(refund.charge) !== charge.id || refund.amount !== operation.amount || refund.currency !== charge.currency
    || refund.metadata?.mail_refund_operation !== operation.id)
    throw new Error('Stripe returned an unrelated refund.')
  return refundResponse(db.recordRefund(operation.id, refund.id, refund.status ?? 'unknown', Math.floor(Date.now() / 1000)))
}

export const refundBillingPayment = billingRoute(async (request, config, db, operator) => {
  if (!authorizedOperator(operator))
    return problem(403, 'Billing operator access is required.')
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
    return problem(415, 'Send the refund request as JSON.')
  const data = await readJsonBody(request.clone(), 4096)
  const selected = selectedCharge(data)
  if (!selected || !data || typeof data !== 'object' || !('operation' in data) || typeof data.operation !== 'string' || !uuid.test(data.operation)
    || !('amount' in data) || typeof data.amount !== 'number' || !Number.isSafeInteger(data.amount) || data.amount <= 0
    || !('reason' in data) || typeof data.reason !== 'string' || !data.reason.trim() || data.reason.length > 240 || /[\u0000-\u001F\u007F]/u.test(data.reason))
    return problem(400, 'Provide the payment, request ID, amount in minor units, and an operator reason.')

  const reason = data.reason.trim()
  const matches = (operation: RefundOperation) => operation.operator === operator && operation.account === selected.account
    && operation.invoice === selected.invoice && operation.charge === selected.charge && operation.amount === data.amount && operation.reason === reason
  let operation = db.refundOperation(data.operation)
  if (operation && !matches(operation))
    return problem(409, 'This request ID is already assigned to a different refund.')
  const charge = await verifiedCharge(config, db, selected)
  if (!charge)
    return problem(404, 'Mail could not verify this payment.')
  if (operation?.refund)
    return saveRefund(db, operation, charge, await stripe.refunds.retrieve(operation.refund))
  if (operation?.status)
    return refundResponse(operation)

  const refunds = await refundsFor(charge)
  const now = Math.floor(Date.now() / 1000)
  if (!operation) {
    if (charge.disputed)
      return problem(409, 'Review the dispute before refunding this payment.')
    const remaining = remainingAmount(charge, refunds)
    if (remaining === 0 || data.amount > remaining)
      return problem(409, 'The requested amount exceeds the remaining refundable amount.')
    operation = db.reserveRefund({ ...selected, id: data.operation, operator, amount: data.amount, reason, created_at: now })
    if (!operation)
      return problem(409, 'Resolve the pending refund for this charge first.')
    if (!matches(operation))
      return problem(409, 'This request ID is already assigned to a different refund.')
  }

  const recovered = refunds.find(refund => refund.metadata?.mail_refund_operation === operation!.id)
  if (recovered)
    return saveRefund(db, operation, charge, recovered)
  if (operation.refund)
    return saveRefund(db, operation, charge, await stripe.refunds.retrieve(operation.refund))
  if (operation.status)
    return refundResponse(operation)
  if (now - operation.created_at >= refundRetrySeconds)
    return problem(409, 'Review this pending refund in Stripe before taking another action.')

  try {
    const refund = await stripe.refunds.create({ charge: operation.charge, amount: operation.amount, metadata: { mail_refund_operation: operation.id } }, {
      idempotencyKey: `mail-refund:${operation.id}`,
    })
    return saveRefund(db, operation, charge, refund)
  }
  catch (error) {
    if (definitiveRefusals.has(providerCode(error) ?? ''))
      return refundResponse(db.recordRefund(operation.id, null, 'rejected', now))
    throw error
  }
})
