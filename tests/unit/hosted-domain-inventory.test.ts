import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BillingStore } from '../../app/Billing/store'
import { hostedDomainInventory } from '../../scripts/hosted-domain-inventory'

test('domain inventory distinguishes a lost native reply, a blocked lease, and insufficient recipient seats', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mail-domain-audit-'))
  try {
    const path = join(directory, 'billing.sqlite')
    const domain = 'studio.example.test'
    const store = new BillingStore(path)
    const now = Math.floor(Date.now() / 1000)
    function pay(account: string, seats: number) {
      const customer = `cus_${account}`
      store.reserveCustomer(account, `${account}@example.test`, now)
      store.bindCustomer(account, customer)
      const event = { id: `event_${account}`, customer, kind: 'invoice.paid' }
      const payment = store.beginEvent(event, now)!
      expect(store.finishEvent(event.id, account, payment.revision, { subscription: 'sub', invoice: 'in', seats, paid_through: now + 3600 }, now)).toBe(true)
    }
    pay('current-owner', 4)
    pay('recipient', 2)
    const claim = store.startDomainClaim('current-owner', domain, now)
    if (typeof claim === 'string') throw new Error(`Domain setup failed (${claim}).`)
    expect(store.recordDomainProof('current-owner', claim, now)).toBe('verified')
    function reserve(account: string, mailbox: string) {
      const result = store.reserveMailbox(account, mailbox, `${account}@example.test`, { quotaBytes: 1024, dailyRecipients: 10 }, now)
      if (result.result !== 'reserved') throw new Error(`Reservation failed (${result.result}).`)
      return result
    }
    const ready = reserve('current-owner', `ready@${domain}`)
    store.confirmMailbox(ready.assignment.id, ready.lease, now)
    const unconfirmed = reserve('current-owner', `unconfirmed@${domain}`)
    expect(store.beginMailboxCreation(unconfirmed.assignment.id, unconfirmed.lease, now)).toBe(now + 3600)
    store.releaseMailboxLease(unconfirmed.assignment.id, unconfirmed.lease, false)
    const inFlight = reserve('current-owner', `pending@${domain}`)
    reserve('recipient', `existing@sub.${domain}`)

    const unmanaged = { mailbox: `operator@${domain}`, actor: null, revision: null, access: 'full' }
    const native = {
      version: 1, domain, observed_at: now, pending_delivery: [{}], hosted_teams: [], team_invitations: [], memberships: [],
      team_grants: [{}], calendar_shares: [], forwarding: [], legacy_forwards: [], sieve_forwarding_present: true,
      mailboxes: [
        { mailbox: ready.assignment.mailbox, actor: ready.assignment.id, revision: 2, access: 'read_only' },
        { mailbox: unconfirmed.assignment.mailbox, actor: unconfirmed.assignment.id, revision: 1, access: 'full' },
        unmanaged,
      ],
    }
    const report = hostedDomainInventory(path, domain.toUpperCase(), native, 'recipient', now)
    expect(report.owner?.account).toBe('current-owner')
    expect(report.ownerCapacity).toMatchObject({ seats: 4, used: 3, available: 1 })
    expect(report.recipientCapacity).toMatchObject({ seats: 2, used: 1, available: 1 })
    expect(report.recipientCapacityCoversBillingAssignments).toBe(false)
    expect(report.nativeActivity).toMatchObject({ pending_delivery: 1, team_grants: 1 })
    expect(report.nativeSieveForwardingPresent).toBe(true)
    expect(report.nativeOnly).toEqual([unmanaged])
    expect(report.mailboxes).toHaveLength(3)
    expect(report.mailboxes).toEqual(expect.arrayContaining([
      expect.objectContaining({ mailbox: ready.assignment.mailbox, billing: 'confirmed', agreement: 'same_assignment', native: native.mailboxes[0] }),
      expect.objectContaining({ mailbox: unconfirmed.assignment.mailbox, billing: 'unconfirmed_native_write', agreement: 'same_assignment', activeLease: false }),
      expect.objectContaining({ mailbox: inFlight.assignment.mailbox, billing: 'reserved', agreement: 'missing_on_native', activeLease: true }),
    ]))
    const mismatched = { ...native, mailboxes: [{ ...native.mailboxes[0]!, actor: 'different-assignment' }] }
    expect(hostedDomainInventory(path, domain, mismatched, 'recipient', now).mailboxes.find(row => row.mailbox === ready.assignment.mailbox)?.agreement).toBe('actor_mismatch')
    expect(() => hostedDomainInventory(path, 'other.example.test', native)).toThrow('same domain')
    expect(() => hostedDomainInventory(path, domain, { ...native, mailboxes: [...native.mailboxes, unmanaged] })).toThrow('duplicate')
    const missing = join(directory, 'absent.sqlite')
    expect(() => hostedDomainInventory(missing, domain, native)).toThrow()
    expect(existsSync(missing)).toBe(false)
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
