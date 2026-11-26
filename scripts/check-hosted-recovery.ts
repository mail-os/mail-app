import { constants, Database } from 'bun:sqlite'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hostedDomainPattern } from '../app/Provisioning/address'

interface RecoverySnapshots {
  accounts: string
  signup: string
  billing: string
  native: string
}

interface Discrepancy {
  check: string
  subject: string
}

const stores = ['accounts', 'signup', 'billing', 'native'] as const

export function checkHostedRecovery(snapshots: RecoverySnapshots, paidDomain: string) {
  if (paidDomain.length > 253 || !hostedDomainPattern.test(paidDomain))
    throw new Error('Supply the configured default paid mailbox domain in canonical form.')

  using db = new Database(':memory:', constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_URI)
  db.exec('PRAGMA trusted_schema = OFF')
  const files = new Set<string>()
  for (const store of stores) {
    const path = resolve(snapshots[store])
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat?.isFile() || ['-wal', '-shm', '-journal'].some(suffix => existsSync(path + suffix)))
      throw new Error(`Supply a complete offline SQLite copy for ${store}.`)
    const inode = `${stat.dev}:${stat.ino}`
    if (files.has(inode))
      throw new Error('Each recovery store must be supplied as a separate database.')
    files.add(inode)

    db.run(`ATTACH DATABASE ? AS ${store}`, [pathToFileURL(path).href + '?mode=ro&immutable=1'])
    const integrity = db.query<{ quick_check: string }, []>(`PRAGMA ${store}.quick_check(1)`).get()
    if (integrity?.quick_check !== 'ok')
      throw new Error(`SQLite verification failed for ${store}.`)
  }

  const hasRenewalDecisions = db.query<{ name: string }, []>('PRAGMA billing.table_info(billing_mailbox)').all()
    .some(column => column.name === 'renewal_decision')
  const renewalSeat = hasRenewalDecisions ? 'AND renewal_decision IS NULL' : ''
  const renewalReceiptCheck = hasRenewalDecisions ? `
    UNION ALL
    SELECT 'paid_renewal_decision_missing_or_changed', b.mailbox FROM billing.billing_mailbox b
    WHERE b.renewal_decision IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM billing.billing_seat_review r, json_each(r.mailboxes) m
      WHERE r.id = b.renewal_decision AND json_extract(m.value, '$.id') = b.id
        AND json_extract(m.value, '$.mailbox') = b.mailbox AND json_extract(m.value, '$.renew') = 0
        AND json_extract(m.value, '$.service_until') = b.service_until
        AND json_extract(m.value, '$.read_until') = b.read_until
    )
  ` : ''
  const discrepancies = db.query<Discrepancy, [string]>(`
    WITH expected AS (
      SELECT mailbox, id AS actor FROM signup.free_signups WHERE state = 'active'
      UNION ALL
      SELECT mailbox, id FROM billing.billing_mailbox WHERE provisioned_at IS NOT NULL
    ),
    stripe_accounts AS (
      SELECT account FROM billing.billing_customer
      UNION SELECT account FROM billing.billing_entitlement
      UNION SELECT account FROM billing.billing_mailbox
      UNION SELECT account FROM billing.billing_domain_claim
    )
    SELECT 'missing_or_changed_native_assignment' AS "check", e.mailbox AS subject
    FROM expected e
    WHERE NOT EXISTS (
      SELECT 1 FROM native.provisioned_mailboxes p
      JOIN native.users u ON u.id = p.user_id AND u.username = p.mailbox
      JOIN native.provisioning_operations initial ON initial.operation_id = e.actor
        AND initial.mailbox = e.mailbox AND initial.revision = 1
      JOIN native.provisioning_operations current ON current.operation_id = p.operation_id
        AND current.mailbox = p.mailbox AND current.revision = p.revision
      WHERE p.mailbox = e.mailbox AND p.actor = e.actor
    )
    UNION ALL
    SELECT 'duplicate_app_assignment', mailbox FROM expected GROUP BY mailbox HAVING count(*) > 1
    UNION ALL
    SELECT 'native_assignment_without_app_receipt', p.mailbox
    FROM native.provisioned_mailboxes p
    WHERE NOT EXISTS (SELECT 1 FROM expected e WHERE e.mailbox = p.mailbox AND e.actor = p.actor)
      AND NOT EXISTS (
        SELECT 1 FROM native.hosted_retired_mailboxes m
        JOIN native.users u ON u.id = m.user_id AND u.username = m.mailbox AND u.enabled = 0
        JOIN native.hosted_domain_retirements n ON n.id = m.retirement_id
        JOIN billing.billing_domain_retirement b ON b.native_id = n.id AND b.name = n.domain
          AND b.inventory_sha256 = n.inventory_sha256 AND b.completed_at IS NOT NULL
        WHERE m.mailbox = p.mailbox AND m.user_id = p.user_id
      )
    UNION ALL
    SELECT 'retired_mailbox_still_assigned', e.mailbox
    FROM expected e JOIN native.hosted_retired_mailboxes m ON m.mailbox = e.mailbox
    UNION ALL
    SELECT 'unmatched_retirement_receipt', b.name
    FROM billing.billing_domain_retirement b
    WHERE b.completed_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM native.hosted_domain_retirements n
      WHERE n.id = b.native_id AND n.domain = b.name AND n.inventory_sha256 = b.inventory_sha256
    )
    UNION ALL
    SELECT 'native_retirement_without_app_receipt', n.domain
    FROM native.hosted_domain_retirements n
    WHERE NOT EXISTS (
      SELECT 1 FROM billing.billing_domain_retirement b
      WHERE b.native_id = n.id AND b.name = n.domain AND b.inventory_sha256 = n.inventory_sha256 AND b.completed_at IS NOT NULL
    )
    UNION ALL
    SELECT 'retired_native_account_enabled', m.mailbox
    FROM native.hosted_retired_mailboxes m JOIN native.users u ON u.id = m.user_id
    WHERE u.enabled <> 0
    UNION ALL
    SELECT 'signup_provisioning_incomplete', mailbox FROM signup.free_signups WHERE state = 'provisioning'
    UNION ALL
    SELECT 'paid_provisioning_incomplete', mailbox FROM billing.billing_mailbox
    WHERE provisioned_at IS NULL AND create_attempts > 0
    UNION ALL
    SELECT 'paid_access_window_pending', mailbox FROM billing.billing_mailbox
    WHERE pending_access_service_until IS NOT NULL OR pending_access_read_until IS NOT NULL
    UNION ALL
    SELECT 'paid_access_window_mismatch', b.mailbox
    FROM billing.billing_mailbox b JOIN native.provisioned_mailboxes p ON p.mailbox = b.mailbox AND p.actor = b.id
    WHERE b.provisioned_at IS NOT NULL AND (
      b.service_until IS NULL OR b.read_until IS NULL OR b.read_until < b.service_until
      OR b.service_until IS NOT p.service_until OR b.read_until IS NOT p.read_until
    )
    UNION ALL
    SELECT 'missing_billing_account', a.account FROM stripe_accounts a
    WHERE NOT EXISTS (SELECT 1 FROM accounts.users u WHERE u.uuid = a.account)
    UNION ALL
    SELECT 'unbound_billing_customer', account FROM billing.billing_customer WHERE customer IS NULL
    UNION ALL
    SELECT 'billing_event_pending', id FROM billing.billing_event WHERE processed_at IS NULL
    UNION ALL
    SELECT 'paid_mailbox_evidence_missing', b.mailbox FROM billing.billing_mailbox b
    LEFT JOIN billing.billing_customer c ON c.account = b.account
    LEFT JOIN billing.billing_entitlement e ON e.account = b.account
    WHERE b.provisioned_at IS NOT NULL AND (
      c.customer IS NULL OR e.subscription IS NULL OR e.invoice IS NULL OR e.paid_through <= 0
    )
    UNION ALL
    SELECT 'billing_entitlement_needs_review', e.account FROM billing.billing_entitlement e WHERE e.review_from IS NOT NULL
      AND (SELECT count(*) FROM billing.billing_mailbox WHERE account = e.account ${renewalSeat}) > e.seats
    UNION ALL
    SELECT 'paid_custom_domain_owner_mismatch', b.mailbox FROM billing.billing_mailbox b
    WHERE substr(b.mailbox, instr(b.mailbox, '@') + 1) <> ?
      AND NOT EXISTS (
        SELECT 1 FROM billing.billing_domain_claim c
        WHERE c.name = substr(b.mailbox, instr(b.mailbox, '@') + 1)
          AND c.account = b.account AND c.verified_at IS NOT NULL
      )
    ${renewalReceiptCheck}
    ORDER BY "check", subject
  `).all(paidDomain)

  const counts = db.query<{
    confirmedFree: number
    confirmedPaid: number
    nativeSuspended: number
    nativeSendingHolds: number
    stripeCustomers: number
  }, []>(`
    SELECT
      (SELECT count(*) FROM signup.free_signups WHERE state = 'active') AS confirmedFree,
      (SELECT count(*) FROM billing.billing_mailbox WHERE provisioned_at IS NOT NULL) AS confirmedPaid,
      (SELECT count(*) FROM native.provisioned_mailboxes p JOIN native.users u ON u.id = p.user_id
        WHERE u.enabled = 0) AS nativeSuspended,
      (SELECT count(*) FROM native.hosted_sending_holds) AS nativeSendingHolds,
      (SELECT count(*) FROM billing.billing_customer WHERE customer IS NOT NULL) AS stripeCustomers
  `).get()!

  return {
    version: 1,
    state: discrepancies.length ? 'reconciliation_required' : 'local_ledgers_agree',
    counts,
    discrepancies,
    stripeReconciliationRequired: counts.stripeCustomers > 0,
  }
}

if (import.meta.main) {
  const [paidDomain, accounts, signup, billing, native, ...extra] = Bun.argv.slice(2)
  try {
    if (!paidDomain || !accounts || !signup || !billing || !native || extra.length)
      throw new Error('Usage: bun scripts/check-hosted-recovery.ts <default-paid-domain> <accounts.sqlite> <signup.sqlite> <billing.sqlite> <native.sqlite>')
    const report = checkHostedRecovery({ accounts, signup, billing, native }, paidDomain)
    console.log(JSON.stringify(report, null, 2))
    process.exitCode = report.discrepancies.length ? 1 : 0
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'Unable to check the recovery snapshots.')
    process.exitCode = 2
  }
}
