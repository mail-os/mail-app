import { constants, Database } from 'bun:sqlite'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractNativeDatabase, verifyCheckpoint } from './hosted-recovery-checkpoint'

const comparisons = [
  {
    check: 'free_signup_receipt', store: 'signup',
    select: (db: string) => `SELECT mailbox AS subject, id, state FROM ${db}.free_signups WHERE state <> 'pending'`,
  },
  {
    check: 'paid_mailbox_assignment', store: 'billing',
    select: (db: string) => `SELECT mailbox AS subject, id, account, provisioned_at, renewal_decision FROM ${db}_assignments`,
  },
  {
    check: 'paid_seat_review_receipt', store: 'billing',
    select: (db: string) => `SELECT id AS subject, account, operator, review, entitlement_revision, invoice, seats,
      reason, renew, mailboxes, applied_at FROM ${db}_seat_reviews`,
  },
  {
    check: 'verified_domain_owner', store: 'billing',
    select: (db: string) => `SELECT name AS subject, account, token, expires_at, verified_at
      FROM ${db}.billing_domain_claim WHERE verified_at IS NOT NULL`,
  },
  {
    check: 'domain_transfer', store: 'billing',
    select: (db: string) => `SELECT name AS subject, id, owner, owner_token, recipient, token, expires_at,
      retains_mailboxes, mailbox_roster, consented_account, consented_at, accepted_account, accepted_at
      FROM ${db}.billing_domain_transfer`,
  },
  {
    check: 'domain_handoff_receipt', store: 'billing',
    select: (db: string) => `SELECT domain AS subject, id, owner, recipient, inventory_sha256, applied_at FROM ${db}.billing_domain_handoff_audit`,
  },
  {
    check: 'app_domain_retirement', store: 'billing',
    select: (db: string) => `SELECT name AS subject, id, owner, owner_token, mailbox_roster, expires_at,
      locked_at, inventory_sha256, native_id, locking_operator, completed_at, completing_operator
      FROM ${db}.billing_domain_retirement`,
  },
  {
    check: 'mailbox_invitation', store: 'billing',
    select: (db: string) => `SELECT mailbox AS subject, id, account, domain, recipient, team, owner, owner_actor,
      expires_at, accepted_at FROM ${db}.billing_mailbox_invitation`,
  },
  {
    check: 'native_mailbox_authority', store: 'native',
    select: (db: string) => `SELECT p.mailbox AS subject, p.user_id, p.actor, p.operation_id, p.revision,
      p.service_until, p.read_until, u.enabled, h.placed_at
      FROM ${db}.provisioned_mailboxes p
      LEFT JOIN ${db}.users u ON u.id = p.user_id AND u.username = p.mailbox
      LEFT JOIN ${db}.hosted_sending_holds h ON h.user_id = p.user_id`,
  },
  {
    check: 'native_provisioning_receipt', store: 'native',
    select: (db: string) => `SELECT mailbox AS subject, operation_id, revision FROM ${db}.provisioning_operations`,
  },
  {
    check: 'native_retired_mailbox', store: 'native',
    select: (db: string) => `SELECT m.mailbox AS subject, m.user_id, m.retirement_id, u.enabled
      FROM ${db}.hosted_retired_mailboxes m LEFT JOIN ${db}.users u ON u.id = m.user_id AND u.username = m.mailbox`,
  },
  {
    check: 'native_domain_retirement', store: 'native',
    select: (db: string) => `SELECT domain AS subject, id, inventory_sha256, retired_at FROM ${db}.hosted_domain_retirements`,
  },
] as const

export async function checkRecoveryAuthority(candidateDirectory: string, referenceDirectory: string) {
  const candidate = realpathSync(candidateDirectory)
  const reference = realpathSync(referenceDirectory)
  if (candidate === reference)
    throw new Error('Supply two distinct sealed checkpoint directories.')

  const candidateRecord = await verifyCheckpoint(candidate)
  const referenceRecord = await verifyCheckpoint(reference)
  if (candidateRecord.paidDomain !== referenceRecord.paidDomain)
    throw new Error('Use checkpoints from the same hosted Mail installation.')

  const work = mkdtempSync(join(tmpdir(), 'mail-recovery-authority-'))
  try {
    using db = new Database(':memory:', constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_URI)
    db.exec('PRAGMA trusted_schema = OFF')
    for (const [prefix, directory] of [['candidate', candidate], ['reference', reference]] as const) {
      const native = join(work, `${prefix}-smtp.db`)
      extractNativeDatabase(join(directory, 'native.tgz'), 'smtp.db', native)
      const files = { native, signup: join(directory, 'signup.sqlite'), billing: join(directory, 'billing.sqlite') }
      for (const store of ['native', 'signup', 'billing'] as const) {
        const uri = pathToFileURL(files[store]).href + '?mode=ro&immutable=1'
        db.run(`ATTACH DATABASE ? AS ${prefix}_${store}`, [uri])
      }
      const billing = `${prefix}_billing`
      const hasRenewalDecisions = db.query<{ name: string }, []>(`PRAGMA ${billing}.table_info(billing_mailbox)`).all()
        .some(column => column.name === 'renewal_decision')
      db.exec(`CREATE TEMP VIEW ${billing}_assignments AS SELECT mailbox, id, account, provisioned_at,
        ${hasRenewalDecisions ? 'renewal_decision' : 'NULL AS renewal_decision'} FROM ${billing}.billing_mailbox`)
      db.exec(`CREATE TEMP VIEW ${billing}_seat_reviews AS ${hasRenewalDecisions
        ? `SELECT * FROM ${billing}.billing_seat_review`
        : `SELECT NULL AS id, NULL AS account, NULL AS operator, NULL AS review, NULL AS entitlement_revision,
          NULL AS invoice, NULL AS seats, NULL AS reason, NULL AS renew, NULL AS mailboxes, NULL AS applied_at WHERE 0`}`)
    }

    const discrepancies = comparisons.flatMap(({ check, store, select }) => {
      const actual = select(`candidate_${store}`)
      const expected = select(`reference_${store}`)
      const subjects = db.query<{ subject: string }, []>(`
        SELECT subject FROM (${actual} EXCEPT ${expected})
        UNION SELECT subject FROM (${expected} EXCEPT ${actual}) ORDER BY subject
      `).all()
      return subjects.map(({ subject }) => ({ check, subject }))
    })
    return {
      version: 1,
      state: discrepancies.length ? 'reconciliation_required' : 'checkpoint_authority_agrees',
      paidDomain: candidateRecord.paidDomain,
      candidateCapturedAt: candidateRecord.capturedAt,
      referenceCapturedAt: referenceRecord.capturedAt,
      discrepancies,
    }
  }
  finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [candidate, reference, ...extra] = Bun.argv.slice(2)
  try {
    if (!candidate || !reference || extra.length)
      throw new Error('Supply the sealed recovery candidate and a separately retained authoritative checkpoint.')
    const report = await checkRecoveryAuthority(candidate, reference)
    console.log(JSON.stringify(report, null, 2))
    process.exitCode = report.discrepancies.length ? 1 : 0
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not compare the sealed checkpoints.')
    process.exitCode = 2
  }
}
