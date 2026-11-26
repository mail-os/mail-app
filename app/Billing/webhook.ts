import type { Stripe } from '@stacksjs/payments'
import { constructEvent } from '@stacksjs/payments'
import { readTextBody, RequestBodyError } from '@stacksjs/router'
import { hostedBillingConfig } from './config'
import { billingEventTypes, reconcileBillingEvent, recordedBillingEvent } from './reconciliation'
import { billingStore } from './store'

export async function reconcileStripeBilling(request: Request): Promise<Response> {
  const config = hostedBillingConfig()
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  if (!config || !secret?.startsWith('whsec_'))
    return new Response(null, { status: 503 })

  const signature = request.headers.get('Stripe-Signature')
  if (!signature)
    return new Response(null, { status: 400 })

  let event: Stripe.Event
  try {
    event = await constructEvent(await readTextBody(request), signature, secret)
  }
  catch (error) {
    return new Response(null, { status: error instanceof RequestBodyError ? error.status : 400 })
  }

  if (event.livemode !== false || event.account)
    return new Response(null, { status: 400 })
  if (event.type === 'charge.dispute.created' || event.type === 'charge.dispute.updated' || event.type === 'charge.dispute.closed') {
    const dispute = event.data?.object
    const charge = typeof dispute?.charge === 'string' ? dispute.charge : dispute?.charge?.id
    if (typeof event.id !== 'string' || !event.id.startsWith('evt_') || !Number.isSafeInteger(event.created)
      || dispute?.livemode !== false || typeof dispute.id !== 'string' || !charge || typeof dispute.status !== 'string')
      return new Response(null, { status: 400 })
    try {
      billingStore(config.database).recordDisputeEvent({ id: event.id, dispute: dispute.id, charge,
        kind: event.type, status: dispute.status, occurred_at: event.created })
      return new Response(null, { status: 204 })
    }
    catch {
      return new Response(null, { status: 503 })
    }
  }
  if (!billingEventTypes.includes(event.type))
    return new Response(null, { status: 204 })

  const receipt = recordedBillingEvent(event)
  if (!receipt)
    return new Response(null, { status: 400 })

  try {
    const db = billingStore(config.database)
    const now = Math.floor(Date.now() / 1000)
    const reconciled = await reconcileBillingEvent(db, config, receipt, now)
    return new Response(null, { status: reconciled ? 204 : 503 })
  }
  catch {
    // Keep the event pending and the last verified access intact. Stripe will
    // retry; this webhook never calls the mailbox provisioner.
    return new Response(null, { status: 503 })
  }
}
