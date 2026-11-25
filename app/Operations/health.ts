import { timingSafeEqual } from 'node:crypto'
import { hostedBillingConfig, hostedPaidMailboxConfig } from '../Billing/config'
import { billingStore } from '../Billing/store'
import { loadProvisioningClient } from '../Provisioning/client'
import { freeSignupConfig } from '../Signup/config'
import { signupStore } from '../Signup/store'

const overdueAfter = 15 * 60
const tokenPattern = /^[a-f0-9]{64}$/
const names = [
  'provisioning_listener', 'free_provisioning_backlog', 'paid_provisioning_backlog',
  'billing_webhook_backlog', 'billing_reconciliation', 'billing_mailbox_access',
] as const
type Check = { status: 'healthy' | 'degraded' | 'disabled' | 'unavailable', count?: number }

function backlog(count: number): Check {
  return { status: count ? 'degraded' : 'healthy', count }
}

export async function hostedOperationsHealth(request: Request): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store' }
  const token = process.env.MAIL_OPERATIONS_TOKEN
  if (!token || !tokenPattern.test(token))
    return new Response(null, { status: 404, headers })
  const supplied = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
  if (!supplied || request.headers.has('Origin') || request.headers.has('Cookie')
    || !timingSafeEqual(Buffer.from(token), Buffer.from(supplied))) {
    return new Response(null, { status: 401, headers })
  }

  const now = Math.floor(Date.now() / 1000)
  const before = now - overdueAfter
  const wantsFree = process.env.MAIL_FREE_SIGNUP_ENABLED === 'true'
  const wantsPaid = process.env.MAIL_HOSTED_PAID_MAILBOXES_ENABLED === 'true'
  const wantsBilling = process.env.MAIL_HOSTED_BILLING_ENABLED === 'true'
  const free = freeSignupConfig()
  const paid = hostedPaidMailboxConfig()
  const billing = hostedBillingConfig()
  const checks = Object.fromEntries(names.map(name => [name, { status: 'disabled' }])) as Record<typeof names[number], Check>
  const unavailable: Check = { status: 'unavailable' }

  if (wantsFree) {
    checks.free_provisioning_backlog = unavailable
    try {
      if (free)
        checks.free_provisioning_backlog = backlog(signupStore(free.database).staleProvisioning(before))
    }
    catch { /* The monitor returns a fixed check identifier. */ }
  }

  if (wantsBilling || wantsPaid) {
    if (wantsPaid) {
      checks.paid_provisioning_backlog = unavailable
      checks.billing_mailbox_access = unavailable
    }
    checks.billing_webhook_backlog = unavailable
    checks.billing_reconciliation = unavailable
    try {
      if (billing) {
        const observed = billingStore(billing.database).operations(before)
        checks.billing_webhook_backlog = backlog(observed.staleEvents)
        const current = observed.checkedAt !== null && observed.checkedAt > before && observed.checkedAt <= now
        checks.billing_reconciliation = { status: current ? 'healthy' : 'degraded' }
        if (wantsPaid && paid) {
          checks.paid_provisioning_backlog = backlog(observed.staleMailboxes)
          checks.billing_mailbox_access = observed.staleAccess || current ? backlog(observed.staleAccess) : unavailable
        }
      }
    }
    catch { /* Keep unavailable checks explicit. */ }
  }

  if (wantsFree || wantsPaid) {
    checks.provisioning_listener = unavailable
    if ((!wantsFree || free) && (!wantsPaid || paid)) {
      const targets = new Map([free, paid].filter(config => config !== undefined).map(config => [config.domain, config]))
      const probes = await Promise.allSettled([...targets.values()].map(loadProvisioningClient))
      if (probes.length && probes.every(result => result.status === 'fulfilled'))
        checks.provisioning_listener = { status: 'healthy' }
    }
  }
  return Response.json({ schema: 1, checked_at: now, checks }, { headers })
}
