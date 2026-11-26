import { constants, Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { awaitConfig } from '@stacksjs/config'
import type { HostedBillingConfig } from '../app/Billing/config'
import { hostedBillingConfig } from '../app/Billing/config'
import { paidCapacity } from '../app/Billing/reconciliation'

interface Assignment {
  account: string
  provisioned_at: number | null
  renewal_decision: string | null
  retained_access: number
  lease_id: string | null
  service_until: number | null
  read_until: number | null
  pending_access_service_until: number | null
  pending_access_read_until: number | null
}

interface BillingReview {
  customer: string
  subscription: string
  invoice: string
  seats: number
  paid_through: number
  entitlement_revision: number
  review_invoice: string
  review_revision: number
  review_applied_at: number
  renew: string
  mailboxes: string
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const caseReference = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export async function checkHostedMailboxBilling(input: {
  ledger: string
  caseRef: string
  mailboxId: string
  peerId: string
  reviewId: string
}, config: HostedBillingConfig, now = Math.floor(Date.now() / 1000)) {
  const { ledger, caseRef, mailboxId, peerId, reviewId } = input
  if (!process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_'))
    throw new Error('Load the hosted Mail Stripe sandbox configuration.')
  if (!caseReference.test(caseRef) || ![mailboxId, peerId, reviewId].every(id => uuid.test(id)) || mailboxId === peerId)
    throw new Error('Supply the case reference and distinct mailbox assignments from the approved renewal review.')

  const file = resolve(ledger)
  const info = lstatSync(file)
  if (!info.isFile() || (info.mode & 0o077) !== 0 || ['-wal', '-shm', '-journal'].some(suffix => existsSync(file + suffix)))
    throw new Error('Use a complete private SQLite copy of the billing ledger.')
  const uri = pathToFileURL(file).href + '?mode=ro&immutable=1'
  using db = new Database(uri, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI)
  db.exec('PRAGMA trusted_schema = OFF')
  if (db.query<{ quick_check: string }, []>('PRAGMA quick_check(1)').get()?.quick_check !== 'ok')
    throw new Error('The billing ledger failed SQLite verification.')

  const assignment = db.query<Assignment, [string]>(`
    SELECT account, provisioned_at, renewal_decision, retained_access, lease_id,
           service_until, read_until, pending_access_service_until, pending_access_read_until
    FROM billing_mailbox WHERE id = ?
  `)
  const target = assignment.get(mailboxId)
  const peer = assignment.get(peerId)
  if (!target || !peer || target.account !== peer.account || target.renewal_decision !== reviewId
    || peer.renewal_decision !== null || target.service_until === null || target.read_until === null
    || [target, peer].some(row => row.provisioned_at === null || row.retained_access !== 0
      || row.lease_id !== null || row.pending_access_service_until !== null || row.pending_access_read_until !== null))
    throw new Error('The ledger does not show a settled exclusion and a renewing peer in the same account.')

  const billing = db.query<BillingReview, [string, string]>(`
    SELECT c.customer, e.subscription, e.invoice, e.seats, e.paid_through, e.revision AS entitlement_revision,
           r.invoice AS review_invoice, r.entitlement_revision AS review_revision, r.applied_at AS review_applied_at,
           r.renew, r.mailboxes
    FROM billing_customer c
    JOIN billing_entitlement e ON e.account = c.account
    JOIN billing_seat_review r ON r.account = c.account AND r.id = ?
    WHERE c.account = ? AND c.customer IS NOT NULL AND e.subscription IS NOT NULL AND e.invoice IS NOT NULL
          AND e.review_from IS NULL
  `).get(reviewId, target.account)
  if (!billing || billing.review_applied_at > now || billing.review_revision > billing.entitlement_revision
    || db.query('SELECT 1 FROM billing_event WHERE customer = ? AND processed_at IS NULL LIMIT 1').get(billing.customer))
    throw new Error('The approved review or current billing projection is unavailable or unsettled.')
  const roster = JSON.parse(billing.mailboxes) as Array<{ id: string, renew: boolean, service_until: number, read_until: number }>
  const renew = JSON.parse(billing.renew) as string[]
  const [reviewedTarget, ...duplicateTargets] = roster.filter(row => row.id === mailboxId)
  const [reviewedPeer, ...duplicatePeers] = roster.filter(row => row.id === peerId)
  if (duplicateTargets.length || duplicatePeers.length || reviewedTarget?.renew !== false || renew.includes(mailboxId)
    || reviewedPeer?.renew !== true || !renew.includes(peerId)
    || target.service_until !== reviewedTarget.service_until || target.read_until !== reviewedTarget.read_until)
    throw new Error('The approved receipt does not bind this mailbox and peer to opposite renewal decisions.')

  await awaitConfig()
  const capacity = await paidCapacity(billing.customer, config, now)
  if (!capacity || capacity.subscription !== billing.subscription || capacity.invoice !== billing.invoice
    || capacity.seats !== billing.seats || capacity.paid_through !== billing.paid_through)
    throw new Error('Stripe sandbox does not match the retained entitlement for this case.')

  const evidence = {
    version: 1,
    state: 'mailbox_renewal_excluded',
    caseRef,
    mailboxId,
    peerId,
    reviewId,
    reviewedAt: billing.review_applied_at,
    reviewRevision: billing.review_revision,
    entitlementRevision: billing.entitlement_revision,
    serviceUntil: target.service_until,
    readUntil: target.read_until,
    paidSeats: billing.seats,
    paidThrough: billing.paid_through,
    checkedAt: now,
  }
  return {
    ...evidence,
    evidenceSha256: createHash('sha256').update(JSON.stringify([evidence, billing.customer, billing.review_invoice,
      capacity.subscription, capacity.invoice])).digest('hex'),
  }
}

if (import.meta.main) {
  const [ledger, caseRef, mailboxId, peerId, reviewId, ...extra] = Bun.argv.slice(2)
  try {
    const config = hostedBillingConfig()
    if (!config || !ledger || !caseRef || !mailboxId || !peerId || !reviewId || extra.length)
      throw new Error('The check requires a private ledger copy and the case, mailbox, peer, and review references.')
    console.log(JSON.stringify(await checkHostedMailboxBilling({ ledger, caseRef, mailboxId, peerId, reviewId }, config), null, 2))
  }
  catch {
    // Provider and SQLite errors can contain private identifiers or paths.
    console.error('Billing evidence could not be verified. Check the private ledger, approved review, and Stripe sandbox state.')
    process.exitCode = 1
  }
}
