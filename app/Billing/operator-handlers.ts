import type { Stripe } from '@stacksjs/payments'
import { stripe } from '@stacksjs/payments'
import { readJsonBody } from '@stacksjs/router'
import { createHash } from 'node:crypto'
import { loadProvisioningClient, provisioningErrorCode } from '../Provisioning/client'
import type { HostedBillingConfig } from './config'
import { hostedPaidMailboxConfig } from './config'
import { billingRoute, json, problem } from './handlers'
import { paidCapacity } from './reconciliation'
import type { BillingStore, DisputeDecision, RefundOperation } from './store'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const invoicePattern = /^in_[a-z0-9]{1,96}$/i
const chargePattern = /^ch_[a-z0-9]{1,96}$/i
const disputePattern = /^(?:du|dp)_[a-z0-9]{1,96}$/i
const providerRetrySeconds = 23 * 60 * 60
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

function belongsToCharge(dispute: Stripe.Dispute, charge: Stripe.Charge): boolean {
  return dispute.livemode === false && id(dispute.charge) === charge.id && dispute.currency === charge.currency
}

function awaitingDisputeDecision(dispute: Stripe.Dispute, now: number): boolean {
  return dispute.status === 'needs_response' && !dispute.evidence_details.past_due && !dispute.evidence_details.has_evidence
    && dispute.evidence_details.submission_count === 0 && (dispute.evidence_details.due_by ?? 0) > now
}

export const inspectSeatReview = billingRoute(async (request, _config, db, operator) => {
  if (!authorizedOperator(operator))
    return problem(403, 'Billing operator access is required.')
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
    return problem(415, 'Send the account as JSON.')
  const data = await readJsonBody(request.clone(), 1024)
  if (!data || typeof data !== 'object' || !('account' in data) || typeof data.account !== 'string' || !uuid.test(data.account))
    return problem(400, 'Select a Mail billing account.')
  const review = db.seatReview(data.account, Math.floor(Date.now() / 1000))
  if (!review)
    return problem(404, 'This account has no paid seat review.')
  return json(200, {
    review: review.review, revision: review.entitlement.revision, seats: review.entitlement.seats,
    paidThrough: review.entitlement.paid_through, blocked: review.blocked, mailboxes: review.mailboxes,
  })
})

export const approveSeatReview = billingRoute(async (request, config, db, operator) => {
  if (!authorizedOperator(operator))
    return problem(403, 'Billing operator access is required.')
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
    return problem(415, 'Send the seat decision as JSON.')
  const data = await readJsonBody(request.clone(), 8_192)
  if (!data || typeof data !== 'object'
    || !('account' in data) || typeof data.account !== 'string' || !uuid.test(data.account)
    || !('operation' in data) || typeof data.operation !== 'string' || !uuid.test(data.operation)
    || !('review' in data) || typeof data.review !== 'string' || !/^[a-f0-9]{64}$/.test(data.review)
    || !('renew' in data) || !Array.isArray(data.renew) || data.renew.length > config.maxSeats
    || !data.renew.every(id => typeof id === 'string' && uuid.test(id))
    || !('reason' in data) || typeof data.reason !== 'string' || !data.reason.trim() || data.reason.length > 240
    || /[\u0000-\u001F\u007F]/u.test(data.reason) || !('confirm' in data) || data.confirm !== true)
    return problem(400, 'Supply the reviewed roster, request ID, reason, and confirmation.')

  const now = Math.floor(Date.now() / 1000)
  const decision = { id: data.operation, account: data.account, operator, review: data.review, renew: data.renew, reason: data.reason.trim() }
  const conflict = () => problem(409, 'The billing state or mailbox roster changed. Review it again before approving.')
  if (!db.seatReviewReceipt(decision.id)) {
    const state = db.seatReview(decision.account, now)
    if (!state || state.blocked || state.review !== decision.review || decision.renew.length !== state.entitlement.seats
      || new Set(decision.renew).size !== decision.renew.length
      || decision.renew.some(id => !state.mailboxes.some(mailbox => mailbox.id === id)))
      return conflict()
    const live = await paidCapacity(state.customer, config, now)
    if (!live || live.invoice !== state.entitlement.invoice || live.subscription !== state.entitlement.subscription
      || live.seats !== state.entitlement.seats || live.paid_through !== state.entitlement.paid_through)
      return conflict()
    const provisioning = hostedPaidMailboxConfig()
    if (!provisioning)
      return problem(503, 'Hosted provisioning is unavailable.')
    const client = await loadProvisioningClient(provisioning)
    try {
      for (const mailbox of state.mailboxes) {
        const current = await client.mailbox(mailbox.mailbox, mailbox.id)
        if (current.mailbox !== mailbox.mailbox || current.retired || !Number.isSafeInteger(current.revision) || current.revision < 1
          || current.access_window?.service_until !== mailbox.service_until || current.access_window?.read_until !== mailbox.read_until)
          return conflict()
      }
    }
    catch (error) {
      if (provisioningErrorCode(error) === 'mailbox_not_found')
        return conflict()
      throw error
    }
  }
  const receipt = db.approveSeatReview(decision, Math.floor(Date.now() / 1000))
  if (!receipt)
    return conflict()
  return json(200, { operation: receipt.id, operator: receipt.operator, revision: receipt.entitlement_revision,
    invoice: receipt.invoice, reason: receipt.reason, seats: receipt.seats, appliedAt: receipt.applied_at,
    mailboxes: JSON.parse(receipt.mailboxes) })
})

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
  const decisions = db.disputeAudit(selected.account, selected.invoice, selected.charge)
  const now = Math.floor(Date.now() / 1000)
  for await (const dispute of stripe.disputes.list({ charge: charge.id, limit: 100 })) {
    if (!belongsToCharge(dispute, charge))
      throw new Error('Stripe returned an unrelated dispute.')
    const alreadyDecided = decisions.some(decision => decision.dispute === dispute.id)
    disputes.push({
      id: dispute.id, amount: dispute.amount, status: dispute.status, reason: dispute.reason,
      responseDueAt: dispute.evidence_details.due_by || null,
      actions: !alreadyDecided && awaitingDisputeDecision(dispute, now) ? ['submit_evidence', 'accept'] : [],
    })
  }
  return json(200, {
    currency: charge.currency,
    captured: charge.amount_captured,
    refundable: charge.disputed ? 0 : remaining,
    status: charge.disputed ? 'disputed' : remaining === 0 ? 'refunded' : 'refundable',
    disputes,
    disputeHistory: decisions,
    disputeEvents: db.disputeEvents(selected.account, selected.invoice, selected.charge),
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
  if (now - operation.created_at >= providerRetrySeconds)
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

export const decideBillingDispute = billingRoute(async (request, config, db, operator) => {
  if (!authorizedOperator(operator))
    return problem(403, 'Billing operator access is required.')
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
    return problem(415, 'Send the dispute decision as JSON.')
  const data = await readJsonBody(request.clone(), 16_384)
  const selected = selectedCharge(data)
  if (!selected || !data || typeof data !== 'object' || !('operation' in data) || typeof data.operation !== 'string' || !uuid.test(data.operation)
    || !('dispute' in data) || typeof data.dispute !== 'string' || !disputePattern.test(data.dispute)
    || !('reason' in data) || typeof data.reason !== 'string' || !data.reason.trim() || data.reason.length > 240 || /[\u0000-\u001F\u007F]/u.test(data.reason)
    || !('action' in data) || (data.action !== 'submit_evidence' && data.action !== 'accept') || !('confirm' in data) || data.confirm !== true)
    return problem(400, 'Provide the dispute, request ID, operator reason, and confirmed decision.')
  const evidence = 'evidence' in data && typeof data.evidence === 'string' ? data.evidence.trim() : undefined
  if ((data.action === 'submit_evidence' && (!evidence || evidence.length > 8_000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(evidence)))
    || (data.action === 'accept' && 'evidence' in data))
    return problem(400, 'Supply reviewed evidence text when submitting evidence.')

  const reason = data.reason.trim()
  const evidenceDigest = evidence ? createHash('sha256').update(evidence).digest('hex') : null
  const matches = (decision: DisputeDecision) => decision.operator === operator && decision.account === selected.account
    && decision.invoice === selected.invoice && decision.charge === selected.charge && decision.dispute === data.dispute
    && decision.action === data.action && decision.reason === reason && decision.evidence_digest === evidenceDigest
  let decision = db.disputeDecision(data.operation)
  if (decision && !matches(decision))
    return problem(409, 'This request ID is already assigned to a different dispute decision.')

  const charge = await verifiedCharge(config, db, selected)
  if (!charge)
    return problem(404, 'Mail could not verify this payment.')
  let dispute: Stripe.Dispute
  try {
    dispute = await stripe.disputes.retrieve(data.dispute)
  }
  catch (error) {
    if (providerCode(error) === 'resource_missing')
      return problem(404, 'Mail could not verify this dispute.')
    throw error
  }
  if (dispute.id !== data.dispute || !belongsToCharge(dispute, charge))
    return problem(404, 'Mail could not verify this dispute.')

  const now = Math.floor(Date.now() / 1000)
  if (!decision) {
    if (!awaitingDisputeDecision(dispute, now))
      return problem(409, 'Stripe is no longer accepting an initial response to this dispute.')
    decision = db.reserveDisputeDecision({ ...selected, id: data.operation, operator, dispute: dispute.id,
      action: data.action, reason, evidence_digest: evidenceDigest, created_at: now })
    if (!decision)
      return problem(409, 'A decision was already started for this dispute.')
    if (!matches(decision))
      return problem(409, 'This request ID is already assigned to a different dispute decision.')
  }
  const result = (status: string) => json(200, { operation: data.operation, dispute: data.dispute, action: data.action, status })
  if (decision.completed_at !== null)
    return result(dispute.status)

  if (data.action === 'submit_evidence' && dispute.metadata.mail_dispute_operation === decision.id
    && dispute.evidence_details.submission_count > 0) {
    db.completeDisputeDecision(decision.id, dispute.status, now)
    return result(dispute.status)
  }
  if (now - decision.created_at >= providerRetrySeconds)
    return problem(409, 'Review this pending dispute decision in Stripe before taking another action.')

  const options = { idempotencyKey: `mail-dispute:${decision.id}` }
  const updated = data.action === 'accept'
    ? await stripe.disputes.close(dispute.id, {}, options)
    : await stripe.disputes.update(dispute.id, {
        evidence: { uncategorized_text: evidence! }, submit: true, metadata: { mail_dispute_operation: decision.id },
      }, options)
  if (updated.id !== dispute.id || !belongsToCharge(updated, charge)
    || (data.action === 'accept' ? updated.status !== 'lost'
      : updated.metadata.mail_dispute_operation !== decision.id || updated.evidence_details.submission_count < 1))
    throw new Error('Stripe did not confirm the dispute decision.')
  db.completeDisputeDecision(decision.id, updated.status, now)
  return result(updated.status)
})
