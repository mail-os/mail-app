import { join, resolve } from 'node:path'
import type { HostedBillingConfig } from '../app/Billing/config'
import { hostedBillingConfig } from '../app/Billing/config'
import { checkRecoveryAuthority } from './check-hosted-recovery-authority'
import { checkStripeRecovery } from './check-hosted-stripe-recovery'
import { verifyCheckpoint } from './hosted-recovery-checkpoint'

export async function checkHostedReopen(original: string, candidate: string, reference: string, config: HostedBillingConfig) {
  const backup = await verifyCheckpoint(resolve(original))
  const authority = await checkRecoveryAuthority(candidate, reference)
  const captured = Date.parse(backup.capturedAt)
  if (backup.paidDomain !== authority.paidDomain
    || captured > Date.parse(authority.candidateCapturedAt) || captured > Date.parse(authority.referenceCapturedAt))
    throw new Error('Use the original backup and its later recovery and authority checkpoints from the same Mail installation.')

  const stripe = authority.discrepancies.length === 0
    ? await checkStripeRecovery(join(candidate, 'billing.sqlite'), backup.capturedAt, config)
    : null
  return {
    version: 1,
    state: stripe?.state === 'stripe_matches_restored_ledger' ? 'reopen_checks_passed' : 'reconciliation_required',
    originalCapturedAt: backup.capturedAt,
    authority,
    stripe,
  }
}

if (import.meta.main) {
  const [original, candidate, reference, ...extra] = Bun.argv.slice(2)
  try {
    if (!original || !candidate || !reference || extra.length)
      throw new Error('Supply the original backup, sealed recovery candidate, and authority reference directories.')
    const config = hostedBillingConfig()
    if (!config)
      throw new Error('Load the hosted Mail sandbox configuration.')
    const report = await checkHostedReopen(original, candidate, reference, config)
    console.log(JSON.stringify(report, null, 2))
    process.exitCode = report.state === 'reopen_checks_passed' ? 0 : 1
  }
  catch {
    // Stripe errors can contain details from the provider response.
    console.error('The hosted reopen check could not complete. Verify checkpoint order, integrity, and sandbox configuration.')
    process.exitCode = 2
  }
}
