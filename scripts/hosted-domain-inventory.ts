import { Database } from 'bun:sqlite'
import { domainName } from '../app/Billing/domain-dns'

interface NativeMailbox {
  mailbox: string
  actor: string | null
  revision: number | null
  access: 'full' | 'read_only' | 'expired' | 'disabled'
  retirement_id?: string | null
}

const nativeActivity = ['pending_delivery', 'hosted_teams', 'team_invitations', 'memberships', 'team_grants', 'calendar_shares', 'forwarding', 'legacy_forwards'] as const

interface NativeInventory extends Record<typeof nativeActivity[number], unknown[]> {
  observed_at: number
  mailboxes: NativeMailbox[]
  sieve_forwarding_present: boolean
}

interface Assignment {
  id: string
  account: string
  mailbox: string
  create_attempts: number
  provisioned_at: number | null
  lease_until: number
  last_access_attempt: number | null
  renewal_decision: string | null
  pending_access_service_until: number | null
  pending_access_read_until: number | null
}

export function readNativeInventory(input: unknown, domain: string): NativeInventory {
  if (!input || typeof input !== 'object' || !('version' in input) || input.version !== 1 || !('domain' in input) || input.domain !== domain
    || !('observed_at' in input) || typeof input.observed_at !== 'number' || !Number.isSafeInteger(input.observed_at)
    || !('mailboxes' in input) || !Array.isArray(input.mailboxes)
    || !('sieve_forwarding_present' in input) || typeof input.sieve_forwarding_present !== 'boolean')
    throw new Error('Use a version 1 native domain inventory for the same domain.')

  const sections = input as unknown as NativeInventory
  for (const field of nativeActivity) {
    if (!Array.isArray(sections[field]))
      throw new Error(`The native inventory is missing ${field}.`)
  }
  const mailboxes = new Set<string>()
  for (const row of sections.mailboxes) {
    if (!row || typeof row.mailbox !== 'string' || !row.mailbox.toLowerCase().endsWith(`@${domain}`)
      || (row.actor !== null && typeof row.actor !== 'string')
      || (row.revision !== null && !Number.isSafeInteger(row.revision))
      || !['full', 'read_only', 'expired', 'disabled'].includes(row.access))
      throw new Error('The native inventory has a mailbox outside the domain or invalid provisioning data.')
    const mailbox = row.mailbox.toLowerCase()
    if (mailboxes.has(mailbox))
      throw new Error('The native inventory contains duplicate mailbox addresses.')
    mailboxes.add(mailbox)
  }
  return sections
}

export function hostedDomainInventory(path: string, name: string, nativeReport: unknown, recipient?: string, now = Math.floor(Date.now() / 1000)) {
  const domain = domainName(name)
  if (!domain)
    throw new Error('Enter a domain such as example.com.')
  const native = readNativeInventory(nativeReport, domain)
  const db = new Database(path, { readonly: true, strict: true })
  try {
    return db.transaction(() => {
      const hasRenewalDecisions = db.query<{ name: string }, []>('PRAGMA table_info(billing_mailbox)').all()
        .some(column => column.name === 'renewal_decision')
      const renewalSeat = hasRenewalDecisions ? 'AND renewal_decision IS NULL' : ''
      const owner = db.query<{ account: string, verified_at: number }, [string]>(`
        SELECT account, verified_at FROM billing_domain_claim WHERE name = ? AND verified_at IS NOT NULL
      `).get(domain)
      const assignments = db.query<Assignment, [string]>(`
        SELECT id, account, mailbox, create_attempts, provisioned_at, lease_until, last_access_attempt,
               pending_access_service_until, pending_access_read_until,
               ${hasRenewalDecisions ? 'renewal_decision' : 'NULL AS renewal_decision'}
        FROM billing_mailbox WHERE substr(mailbox, -length(?1)-1) = ('@'||?1) COLLATE NOCASE ORDER BY mailbox
      `).all(domain)
      const byAddress = new Map(native.mailboxes.map(mailbox => [mailbox.mailbox.toLowerCase(), mailbox]))
      const mailboxes = assignments.map((assignment) => {
        const address = assignment.mailbox.toLowerCase()
        const found = byAddress.get(address)
        byAddress.delete(address)
        const billing = assignment.provisioned_at !== null ? 'confirmed' : assignment.create_attempts > 0 ? 'unconfirmed_native_write' : 'reserved'
        const agreement = !found ? 'missing_on_native' : found.actor === assignment.id ? 'same_assignment' : 'actor_mismatch'
        return {
          mailbox: assignment.mailbox, account: assignment.account, assignment: assignment.id, billing, agreement,
          ownerMismatch: owner?.account !== assignment.account, activeLease: assignment.lease_until > now,
          lastAccessAttempt: assignment.last_access_attempt, native: found ?? null,
          renewalDecision: assignment.renewal_decision,
          unconfirmedAccessWindow: assignment.pending_access_service_until === null ? null : {
            service_until: assignment.pending_access_service_until, read_until: assignment.pending_access_read_until,
          },
        }
      })
      const nativeOnly = [...byAddress.values()]
      const invitation = db.query<{ count: number }, [string, number]>(`
        SELECT count(*) AS count FROM billing_mailbox_invitation WHERE domain = ? AND accepted_at IS NULL AND expires_at > ?
      `).get(domain, now)!
      const pendingOffer = db.query<{ id: string, expires_at: number }, [string, number]>(`
        SELECT id, expires_at FROM billing_domain_transfer WHERE name = ? AND accepted_account IS NULL AND expires_at > ?
      `).get(domain, now)
      const seatUsage = (account: string) => {
        const row = db.query<{ seats: number, paid_through: number, review_from: number | null, used: number }, [string]>(`
          SELECT seats, paid_through, review_from,
                 (SELECT count(*) FROM billing_mailbox WHERE account = e.account ${renewalSeat}) AS used
          FROM billing_entitlement e WHERE account = ?
        `).get(account)
        const active = Boolean(row && row.seats > 0 && row.paid_through > now)
        if (row && row.used <= row.seats)
          row.review_from = null
        return { account, ...row, active, available: active && row ? Math.max(0, row.seats - row.used) : 0 }
      }
      const recipientCapacity = recipient ? seatUsage(recipient) : null
      return {
        version: 1, domain, observedAt: now, nativeObservedAt: native.observed_at, owner,
        ownerCapacity: owner ? seatUsage(owner.account) : null,
        recipientCapacity,
        recipientCapacityCoversBillingAssignments: recipientCapacity === null ? null : Boolean(owner && recipient !== owner.account
          && recipientCapacity.active && recipientCapacity.available >= assignments.filter(row => row.renewal_decision === null).length),
        mailboxes, nativeOnly,
        pendingMailboxInvitations: invitation.count, pendingOffer,
        nativeActivity: Object.fromEntries(nativeActivity.map(key => [key, native[key].length])),
        nativeSieveForwardingPresent: native.sieve_forwarding_present,
      }
    })()
  }
  finally {
    db.close()
  }
}

if (import.meta.main) {
  const [domain, ledger, snapshot, recipient, ...extra] = Bun.argv.slice(2)
  if (!domain || !ledger || !snapshot || extra.length)
    throw new Error('Usage: bun scripts/hosted-domain-inventory.ts <domain> <billing-ledger.sqlite> <native-inventory.json> [recipient-account]')
  const report = hostedDomainInventory(ledger, domain, await Bun.file(snapshot).json(), recipient)
  console.log(JSON.stringify(report, null, 2))
}
