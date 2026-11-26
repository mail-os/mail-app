import type { Stripe } from '@stacksjs/payments'
import { Database } from 'bun:sqlite'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { MailboxAccessWindow } from '../Provisioning/client'

export interface CustomerBinding {
  account: string
  key: string
  email: string
  created_at: number
  customer: string | null
}

export interface CheckoutAttempt {
  id: string
  created_at: number
  payload: string
  session: string | null
}

export interface PaidCapacity {
  subscription: string
  invoice: string
  seats: number
  paid_through: number
  checkout_attempt?: string
}

export interface Entitlement {
  revision: number
  subscription: string | null
  invoice: string | null
  seats: number
  paid_through: number
  review_from: number | null
}

export interface RefundOperation {
  id: string
  account: string
  operator: string
  invoice: string
  charge: string
  amount: number
  reason: string
  created_at: number
  checked_at: number | null
  refund: string | null
  status: string | null
}

type NewRefundOperation = Omit<RefundOperation, 'checked_at' | 'refund' | 'status'>

export interface DisputeDecision {
  id: string
  account: string
  operator: string
  invoice: string
  charge: string
  dispute: string
  action: 'submit_evidence' | 'accept'
  reason: string
  evidence_digest: string | null
  created_at: number
  completed_at: number | null
  status: string | null
}

type NewDisputeDecision = Omit<DisputeDecision, 'completed_at' | 'status'>

export interface DisputeEvent {
  id: string
  dispute: string
  charge: string
  kind: string
  status: string
  occurred_at: number
}

export interface SeatRenewalDecision {
  id: string
  account: string
  operator: string
  review: string
  renew: string[]
  reason: string
}

interface SeatReviewMailbox {
  id: string
  mailbox: string
  provisioned_at: number | null
  lease_id: string | null
  service_until: number | null
  read_until: number | null
  pending_access_service_until: number | null
  pending_access_read_until: number | null
  retirement_locked: number
}

interface SeatReviewReceipt {
  id: string
  account: string
  operator: string
  review: string
  entitlement_revision: number
  invoice: string
  seats: number
  reason: string
  renew: string
  mailboxes: string
  applied_at: number
}

interface PaidMailbox {
  id: string
  account: string
  mailbox: string
  recovery: string
  quota_bytes: number
  daily_recipients: number
  provisioned_at: number | null
  lease_until: number
  retained_access: number
}

export interface MailboxInvitation {
  id: string
  account: string
  domain: string
  mailbox: string
  recipient: string
  team: string
  team_name: string
  owner: string
  owner_actor: string
  expires_at: number
  accepted_at: number | null
}

type NewMailboxInvitation = Omit<MailboxInvitation, 'id' | 'expires_at' | 'accepted_at'>
type InvitationState = MailboxInvitation & { reserved: number }

interface MailboxAccessUpdate {
  id: string
  mailbox: string
  account: string
  paid_through: number
  pending_access_service_until: number | null
  pending_access_read_until: number | null
}

type MailboxReservation = { result: 'ready', assignment: PaidMailbox }
  | { result: 'reserved', assignment: PaidMailbox, lease: string }
  | { result: 'unavailable' | 'no_capacity' | 'busy' | 'domain_changed' }

export interface RecordedBillingEvent {
  id: string
  customer: string
  kind: string
}

interface BillingEvent extends RecordedBillingEvent {
  received_at: number
  last_attempt_at: number | null
  processed_at: number | null
}

export interface DomainClaim {
  name: string
  token: string
  expires_at: number
  verified_at: number | null
}

export interface DomainTransfer {
  id: string
  name: string
  owner: string
  owner_token: string
  recipient: string
  token: string
  expires_at: number
  accepted_account: string | null
  retains_mailboxes: number
  consented_account: string | null
  mailbox_roster: string | null
}

export interface TransferMailbox {
  renewal_decision: string | null
  id: string
  account: string
  mailbox: string
  provisioned_at: number | null
  lease_id: string | null
  pending_access_service_until: number | null
  service_until: number | null
  read_until: number | null
}

export interface RetainedMailboxReceipt {
  id: string
  domain: string
  owner: string
  recipient: string
  operator: string
  inventory_sha256: string
  mailboxes: string
  applied_at: number
}

export interface DomainRetirement {
  id: string
  name: string
  owner: string
  owner_token: string
  mailbox_roster: string
  expires_at: number
  locked_at: number | null
  native_id: string | null
  inventory_sha256: string | null
  completed_at: number | null
}

export class BillingStore {
  private readonly db: Database

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true })
    this.db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS billing_customer (
        account TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        customer TEXT UNIQUE
      );
      CREATE TABLE IF NOT EXISTS billing_checkout (
        account TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        payload TEXT NOT NULL,
        session TEXT UNIQUE
      );
      CREATE TABLE IF NOT EXISTS billing_event (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        customer TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        last_attempt_at INTEGER,
        processed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS billing_entitlement (
        account TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 0,
        subscription TEXT,
        invoice TEXT,
        seats INTEGER NOT NULL DEFAULT 0,
        paid_through INTEGER NOT NULL DEFAULT 0,
        review_from INTEGER
      );
      CREATE TABLE IF NOT EXISTS billing_seat_review (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        operator TEXT NOT NULL,
        review TEXT NOT NULL,
        entitlement_revision INTEGER NOT NULL,
        invoice TEXT NOT NULL,
        seats INTEGER NOT NULL,
        reason TEXT NOT NULL,
        renew TEXT NOT NULL,
        mailboxes TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS billing_paid_subscription (
        account TEXT NOT NULL,
        subscription TEXT NOT NULL,
        PRIMARY KEY (account, subscription)
      );
      CREATE TABLE IF NOT EXISTS billing_refund_operation (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        operator TEXT NOT NULL,
        invoice TEXT NOT NULL,
        charge TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        checked_at INTEGER,
        refund TEXT UNIQUE,
        status TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS billing_refund_pending_charge ON billing_refund_operation (charge)
        WHERE refund IS NULL AND status IS NULL;
      CREATE INDEX IF NOT EXISTS billing_refund_charge_audit ON billing_refund_operation (account, invoice, charge, created_at);
      CREATE TABLE IF NOT EXISTS billing_dispute_decision (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        operator TEXT NOT NULL,
        invoice TEXT NOT NULL,
        charge TEXT NOT NULL,
        dispute TEXT NOT NULL UNIQUE,
        action TEXT NOT NULL CHECK (action IN ('submit_evidence', 'accept')),
        reason TEXT NOT NULL,
        evidence_digest TEXT,
        created_at INTEGER NOT NULL,
        completed_at INTEGER,
        status TEXT
      );
      CREATE INDEX IF NOT EXISTS billing_dispute_charge_audit ON billing_dispute_decision (account, invoice, charge, created_at);
      CREATE TABLE IF NOT EXISTS billing_dispute_event (
        id TEXT PRIMARY KEY,
        dispute TEXT NOT NULL,
        charge TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        occurred_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS billing_dispute_event_case ON billing_dispute_event (dispute, occurred_at);
      CREATE TABLE IF NOT EXISTS billing_product_milestones (
        event TEXT NOT NULL CHECK (event IN ('paid_checkout_verified', 'domain_dns_ready')),
        subject TEXT NOT NULL,
        occurred_at INTEGER NOT NULL,
        PRIMARY KEY (event, subject)
      );
      CREATE TABLE IF NOT EXISTS billing_reconciliation_health (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        checked_at INTEGER NOT NULL,
        access_failures INTEGER NOT NULL,
        access_failure_since INTEGER
      );
      CREATE INDEX IF NOT EXISTS billing_product_milestone_time ON billing_product_milestones (occurred_at);
      CREATE TABLE IF NOT EXISTS billing_mailbox (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        mailbox TEXT NOT NULL UNIQUE,
        recovery TEXT NOT NULL,
        quota_bytes INTEGER NOT NULL,
        daily_recipients INTEGER NOT NULL,
        create_attempts INTEGER NOT NULL DEFAULT 0,
        provisioning_started_at INTEGER,
        provisioned_at INTEGER,
        lease_id TEXT,
        lease_until INTEGER NOT NULL DEFAULT 0,
        service_until INTEGER,
        read_until INTEGER,
        last_access_attempt INTEGER
      );
      CREATE INDEX IF NOT EXISTS billing_mailbox_account ON billing_mailbox (account);
      CREATE TABLE IF NOT EXISTS billing_domain_claim (
        account TEXT NOT NULL,
        name TEXT NOT NULL,
        token TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        verified_at INTEGER,
        PRIMARY KEY (account, name)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS billing_domain_verified ON billing_domain_claim (name) WHERE verified_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS billing_domain_transfer (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner TEXT NOT NULL,
        owner_token TEXT NOT NULL,
        recipient TEXT NOT NULL,
        token TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        accepted_account TEXT,
        accepted_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS billing_domain_transfer_pending ON billing_domain_transfer (name) WHERE accepted_account IS NULL;
      CREATE INDEX IF NOT EXISTS billing_domain_transfer_recipient ON billing_domain_transfer (recipient);
      CREATE TABLE IF NOT EXISTS billing_domain_handoff_audit (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL,
        owner TEXT NOT NULL,
        recipient TEXT NOT NULL,
        operator TEXT NOT NULL,
        inventory_sha256 TEXT NOT NULL,
        mailboxes TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS billing_domain_retirement (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, owner_token TEXT NOT NULL,
        mailbox_roster TEXT NOT NULL, expires_at INTEGER NOT NULL, locked_at INTEGER,
        inventory_sha256 TEXT, native_id TEXT UNIQUE, locking_operator TEXT, completed_at INTEGER, native_receipt TEXT, completing_operator TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS billing_retiring_domain ON billing_domain_retirement(name) WHERE completed_at IS NULL;
      CREATE TABLE IF NOT EXISTS billing_mailbox_invitation (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        domain TEXT NOT NULL,
        mailbox TEXT NOT NULL UNIQUE,
        recipient TEXT NOT NULL,
        team TEXT NOT NULL,
        team_name TEXT NOT NULL,
        owner TEXT NOT NULL,
        owner_actor TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        accepted_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS billing_invitations_recipient ON billing_mailbox_invitation(recipient);
      CREATE INDEX IF NOT EXISTS billing_invitations_account ON billing_mailbox_invitation(account, domain);
    `)
    this.db.transaction(() => {
      const columns = this.db.query<{ name: string }, []>('PRAGMA table_info(billing_event)').all()
      if (!columns.some(column => column.name === 'last_attempt_at'))
        this.db.exec('ALTER TABLE billing_event ADD COLUMN last_attempt_at INTEGER')
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS billing_event_pending ON billing_event (COALESCE(last_attempt_at, received_at), id)
        WHERE processed_at IS NULL
      `)
      const mailboxColumns = new Set(this.db.query<{ name: string }, []>('PRAGMA table_info(billing_mailbox)').all().map(column => column.name))
      for (const column of ['service_until', 'read_until', 'last_access_attempt']) {
        if (!mailboxColumns.has(column))
          this.db.exec(`ALTER TABLE billing_mailbox ADD COLUMN ${column} INTEGER`)
      }
      if (!mailboxColumns.has('provisioning_started_at')) {
        this.db.exec('ALTER TABLE billing_mailbox ADD COLUMN provisioning_started_at INTEGER')
        this.db.exec(`
          UPDATE billing_mailbox SET provisioning_started_at = unixepoch()
          WHERE provisioned_at IS NULL
        `)
      }
      const mailboxChanges = {
        retained_access: 'INTEGER NOT NULL DEFAULT 0',
        renewal_decision: 'TEXT',
        pending_access_service_until: 'INTEGER',
        pending_access_read_until: 'INTEGER',
      }
      for (const [name, definition] of Object.entries(mailboxChanges)) {
        if (!mailboxColumns.has(name)) this.db.exec(`ALTER TABLE billing_mailbox ADD COLUMN ${name} ${definition}`)
      }
      const transferColumns = new Set(this.db.query<{ name: string }, []>('PRAGMA table_info(billing_domain_transfer)').all().map(column => column.name))
      const transferChanges = { retains_mailboxes: 'INTEGER NOT NULL DEFAULT 0', consented_account: 'TEXT', consented_at: 'INTEGER', mailbox_roster: 'TEXT' }
      for (const [name, definition] of Object.entries(transferChanges)) {
        if (!transferColumns.has(name)) this.db.exec(`ALTER TABLE billing_domain_transfer ADD COLUMN ${name} ${definition}`)
      }
    }).immediate()
  }

  customer(account: string): CustomerBinding | null {
    return this.db.query<CustomerBinding, [string]>('SELECT * FROM billing_customer WHERE account = ?').get(account)
  }

  reserveCustomer(account: string, email: string, now: number): CustomerBinding {
    return this.db.transaction(() => {
      this.db.run('INSERT INTO billing_customer (account, key, email, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(account) DO NOTHING', [account, randomUUID(), email, now])
      return this.customer(account)!
    }).immediate()
  }

  bindCustomer(account: string, customer: string): void {
    const result = this.db.run('UPDATE billing_customer SET customer = ? WHERE account = ? AND (customer IS NULL OR customer = ?)', [customer, account, customer])
    if (!result.changes)
      throw new Error('Billing customer changed during creation.')
  }

  attempt(account: string): CheckoutAttempt | null {
    return this.db.query<CheckoutAttempt, [string]>('SELECT id, created_at, payload, session FROM billing_checkout WHERE account = ?').get(account)
  }

  reserveCheckout(account: string, previous: string | null, params: Stripe.Checkout.SessionCreateParams, now: number): CheckoutAttempt | null {
    return this.db.transaction(() => {
      if ((this.attempt(account)?.id ?? null) !== previous)
        return null
      const id = randomUUID()
      const payload = JSON.stringify({
        ...params,
        client_reference_id: id,
        metadata: { mail_billing_attempt: id },
        subscription_data: { metadata: { mail_billing_attempt: id } },
      })
      this.db.run(`
        INSERT INTO billing_checkout (account, id, created_at, payload) VALUES (?, ?, ?, ?)
        ON CONFLICT(account) DO UPDATE SET id = excluded.id, created_at = excluded.created_at, payload = excluded.payload, session = NULL
      `, [account, id, now, payload])
      return { id, created_at: now, payload, session: null }
    }).immediate()
  }

  bindSession(account: string, attempt: string, session: string): void {
    const result = this.db.run('UPDATE billing_checkout SET session = ? WHERE account = ? AND id = ? AND (session IS NULL OR session = ?)', [session, account, attempt, session])
    if (!result.changes)
      throw new Error('Billing session changed during creation.')
  }

  entitlement(account: string): Entitlement | null {
    return this.db.query<Entitlement, [string]>(`
      SELECT account, revision, subscription, invoice, seats, paid_through,
        CASE WHEN review_from IS NOT NULL
          AND (SELECT count(*) FROM billing_mailbox WHERE account = e.account AND renewal_decision IS NULL) > e.seats THEN review_from END AS review_from
      FROM billing_entitlement e WHERE account = ?
    `).get(account)
  }

  private assignedMailboxCount(account: string): number {
    return this.db.query<{ count: number }, [string]>('SELECT count(*) AS count FROM billing_mailbox WHERE account = ? AND renewal_decision IS NULL').get(account)!.count
  }

  seatReview(account: string, now: number) {
    return this.db.transaction(() => {
      const entitlement = this.entitlement(account)
      const customer = this.customer(account)?.customer
      if (!customer || !entitlement?.invoice || !entitlement.subscription || !entitlement.review_from
        || entitlement.paid_through <= now || entitlement.seats < 1)
        return null
      const roster = this.db.query<SeatReviewMailbox, [string]>(`
        SELECT id, mailbox, provisioned_at, lease_id, service_until, read_until,
          pending_access_service_until, pending_access_read_until,
          EXISTS (SELECT 1 FROM billing_domain_retirement
            WHERE name = substr(m.mailbox, instr(m.mailbox, '@') + 1) AND locked_at IS NOT NULL AND completed_at IS NULL) AS retirement_locked
        FROM billing_mailbox m WHERE account = ? AND renewal_decision IS NULL ORDER BY id
      `).all(account)
      const unsettledBilling = Boolean(this.db.query(
        'SELECT 1 FROM billing_event WHERE customer = ? AND processed_at IS NULL LIMIT 1',
      ).get(customer))
      const unsettledMailboxes = roster.some(row => row.provisioned_at === null || row.lease_id !== null || row.retirement_locked
        || row.pending_access_service_until !== null || row.pending_access_read_until !== null
        || row.service_until === null || row.service_until <= 0 || row.read_until === null || row.read_until < row.service_until)
      const review = createHash('sha256').update(JSON.stringify([account, customer, entitlement, roster])).digest('hex')
      return { entitlement, customer, review, blocked: unsettledBilling || unsettledMailboxes,
        mailboxes: roster.map(({ id, mailbox, service_until, read_until }) => ({ id, mailbox, service_until, read_until })) }
    })()
  }

  seatReviewReceipt(id: string): SeatReviewReceipt | null {
    return this.db.query<SeatReviewReceipt, [string]>('SELECT * FROM billing_seat_review WHERE id = ?').get(id)
  }

  approveSeatReview(decision: SeatRenewalDecision, now: number): SeatReviewReceipt | null {
    return this.db.transaction(() => {
      const renew = JSON.stringify([...decision.renew].sort())
      const previous = this.seatReviewReceipt(decision.id)
      if (previous)
        return previous.account === decision.account && previous.operator === decision.operator && previous.review === decision.review
          && previous.reason === decision.reason && previous.renew === renew ? previous : null
      const state = this.seatReview(decision.account, now)
      if (!state || state.blocked || state.review !== decision.review || decision.renew.length !== state.entitlement.seats)
        return null
      const selected = new Set(decision.renew)
      if (selected.size !== decision.renew.length || state.mailboxes.filter(row => selected.has(row.id)).length !== selected.size)
        return null
      const mailboxes = state.mailboxes.map(row => ({ ...row, renew: selected.has(row.id) }))
      const receipt = this.db.query<SeatReviewReceipt, [string, string, string, string, number, string, number, string, string, string, number]>(`
        INSERT INTO billing_seat_review
          (id, account, operator, review, entitlement_revision, invoice, seats, reason, renew, mailboxes, applied_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
      `).get(decision.id, decision.account, decision.operator, decision.review, state.entitlement.revision, state.entitlement.invoice!,
        state.entitlement.seats, decision.reason, renew, JSON.stringify(mailboxes), now)!
      for (const row of mailboxes) {
        if (!row.renew)
          this.db.run('UPDATE billing_mailbox SET renewal_decision = ? WHERE id = ? AND account = ?', [decision.id, row.id, decision.account])
      }
      this.db.run('UPDATE billing_entitlement SET review_from = NULL WHERE account = ?', [decision.account])
      return receipt
    }).immediate()
  }

  ownsPaidSubscription(account: string, subscription: string): boolean {
    return this.entitlement(account)?.subscription === subscription || Boolean(this.db.query(
      'SELECT 1 FROM billing_paid_subscription WHERE account = ? AND subscription = ?',
    ).get(account, subscription))
  }

  refundOperation(id: string): RefundOperation | null {
    return this.db.query<RefundOperation, [string]>('SELECT * FROM billing_refund_operation WHERE id = ?').get(id)
  }

  refundAudit(account: string, invoice: string, charge: string): RefundOperation[] {
    return this.db.query<RefundOperation, [string, string, string]>(`
      SELECT * FROM billing_refund_operation WHERE account = ? AND invoice = ? AND charge = ?
      ORDER BY created_at DESC, id LIMIT 50
    `).all(account, invoice, charge)
  }

  reserveRefund(operation: NewRefundOperation): RefundOperation | null {
    return this.db.transaction(() => {
      this.db.run(`
        INSERT INTO billing_refund_operation (id, account, operator, invoice, charge, amount, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `, [operation.id, operation.account, operation.operator, operation.invoice, operation.charge, operation.amount, operation.reason, operation.created_at])
      return this.refundOperation(operation.id)
    }).immediate()
  }

  recordRefund(id: string, refund: string | null, status: string, now: number): RefundOperation {
    this.db.run(`
      UPDATE billing_refund_operation SET refund = ?, status = ?, checked_at = ?
      WHERE id = ? AND (refund = ? OR (refund IS NULL AND status IS NULL))
    `, [refund, status, now, id, refund])
    return this.refundOperation(id)!
  }

  disputeDecision(id: string): DisputeDecision | null {
    return this.db.query<DisputeDecision, [string]>('SELECT * FROM billing_dispute_decision WHERE id = ?').get(id)
  }

  disputeAudit(account: string, invoice: string, charge: string): DisputeDecision[] {
    return this.db.query<DisputeDecision, [string, string, string]>(`
      SELECT * FROM billing_dispute_decision WHERE account = ? AND invoice = ? AND charge = ?
      ORDER BY created_at DESC, id LIMIT 50
    `).all(account, invoice, charge)
  }

  reserveDisputeDecision(decision: NewDisputeDecision): DisputeDecision | null {
    return this.db.transaction(() => {
      this.db.run(`
        INSERT INTO billing_dispute_decision (id, account, operator, invoice, charge, dispute, action, reason, evidence_digest, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `, [decision.id, decision.account, decision.operator, decision.invoice, decision.charge, decision.dispute, decision.action,
        decision.reason, decision.evidence_digest, decision.created_at])
      return this.disputeDecision(decision.id)
    }).immediate()
  }

  completeDisputeDecision(id: string, status: string, now: number): DisputeDecision {
    this.db.run('UPDATE billing_dispute_decision SET status = ?, completed_at = ? WHERE id = ? AND completed_at IS NULL', [status, now, id])
    return this.disputeDecision(id)!
  }

  recordDisputeEvent(event: DisputeEvent): void {
    this.db.run(`
      INSERT INTO billing_dispute_event (id, dispute, charge, kind, status, occurred_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM billing_dispute_decision WHERE dispute = ? AND charge = ?
      ) ON CONFLICT(id) DO NOTHING
    `, [event.id, event.dispute, event.charge, event.kind, event.status, event.occurred_at, event.dispute, event.charge])
  }

  disputeEvents(account: string, invoice: string, charge: string): DisputeEvent[] {
    return this.db.query<DisputeEvent, [string, string, string]>(`
      SELECT e.* FROM billing_dispute_event e JOIN billing_dispute_decision d
        ON d.dispute = e.dispute AND d.charge = e.charge
      WHERE d.account = ? AND d.invoice = ? AND d.charge = ?
      ORDER BY e.occurred_at DESC, e.id LIMIT 50
    `).all(account, invoice, charge)
  }

  hasPaidSeats(account: string, now: number): boolean {
    const entitlement = this.entitlement(account)
    return Boolean(entitlement && entitlement.seats > 0 && entitlement.paid_through > now)
  }

  domainClaims(account: string): DomainClaim[] {
    return this.db.query<DomainClaim, [string]>('SELECT name, token, expires_at, verified_at FROM billing_domain_claim WHERE account = ? ORDER BY name').all(account)
  }

  domainClaim(account: string, name: string): DomainClaim | null {
    return this.db.query<DomainClaim, [string, string]>('SELECT name, token, expires_at, verified_at FROM billing_domain_claim WHERE account = ? AND name = ?').get(account, name)
  }

  private domainClaimedByAnother(account: string, name: string): boolean {
    return Boolean(this.db.query<{ name: string }, [string, string]>(`
      SELECT name FROM billing_domain_claim WHERE name = ? AND account <> ? AND verified_at IS NOT NULL
    `).get(name, account))
  }

  startDomainClaim(account: string, name: string, now: number): DomainClaim | 'unpaid' | 'unavailable' {
    return this.db.transaction(() => {
      if (!this.hasPaidSeats(account, now))
        return 'unpaid' as const
      if (this.domainClaimedByAnother(account, name))
        return 'unavailable' as const
      this.db.run(`
        INSERT INTO billing_domain_claim (account, name, token, expires_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(account, name) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
        WHERE verified_at IS NULL AND expires_at <= ?
      `, [account, name, randomBytes(32).toString('hex'), now + 7 * 24 * 3600, now])
      return this.domainClaim(account, name)!
    }).immediate()
  }

  recordDomainProof(account: string, claim: DomainClaim, now: number, dnsReady = false): 'verified' | 'changed' | 'unpaid' | 'unavailable' {
    return this.db.transaction(() => {
      if (!this.hasPaidSeats(account, now))
        return 'unpaid' as const
      if (this.domainClaimedByAnother(account, claim.name))
        return 'unavailable' as const
      const changed = this.db.run(`
        UPDATE billing_domain_claim SET verified_at = COALESCE(verified_at, ?)
        WHERE account = ? AND name = ? AND token = ? AND (verified_at IS NOT NULL OR expires_at > ?)
      `, [now, account, claim.name, claim.token, now])
      if (changed.changes && dnsReady)
        this.recordProductMilestone('domain_dns_ready', claim.token, now)
      return changed.changes ? 'verified' as const : 'changed' as const
    }).immediate()
  }

  private recordProductMilestone(event: 'paid_checkout_verified' | 'domain_dns_ready', subject: string, now: number): void {
    const key = createHash('sha256').update(subject).digest('hex')
    this.db.run('INSERT OR IGNORE INTO billing_product_milestones VALUES (?, ?, ?)', [event, key, now])
  }

  releaseDomainClaim(account: string, name: string, token: string): 'released' | 'missing' | 'mailboxes' {
    return this.db.transaction((): 'released' | 'missing' | 'mailboxes' => {
      const claim = this.domainClaim(account, name)
      if (!claim || claim.token !== token)
        return 'missing'
      if (this.domainHasMailboxes(name))
        return 'mailboxes'
      // Releasing a verified domain starts a new ownership round. Challenges
      // published before the release must not claim it for another account.
      if (claim.verified_at !== null)
        this.clearDomainSetup(name)
      else
        this.db.run('DELETE FROM billing_domain_claim WHERE account = ? AND name = ?', [account, name])
      return 'released'
    }).immediate()
  }

  private domainHasMailboxes(name: string): boolean {
    return Boolean(this.db.query<{ id: string }, [string]>(`
      SELECT id FROM billing_mailbox WHERE substr(mailbox, instr(mailbox, '@') + 1) = ? LIMIT 1
    `).get(name))
  }

  private clearDomainSetup(name: string): void {
    this.db.run('DELETE FROM billing_domain_claim WHERE name = ?', [name])
    this.db.run('DELETE FROM billing_mailbox_invitation WHERE domain = ?', [name])
    this.db.run('DELETE FROM billing_domain_transfer WHERE name = ? AND accepted_account IS NULL', [name])
    this.db.run('DELETE FROM billing_domain_retirement WHERE name = ? AND locked_at IS NULL', [name])
  }

  private retirementLocked(name: string): boolean {
    return this.db.query<{ id: string }, [string]>(`
      SELECT id FROM billing_domain_retirement WHERE name=? AND locked_at IS NOT NULL AND completed_at IS NULL
    `).get(name) !== null
  }

  domainRetirement(id: string): DomainRetirement | null {
    return this.db.query<DomainRetirement, [string]>('SELECT * FROM billing_domain_retirement WHERE id=?').get(id)
  }

  pendingDomainRetirement(account: string, name: string, now: number): DomainRetirement | null {
    return this.db.query<DomainRetirement, [string, string, number]>(`
      SELECT * FROM billing_domain_retirement WHERE owner=? AND name=? AND completed_at IS NULL
      AND (locked_at IS NOT NULL OR expires_at>?)
    `).get(account, name, now)
  }

  requestDomainRetirement(owner: string, claim: DomainClaim, now: number): DomainRetirement | null {
    return this.db.transaction(() => {
      const current = this.domainClaim(owner, claim.name)
      if (!current || current.verified_at === null || current.token !== claim.token) return null
      const assignments = this.transferMailboxes(claim.name)
      if (!assignments.length || assignments.some(row => row.account !== owner)) return null
      const existing = this.pendingDomainRetirement(owner, claim.name, now)
      if (existing) return existing
      this.db.run('DELETE FROM billing_domain_retirement WHERE name=? AND locked_at IS NULL AND expires_at<=?', [claim.name, now])
      return this.db.query<DomainRetirement, [string, string, string, string, string, number]>(`
        INSERT INTO billing_domain_retirement (id,name,owner,owner_token,mailbox_roster,expires_at)
        VALUES (?,?,?,?,?,?) RETURNING *
      `).get(randomUUID(), claim.name, owner, claim.token, this.mailboxRoster(assignments), now + 7 * 86400)
    }).immediate()
  }

  cancelDomainRetirement(account: string, name: string, id: string): boolean {
    return this.db.run('DELETE FROM billing_domain_retirement WHERE id=? AND owner=? AND name=? AND locked_at IS NULL', [id, account, name]).changes > 0
  }

  private checkRetirementRoster(retirement: DomainRetirement): TransferMailbox[] {
    const claim = this.domainClaim(retirement.owner, retirement.name)
    if (!claim || claim.verified_at === null || claim.token !== retirement.owner_token)
      throw new Error('The verified domain ownership changed.')
    const rows = this.transferMailboxes(retirement.name)
    if (this.mailboxRoster(rows) !== retirement.mailbox_roster)
      throw new Error('The mailbox roster changed. A fresh retirement request is required.')
    if (rows.some(row => row.provisioned_at === null || row.lease_id !== null || row.pending_access_service_until !== null))
      throw new Error('Resolve pending mailbox writes before retirement.')
    return rows
  }

  lockDomainRetirement(id: string, inspected: TransferMailbox[], digest: string, operator: string, now: number): DomainRetirement {
    return this.db.transaction(() => {
      const retirement = this.domainRetirement(id)
      if (!retirement || retirement.completed_at !== null || (retirement.locked_at === null && retirement.expires_at <= now))
        throw new Error('The retirement request is no longer available.')
      if (retirement.locked_at !== null) {
        if (retirement.inventory_sha256 !== digest) throw new Error('Use the inventory originally locked for this retirement.')
        return retirement
      }
      const rows = this.checkRetirementRoster(retirement)
      if (!rows.length || JSON.stringify(rows) !== JSON.stringify(inspected))
        throw new Error('The reviewed mailbox assignments changed.')
      return this.db.query<DomainRetirement, [string, string, string, number, string]>(`
        UPDATE billing_domain_retirement SET inventory_sha256=?,native_id=?,locking_operator=?,locked_at=? WHERE id=? RETURNING *
      `).get(digest, randomUUID(), operator, now, id)!
    }).immediate()
  }

  finalizeDomainRetirement(id: string, receipt: { domain: string, id: string, inventory_sha256: string, mailbox_count: number }, operator: string, now: number): DomainRetirement {
    return this.db.transaction(() => {
      const retirement = this.domainRetirement(id)
      if (!retirement || retirement.locked_at === null) throw new Error('Lock the reviewed retirement before releasing the domain.')
      if (retirement.completed_at !== null) return retirement
      const rows = this.checkRetirementRoster(retirement)
      if (receipt.id !== retirement.native_id || receipt.domain !== retirement.name || receipt.inventory_sha256 !== retirement.inventory_sha256
        || receipt.mailbox_count !== rows.length) throw new Error('The native receipt does not match the approved retirement.')
      this.db.run(`DELETE FROM billing_mailbox WHERE account=? AND substr(mailbox,instr(mailbox,'@')+1)=?`, [retirement.owner, retirement.name])
      this.clearDomainSetup(retirement.name)
      return this.db.query<DomainRetirement, [string, string, number, string]>(`
        UPDATE billing_domain_retirement SET native_receipt=?,completing_operator=?,completed_at=? WHERE id=? RETURNING *
      `).get(JSON.stringify(receipt), operator, now, id)!
    }).immediate()
  }

  domainTransfers(account: string, recipient: string, now: number): DomainTransfer[] {
    return this.db.query<DomainTransfer, [string, string, number]>(`
      SELECT * FROM billing_domain_transfer WHERE accepted_account IS NULL AND expires_at > ?3
      AND (owner = ?1 OR recipient = ?2) ORDER BY name
    `).all(account, recipient, now)
  }

  domainTransfer(id: string, recipient: string): DomainTransfer | null {
    return this.db.query<DomainTransfer, [string, string]>(`
      SELECT * FROM billing_domain_transfer WHERE id = ? AND recipient = ?
    `).get(id, recipient)
  }

  occupiedDomainTransfer(id: string): DomainTransfer | null {
    return this.db.query<DomainTransfer, [string]>(`
      SELECT * FROM billing_domain_transfer WHERE id = ? AND retains_mailboxes = 1
    `).get(id)
  }

  offerDomainTransfer(account: string, claim: DomainClaim, recipient: string, now: number, retainsMailboxes = false): DomainTransfer | 'missing' | 'mailboxes' | 'empty' | 'pending' {
    return this.db.transaction((): DomainTransfer | 'missing' | 'mailboxes' | 'empty' | 'pending' => {
      const current = this.domainClaim(account, claim.name)
      if (!current || current.verified_at === null || current.token !== claim.token)
        return 'missing'
      const mailboxes = this.transferMailboxes(claim.name)
      if (!retainsMailboxes && mailboxes.length)
        return 'mailboxes'
      if (retainsMailboxes && !mailboxes.length)
        return 'empty'
      const roster = retainsMailboxes ? this.mailboxRoster(mailboxes) : null
      this.db.run('DELETE FROM billing_domain_transfer WHERE name = ? AND accepted_account IS NULL AND expires_at <= ?', [claim.name, now])
      const existing = this.db.query<DomainTransfer, [string]>(`
        SELECT * FROM billing_domain_transfer WHERE name = ? AND accepted_account IS NULL
      `).get(claim.name)
      if (existing)
        return existing.owner === account && existing.recipient === recipient && existing.mailbox_roster === roster ? existing : 'pending'
      return this.db.query<DomainTransfer, [string, string, string, string, string, string, number, number, string | null]>(`
        INSERT INTO billing_domain_transfer (id, name, owner, owner_token, recipient, token, expires_at, retains_mailboxes, mailbox_roster)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
      `).get(randomUUID(), claim.name, account, claim.token, recipient, randomBytes(32).toString('hex'), now + 7 * 86400, Number(retainsMailboxes), roster)!
    }).immediate()
  }

  revokeDomainTransfer(account: string, id: string): boolean {
    return this.db.run('DELETE FROM billing_domain_transfer WHERE id = ? AND owner = ? AND accepted_account IS NULL', [id, account]).changes > 0
  }

  declineDomainTransfer(account: string, email: string, id: string): boolean {
    return this.db.run(`DELETE FROM billing_domain_transfer WHERE id = ? AND recipient = ? AND accepted_account IS NULL
      AND (consented_account IS NULL OR consented_account = ?)`, [id, email, account]).changes > 0
  }

  acceptDomainTransfer(account: string, offer: DomainTransfer, now: number): DomainClaim | 'missing' | 'mailboxes' | 'unpaid' | 'changed' | 'operator_review' {
    return this.db.transaction((): DomainClaim | 'missing' | 'mailboxes' | 'unpaid' | 'changed' | 'operator_review' => {
      const stored = this.domainTransfer(offer.id, offer.recipient)
      if (!stored || stored.token !== offer.token)
        return 'missing'
      if (stored.accepted_account) {
        const current = this.domainClaim(account, stored.name)
        return stored.accepted_account === account && current?.token === stored.token ? current : 'missing'
      }
      const owner = this.domainClaim(stored.owner, stored.name)
      if (stored.owner === account || stored.expires_at <= now || !owner || owner.verified_at === null || owner.token !== stored.owner_token)
        return 'missing'
      if (!this.hasPaidSeats(account, now))
        return 'unpaid'
      if (stored.retains_mailboxes) {
        if (stored.consented_account && stored.consented_account !== account)
          return 'missing'
        if (this.mailboxRoster(this.transferMailboxes(stored.name)) !== stored.mailbox_roster)
          return 'changed'
        this.db.run('UPDATE billing_domain_transfer SET consented_account = ?, consented_at = COALESCE(consented_at, ?) WHERE id = ?', [account, now, stored.id])
        return 'operator_review'
      }
      if (this.domainHasMailboxes(stored.name))
        return 'mailboxes'
      return this.moveDomainClaim(account, stored, now)
    }).immediate()
  }

  private moveDomainClaim(account: string, transfer: DomainTransfer, now: number): DomainClaim {
    this.db.run('UPDATE billing_domain_transfer SET accepted_account = ?, accepted_at = ? WHERE id = ?', [account, now, transfer.id])
    this.clearDomainSetup(transfer.name)
    return this.db.query<DomainClaim, [string, string, string, number, number]>(`
      INSERT INTO billing_domain_claim (account, name, token, expires_at, verified_at) VALUES (?, ?, ?, ?, ?)
      RETURNING name, token, expires_at, verified_at
    `).get(account, transfer.name, transfer.token, transfer.expires_at, now)!
  }

  transferMailboxes(name: string): TransferMailbox[] {
    return this.db.query<TransferMailbox, [string]>(`
      SELECT id, account, mailbox, provisioned_at, lease_id, pending_access_service_until, service_until, read_until, renewal_decision
      FROM billing_mailbox WHERE substr(mailbox, instr(mailbox, '@') + 1) = ? ORDER BY mailbox
    `).all(name)
  }

  private mailboxRoster(assignments: TransferMailbox[]): string {
    return JSON.stringify(assignments.map(({ id, account, mailbox }) => ({ id, account, mailbox })))
  }

  retainedMailboxReceipt(id: string): RetainedMailboxReceipt | null {
    return this.db.query<RetainedMailboxReceipt, [string]>('SELECT * FROM billing_domain_handoff_audit WHERE id = ?').get(id)
  }

  applyRetainedMailboxTransfer(transfer: DomainTransfer, inspected: TransferMailbox[], operator: string, inventoryHash: string,
    coverage: { paidThrough: number, window: MailboxAccessWindow }, now: number): RetainedMailboxReceipt {
    return this.db.transaction(() => {
      const replay = this.retainedMailboxReceipt(transfer.id)
      if (replay) return replay
      const stored = this.occupiedDomainTransfer(transfer.id)
      const recipient = stored?.consented_account
      const owner = stored && this.domainClaim(stored.owner, stored.name)
      if (!stored || !recipient || recipient !== transfer.consented_account || stored.expires_at <= now || stored.token !== transfer.token
        || !owner || owner.verified_at === null || owner.token !== stored.owner_token || recipient === stored.owner)
        throw new Error('The verified owner or recipient consent changed.')
      if (this.retirementLocked(stored.name)) throw new Error('A locked retirement already owns this mailbox roster.')
      const assignments = this.transferMailboxes(stored.name)
      if (this.mailboxRoster(assignments) !== stored.mailbox_roster)
        throw new Error('The mailbox roster changed after the offer. A new offer and consent are required.')
      if (!assignments.length || assignments.some(row => row.account !== stored.owner || row.provisioned_at === null || row.lease_id !== null || row.pending_access_service_until !== null))
        throw new Error('Resolve pending or mismatched mailbox assignments before applying.')
      if (JSON.stringify(assignments) !== JSON.stringify(inspected))
        throw new Error('The mailbox inventory changed during preflight.')
      const capacity = this.entitlement(recipient)
      const assigned = this.assignedMailboxCount(recipient)
      if (!capacity || capacity.paid_through <= now || assigned + assignments.filter(row => row.renewal_decision === null).length > capacity.seats)
        throw new Error('The recipient does not have enough active paid seats.')
      if (capacity.paid_through !== coverage.paidThrough)
        throw new Error('The recipient subscription changed during preflight.')
      if (assignments.some(row => row.service_until === null || row.read_until === null
        || row.service_until > coverage.window.service_until || row.read_until > coverage.window.read_until))
        throw new Error('The recipient plan does not cover the retained mailbox deadlines.')

      this.db.run(`UPDATE billing_mailbox SET account = ?, retained_access = 1
        WHERE account = ? AND substr(mailbox, instr(mailbox, '@') + 1) = ?`, [recipient, stored.owner, stored.name])
      this.moveDomainClaim(recipient, stored, now)
      const plan = JSON.stringify(assignments.map(({ id, mailbox }) => ({ id, mailbox, disposition: 'retain_existing_access' })))
      return this.db.query<RetainedMailboxReceipt, [string, string, string, string, string, string, string, number]>(`
        INSERT INTO billing_domain_handoff_audit (id, domain, owner, recipient, operator, inventory_sha256, mailboxes, applied_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
      `).get(stored.id, stored.name, stored.owner, recipient, operator, inventoryHash, plan, now)!
    }).immediate()
  }

  mailboxes(account: string): Array<{
    mailbox: string
    provisioned_at: number | null
    accessEnds?: { service_until: number | null, read_until: number | null }
  }> {
    return this.db.query<{
      mailbox: string
      provisioned_at: number | null
      renewal_decision: string | null
      service_until: number | null
      read_until: number | null
    }, [string]>(`
      SELECT mailbox, provisioned_at, renewal_decision, service_until, read_until
      FROM billing_mailbox WHERE account = ? ORDER BY mailbox
    `).all(account).map(({ renewal_decision, service_until, read_until, ...mailbox }) => renewal_decision
      ? { ...mailbox, accessEnds: { service_until, read_until } }
      : mailbox)
  }

  signInMailbox(account: string, mailbox: string): { id: string } | null {
    return this.db.query<{ id: string }, [string, string]>(`
      SELECT id FROM billing_mailbox
      WHERE account = ? AND mailbox = ? AND provisioned_at IS NOT NULL AND retained_access = 0
      AND NOT EXISTS (
        SELECT 1 FROM billing_domain_retirement
        WHERE name = substr(mailbox, instr(mailbox, '@') + 1) AND locked_at IS NOT NULL AND completed_at IS NULL
      )
    `).get(account, mailbox)
  }

  readyDomainMailboxes(account: string, domain: string, now: number): Array<{ id: string, mailbox: string }> {
    return this.db.query<{ id: string, mailbox: string }, [string, string, number]>(`
      SELECT id, mailbox FROM billing_mailbox WHERE account = ? AND substr(mailbox, instr(mailbox, '@') + 1) = ?
      AND provisioned_at IS NOT NULL AND service_until > ? AND retained_access = 0
      AND NOT EXISTS (SELECT 1 FROM billing_domain_retirement WHERE name=substr(mailbox,instr(mailbox,'@')+1) AND locked_at IS NOT NULL AND completed_at IS NULL)
      ORDER BY mailbox
    `).all(account, domain, now)
  }

  mailboxInvitation(id: string, recipient: string): MailboxInvitation | null {
    return this.db.query<MailboxInvitation, [string, string]>(`
      SELECT * FROM billing_mailbox_invitation WHERE id = ? AND recipient = ?
    `).get(id, recipient)
  }

  mailboxInvitations(where: { account: string, domain: string } | { recipient: string }, now: number): InvitationState[] {
    return this.db.query<InvitationState, [string, string, string, number]>(`
      SELECT i.*, m.id IS NOT NULL AS reserved
      FROM billing_mailbox_invitation i LEFT JOIN billing_mailbox m ON m.mailbox = i.mailbox
      WHERE ((i.account = ?1 AND i.domain = ?2) OR i.recipient = ?3) AND (i.expires_at > ?4 OR m.id IS NOT NULL)
      ORDER BY i.mailbox
    `).all('account' in where ? where.account : '', 'domain' in where ? where.domain : '', 'recipient' in where ? where.recipient : '', now)
  }

  createMailboxInvitation(input: NewMailboxInvitation, claim: DomainClaim, now: number): MailboxInvitation | null {
    return this.db.transaction(() => {
      const { account, domain, mailbox, recipient, team, team_name, owner, owner_actor } = input
      if (this.retirementLocked(domain)) return null
      const current = this.domainClaim(account, domain)
      if (!current || current.verified_at === null || current.token !== claim.token || !this.hasPaidSeats(account, now))
        return null
      this.db.run(`DELETE FROM billing_mailbox_invitation WHERE mailbox = ? AND expires_at <= ?
        AND NOT EXISTS (SELECT 1 FROM billing_mailbox WHERE mailbox = billing_mailbox_invitation.mailbox)`, [mailbox, now])
      const existing = this.db.query<MailboxInvitation, [string]>('SELECT * FROM billing_mailbox_invitation WHERE mailbox = ?').get(mailbox)
      if (existing)
        return existing.account === account && existing.recipient === recipient ? existing : null
      if (this.db.query<{ id: string }, [string]>('SELECT id FROM billing_mailbox WHERE mailbox = ?').get(mailbox))
        return null
      return this.db.query<MailboxInvitation, [string, string, string, string, string, string, string, string, string, number]>(`
        INSERT INTO billing_mailbox_invitation (id, account, domain, mailbox, recipient, team, team_name, owner, owner_actor, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
      `).get(randomUUID(), account, domain, mailbox, recipient, team, team_name, owner, owner_actor, now + 7 * 86400)
    }).immediate()
  }

  revokeMailboxInvitation(account: string, domain: string, invitation: string): boolean {
    return this.db.run(`DELETE FROM billing_mailbox_invitation WHERE account = ? AND domain = ? AND id = ?
      AND NOT EXISTS (SELECT 1 FROM billing_mailbox WHERE mailbox = billing_mailbox_invitation.mailbox)`, [account, domain, invitation]).changes > 0
  }

  reserveMailbox(account: string, mailbox: string, recovery: string, limits: { quotaBytes: number, dailyRecipients: number }, now: number, domainClaim?: DomainClaim, invitation?: string): MailboxReservation {
    return this.db.transaction((): MailboxReservation => {
      if (domainClaim) {
        const domain = mailbox.slice(mailbox.indexOf('@') + 1)
        if (this.retirementLocked(domain)) return { result: 'domain_changed' }
        const current = this.domainClaim(account, domain)
        if (domainClaim.name !== domain || !current || current.verified_at === null || current.token !== domainClaim.token)
          return { result: 'domain_changed' }
      }
      const existing = this.db.query<PaidMailbox, [string]>('SELECT * FROM billing_mailbox WHERE mailbox = ?').get(mailbox)
      const invite = this.db.query<MailboxInvitation, [string]>('SELECT * FROM billing_mailbox_invitation WHERE mailbox = ?').get(mailbox)
      const invitationActive = Boolean(invite && (invite.expires_at > now || existing))
      if (invitation) {
        if (!invitationActive || !invite || invite.id !== invitation || invite.account !== account || invite.recipient !== recovery || (existing && existing.recovery !== recovery))
          return { result: 'unavailable' }
      }
      else if (invite) {
        if (invitationActive)
          return { result: 'unavailable' }
        this.db.run('DELETE FROM billing_mailbox_invitation WHERE id = ?', [invite.id])
      }
      if (existing && (existing.account !== account || existing.retained_access))
        return { result: 'unavailable' }
      if (existing?.provisioned_at != null)
        return { result: 'ready', assignment: existing }
      const entitlement = this.entitlement(account)
      const assigned = this.assignedMailboxCount(account)
      if (!entitlement || entitlement.paid_through <= now || assigned + (existing ? 0 : 1) > entitlement.seats)
        return { result: 'no_capacity' }
      if (existing && existing.lease_until > now)
        return { result: 'busy' }

      const lease = randomUUID()
      // Three provisioning calls can each wait up to eight seconds.
      const leaseUntil = now + 60
      if (existing) {
        this.db.run('UPDATE billing_mailbox SET lease_id = ?, lease_until = ? WHERE id = ?', [lease, leaseUntil, existing.id])
        return { result: 'reserved', assignment: existing, lease }
      }

      const assignment = this.db.query<PaidMailbox, [string, string, string, string, number, number, string, number, number]>(`
        INSERT INTO billing_mailbox (id, account, mailbox, recovery, quota_bytes, daily_recipients, lease_id, lease_until, provisioning_started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
      `).get(randomUUID(), account, mailbox, recovery, limits.quotaBytes, limits.dailyRecipients, lease, leaseUntil, now)!
      return { result: 'reserved', assignment, lease }
    }).immediate()
  }

  confirmMailbox(id: string, lease: string, now: number, window?: MailboxAccessWindow, invitation?: string): void {
    this.db.transaction(() => {
      const mailbox = this.db.query<{ mailbox: string }, [number, number | null, number | null, string, string]>(`
      UPDATE billing_mailbox SET provisioned_at = ?, lease_id = NULL, lease_until = 0, service_until = ?, read_until = ?
      WHERE id = ? AND lease_id = ? RETURNING mailbox
      `).get(now, window?.service_until ?? null, window?.read_until ?? null, id, lease)
      if (!mailbox)
        throw new Error('The mailbox reservation changed before provisioning completed.')
      if (invitation && !this.db.run('UPDATE billing_mailbox_invitation SET accepted_at = ? WHERE id = ? AND mailbox = ?', [now, invitation, mailbox.mailbox]).changes)
        throw new Error('The mailbox invitation changed before provisioning completed.')
    }).immediate()
  }

  beginMailboxCreation(id: string, lease: string, now: number): number | undefined {
    const claimed = this.db.query<{ paid_through: number }, [string, string, number, number]>(`
      UPDATE billing_mailbox AS target SET create_attempts = create_attempts + 1
      WHERE target.id = ? AND target.lease_id = ? AND target.lease_until > ?
      AND EXISTS (
        SELECT 1 FROM billing_entitlement AS entitlement
        WHERE entitlement.account = target.account AND entitlement.paid_through > ?
        AND (SELECT count(*) FROM billing_mailbox WHERE account = target.account AND renewal_decision IS NULL) <= entitlement.seats
      )
      RETURNING (SELECT paid_through FROM billing_entitlement WHERE account = billing_mailbox.account) AS paid_through
    `).get(id, lease, now, now)
    return claimed?.paid_through
  }

  pendingMailboxAccess(grace: number, exportPeriod: number, retryThrough: number, limit: number): MailboxAccessUpdate[] {
    return this.db.query<MailboxAccessUpdate, [number, number, number, number, number]>(`
      SELECT target.id, target.mailbox, target.account, entitlement.paid_through,
        target.pending_access_service_until, target.pending_access_read_until
      FROM billing_mailbox AS target JOIN billing_entitlement AS entitlement ON entitlement.account = target.account
      WHERE target.provisioned_at IS NOT NULL AND target.renewal_decision IS NULL AND entitlement.paid_through > 0
      AND COALESCE(target.last_access_attempt, 0) <= ?
      AND (
        target.pending_access_service_until IS NOT NULL OR (
          (COALESCE(target.service_until, 0) < entitlement.paid_through + ?
            OR COALESCE(target.read_until, 0) < entitlement.paid_through + ? + ?)
          AND (SELECT count(*) FROM billing_mailbox WHERE account = target.account AND renewal_decision IS NULL) <= entitlement.seats
        )
      )
      AND NOT EXISTS (SELECT 1 FROM billing_domain_retirement WHERE name=substr(target.mailbox,instr(target.mailbox,'@')+1) AND locked_at IS NOT NULL AND completed_at IS NULL)
      ORDER BY COALESCE(target.last_access_attempt, 0), target.id LIMIT ?
    `).all(retryThrough, grace, grace, exportPeriod, limit)
  }

  claimMailboxAccess(id: string, account: string, retryThrough: number, now: number): boolean {
    return this.db.run(`
      UPDATE billing_mailbox SET last_access_attempt = ?
      WHERE id = ? AND account = ? AND renewal_decision IS NULL AND COALESCE(last_access_attempt, 0) <= ?
    `, [now, id, account, retryThrough]).changes > 0
  }

  beginMailboxAccessWrite(id: string, account: string, paidThrough: number, window: MailboxAccessWindow, pending?: MailboxAccessWindow): boolean {
    // Record the upper bound before the native call. An unknown reply leaves it
    // in the ledger until Mail confirms a window at least as long.
    return this.db.run(`
      UPDATE billing_mailbox AS target
      SET pending_access_service_until = MAX(COALESCE(pending_access_service_until, 0), ?1),
          pending_access_read_until = MAX(COALESCE(pending_access_read_until, 0), ?2)
      WHERE target.id = ?3 AND target.account = ?4 AND target.renewal_decision IS NULL AND (
        (target.pending_access_service_until = ?6 AND target.pending_access_read_until = ?7) OR EXISTS (
          SELECT 1 FROM billing_entitlement AS e WHERE e.account = target.account AND e.paid_through = ?5
          AND (SELECT count(*) FROM billing_mailbox WHERE account = e.account AND renewal_decision IS NULL) <= e.seats
        )
      )
      AND NOT EXISTS (SELECT 1 FROM billing_domain_retirement WHERE name=substr(target.mailbox,instr(target.mailbox,'@')+1) AND locked_at IS NOT NULL AND completed_at IS NULL)
    `, [window.service_until, window.read_until, id, account, paidThrough, pending?.service_until ?? null, pending?.read_until ?? null]).changes > 0
  }

  recordMailboxAccess(id: string, account: string, window: MailboxAccessWindow): void {
    this.db.run(`
      UPDATE billing_mailbox SET service_until = MAX(COALESCE(service_until, 0), ?1),
        read_until = MAX(COALESCE(read_until, 0), ?2),
        pending_access_service_until = CASE WHEN pending_access_service_until <= ?1 AND pending_access_read_until <= ?2 THEN NULL ELSE pending_access_service_until END,
        pending_access_read_until = CASE WHEN pending_access_service_until <= ?1 AND pending_access_read_until <= ?2 THEN NULL ELSE pending_access_read_until END
      WHERE id = ?3 AND account = ?4
    `, [window.service_until, window.read_until, id, account])
  }

  releaseMailboxLease(id: string, lease: string, rejected: boolean): void {
    if (rejected) {
      // A prior request with an unknown outcome may still reach the daemon.
      const released = this.db.run(`
        DELETE FROM billing_mailbox
        WHERE id = ? AND lease_id = ? AND provisioned_at IS NULL AND create_attempts = 1
      `, [id, lease])
      if (released.changes)
        return
    }
    this.db.run('UPDATE billing_mailbox SET lease_id = NULL, lease_until = 0 WHERE id = ? AND lease_id = ?', [id, lease])
  }

  pendingEvents(retryThrough: number, limit: number): RecordedBillingEvent[] {
    return this.db.query<RecordedBillingEvent, [number, number]>(`
      SELECT id, kind, customer FROM billing_event
      WHERE processed_at IS NULL AND COALESCE(last_attempt_at, received_at) <= ?
      ORDER BY COALESCE(last_attempt_at, received_at), id LIMIT ?
    `).all(retryThrough, limit)
  }

  recordReconciliationRun(now: number, accessFailures: number): void {
    this.db.run(`
      INSERT INTO billing_reconciliation_health VALUES (1, ?1, ?2, CASE WHEN ?2 > 0 THEN ?1 END)
      ON CONFLICT(singleton) DO UPDATE SET
        checked_at = excluded.checked_at,
        access_failures = excluded.access_failures,
        access_failure_since = CASE WHEN excluded.access_failures > 0
          THEN COALESCE(billing_reconciliation_health.access_failure_since, excluded.checked_at) END
      WHERE excluded.checked_at >= billing_reconciliation_health.checked_at
    `, [now, accessFailures])
  }

  operations(before: number) {
    return this.db.query<{
      staleMailboxes: number
      staleEvents: number
      checkedAt: number | null
      staleAccess: number
    }, [number]>(`
      SELECT
        (SELECT COUNT(*) FROM billing_mailbox
         WHERE provisioned_at IS NULL AND provisioning_started_at <= ?1) AS staleMailboxes,
        (SELECT COUNT(*) FROM billing_event
         WHERE processed_at IS NULL AND received_at <= ?1) AS staleEvents,
        r.checked_at AS checkedAt,
        CASE WHEN r.access_failure_since <= ?1 THEN r.access_failures ELSE 0 END AS staleAccess
      FROM (SELECT 1) LEFT JOIN billing_reconciliation_health r ON r.singleton = 1
    `).get(before)!
  }

  beginEvent({ id, kind, customer }: RecordedBillingEvent, now: number, retryThrough?: number): { account: string, revision: number } | null {
    return this.db.transaction(() => {
      this.db.run(
        'INSERT INTO billing_event (id, kind, customer, received_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
        [id, kind, customer, now],
      )
      const event = this.db.query<BillingEvent, [string]>('SELECT * FROM billing_event WHERE id = ?').get(id)!
      if (event.customer !== customer || event.kind !== kind)
        throw new Error('Stripe sent conflicting data for a recorded event.')
      if (event.processed_at !== null)
        return null
      if (retryThrough !== undefined && (event.last_attempt_at ?? event.received_at) > retryThrough)
        return null

      const binding = this.db.query<{ account: string }, [string]>('SELECT account FROM billing_customer WHERE customer = ?').get(customer)
      if (!binding) {
        // The billing database contains only Mail-owned customers. Other apps
        // may share the same Stripe account and send events to this endpoint.
        this.db.run('UPDATE billing_event SET processed_at = ? WHERE id = ?', [now, id])
        return null
      }

      this.db.run('UPDATE billing_event SET last_attempt_at = ? WHERE id = ?', [now, id])
      const { account } = binding
      const { revision } = this.db.query<{ revision: number }, [string]>(`
        INSERT INTO billing_entitlement (account, revision) VALUES (?, 1)
        ON CONFLICT(account) DO UPDATE SET revision = revision + 1
        RETURNING revision
      `).get(account)!
      return { account, revision }
    }).immediate()
  }

  finishEvent(id: string, account: string, revision: number, capacity: PaidCapacity | null, now: number): boolean {
    return this.db.transaction(() => {
      const event = this.db.query<BillingEvent, [string]>('SELECT * FROM billing_event WHERE id = ?').get(id)!
      if (event.processed_at !== null)
        return true

      const previous = this.entitlement(account)
      if (!previous || previous.revision !== revision)
        return false

      if (capacity) {
        // Count reservations too, since an in-flight mailbox may already exist in Mail.
        const reviewFrom = Math.max(previous.seats, previous.review_from ?? 0)
        const needsReview = reviewFrom > capacity.seats && this.assignedMailboxCount(account) > capacity.seats
        for (const subscription of new Set([previous.subscription, capacity.subscription])) {
          if (subscription) {
            this.db.run('INSERT OR IGNORE INTO billing_paid_subscription (account, subscription) VALUES (?, ?)', [account, subscription])
          }
        }
        this.db.run(`
          UPDATE billing_entitlement
          SET subscription = ?, invoice = ?, seats = ?, paid_through = ?, review_from = ?
          WHERE account = ?
        `, [capacity.subscription, capacity.invoice, capacity.seats, capacity.paid_through,
          needsReview ? reviewFrom : null, account])
        // The initial invoice carries the attempt metadata from Mail's
        // Checkout reservation, even if its webhook wins the session write.
        if (capacity.checkout_attempt && this.attempt(account)?.id === capacity.checkout_attempt)
          this.recordProductMilestone('paid_checkout_verified', account, now)
      }

      this.db.run('UPDATE billing_event SET processed_at = ? WHERE id = ?', [now, id])
      return true
    }).immediate()
  }
}

let store: BillingStore | undefined
let storePath: string | undefined

export function billingStore(path: string): BillingStore {
  if (!store || storePath !== path) {
    store = new BillingStore(path)
    storePath = path
  }
  return store
}
