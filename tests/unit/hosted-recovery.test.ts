import { Database } from 'bun:sqlite'
import { expect, setSystemTime, test } from 'bun:test'
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hostedBillingConfig } from '../../app/Billing/config'
import { BillingStore } from '../../app/Billing/store'
import { SignupStore } from '../../app/Signup/store'
import { checkHostedRecovery } from '../../scripts/check-hosted-recovery'
import { checkRecoveryAuthority } from '../../scripts/check-hosted-recovery-authority'
import { checkHostedReopen } from '../../scripts/check-hosted-reopen'
import { captureApp, sealCheckpoint, verifyCheckpoint } from '../../scripts/hosted-recovery-checkpoint'
import { billingFixture } from '../helpers/hosted-billing'

test('the recovery report compares assignments and receipts using offline databases', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mail-recovery-check-'))
  try {
    const paths = {
      accounts: join(directory, 'stacks.sqlite'),
      signup: join(directory, 'free.sqlite'),
      billing: join(directory, 'paid.sqlite'),
      native: join(directory, 'native # mail.sqlite'),
    }
    const domain = 'hosted.example.test'
    const custom = 'studio.example.test'
    const freeMailbox = `free@${domain}`
    const paidMailbox = `paid@${custom}`
    const now = 1_800_000_000
    const serviceUntil = now + 3600
    const readUntil = serviceUntil + 3600
    const account = 'fixture-account'
    const verifiedDomain = 'handoff.example.test'
    const recipient = 'fixture-new-domain-owner'

    using auth = new Database(paths.accounts)
    auth.exec('CREATE TABLE users (uuid TEXT NOT NULL UNIQUE)')
    auth.run('INSERT INTO users VALUES (?), (?)', [account, recipient])
    const signup = new SignupStore(paths.signup)
    const signupCode = signup.reserve(freeMailbox, 'free-recovery@example.test', now)!
    const signupId = signup.claim(signupCode, now)!.id
    expect(signup.activate(signupId)).toBe(true)
    const signupCopy = join(directory, 'signup checkpoint.sqlite')
    using signupDb = new Database(paths.signup)
    signupDb.run('VACUUM INTO ?', [signupCopy])
    signup[Symbol.dispose]()
    paths.signup = signupCopy
    const billing = new BillingStore(paths.billing)
    billing.reserveCustomer(account, 'paid-recovery@example.test', now)
    billing.bindCustomer(account, 'cus_fixture')
    const event = { id: 'evt_fixture', kind: 'invoice.paid', customer: 'cus_fixture' }
    const work = billing.beginEvent(event, now)!
    expect(billing.finishEvent(event.id, account, work.revision, {
      subscription: 'sub_fixture', invoice: 'in_fixture', paid_through: serviceUntil, seats: 2,
    }, now)).toBe(true)
    const claim = billing.startDomainClaim(account, custom, now)
    if (typeof claim === 'string')
      throw new Error('Could not create the test domain claim.')
    expect(billing.recordDomainProof(account, claim, now)).toBe('verified')
    const paid = billing.reserveMailbox(account, paidMailbox, 'paid-recovery@example.test', { quotaBytes: 1024, dailyRecipients: 10 }, now, claim)
    if (paid.result !== 'reserved')
      throw new Error('Could not reserve the test paid mailbox.')
    billing.confirmMailbox(paid.assignment.id, paid.lease, now, { service_until: serviceUntil, read_until: readUntil })

    const priorOwner = billing.startDomainClaim(account, verifiedDomain, now)
    if (typeof priorOwner === 'string')
      throw new Error('Could not record the previous domain owner.')
    expect(billing.recordDomainProof(account, priorOwner, now)).toBe('verified')

    // Export the live fixture ledger to a detached SQLite file, like the operator checkpoint.
    const ledgerCopy = join(directory, 'billing checkpoint.sqlite')
    using paidDb = new Database(paths.billing)
    paidDb.run('VACUUM INTO ?', [ledgerCopy])
    paths.billing = ledgerCopy

    using native = new Database(paths.native)
    native.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, enabled INTEGER NOT NULL);
      CREATE TABLE provisioned_mailboxes (mailbox TEXT PRIMARY KEY, user_id INTEGER NOT NULL, actor TEXT NOT NULL,
        operation_id TEXT NOT NULL, revision INTEGER NOT NULL, service_until INTEGER, read_until INTEGER);
      CREATE TABLE provisioning_operations (operation_id TEXT PRIMARY KEY, mailbox TEXT NOT NULL, revision INTEGER NOT NULL);
      CREATE TABLE hosted_domain_retirements (id TEXT PRIMARY KEY, domain TEXT NOT NULL, inventory_sha256 TEXT NOT NULL, retired_at INTEGER NOT NULL);
      CREATE TABLE hosted_retired_mailboxes (mailbox TEXT PRIMARY KEY, user_id INTEGER NOT NULL, retirement_id TEXT NOT NULL);
      CREATE TABLE hosted_sending_holds (user_id INTEGER PRIMARY KEY, placed_at INTEGER NOT NULL);
    `)
    native.run('INSERT INTO users VALUES (1, ?, 0), (2, ?, 1)', [freeMailbox, paidMailbox])
    native.run('INSERT INTO provisioned_mailboxes VALUES (?, 1, ?, ?, 2, NULL, NULL), (?, 2, ?, ?, 2, ?, ?)',
      [freeMailbox, signupId, 'suspend-free', paidMailbox, paid.assignment.id, 'renew-paid', serviceUntil, readUntil])
    native.run('INSERT INTO provisioning_operations VALUES (?, ?, 1), (?, ?, 2), (?, ?, 1), (?, ?, 2)',
      [signupId, freeMailbox, 'suspend-free', freeMailbox, paid.assignment.id, paidMailbox, 'renew-paid', paidMailbox])
    native.run('INSERT INTO hosted_sending_holds VALUES (2, ?)', [now])

    const matching = checkHostedRecovery(paths, domain)
    expect(matching).toMatchObject({
      state: 'local_ledgers_agree', discrepancies: [], stripeReconciliationRequired: true,
      counts: { confirmedFree: 1, confirmedPaid: 1, nativeSuspended: 1, nativeSendingHolds: 1, stripeCustomers: 1 },
    })
    expect(JSON.stringify(matching)).not.toContain(signupCode)
    expect(JSON.stringify(matching)).not.toContain('recovery@example.test')

    const oldNative = join(directory, 'older-native.sqlite')
    native.run('VACUUM INTO ?', [oldNative])
    using older = new Database(oldNative)
    older.run('DELETE FROM provisioning_operations WHERE operation_id = ?', ['suspend-free'])
    older.run('UPDATE provisioned_mailboxes SET service_until = service_until - 1 WHERE mailbox = ?', [paidMailbox])
    const different = checkHostedRecovery({ ...paths, native: oldNative }, domain)
    expect(different).toMatchObject({
      state: 'reconciliation_required',
      discrepancies: [
        { check: 'missing_or_changed_native_assignment', subject: freeMailbox },
        { check: 'paid_access_window_mismatch', subject: paidMailbox },
      ],
    })

    expect(checkHostedRecovery(paths, domain)).toEqual(matching)

    const checkpointDirectory = join(directory, 'checkpoint')
    const appRevision = 'a'.repeat(40)
    const nativeRevision = 'b'.repeat(40)
    setSystemTime(now * 1000)
    await captureApp(checkpointDirectory, appRevision, paths)
    await expect(captureApp(checkpointDirectory, appRevision, paths)).rejects.toThrow()
    const archiveSource = join(directory, 'archive')
    const archive = join(checkpointDirectory, 'native.tgz')
    mkdirSync(join(archiveSource, 'mail'), { recursive: true })
    {
      using dav = new Database(join(archiveSource, 'caldav.db'))
      dav.exec('CREATE TABLE calendar_fixture(id INTEGER PRIMARY KEY)')
    }
    function archiveNative(snapshot: string, destination = archive) {
      copyFileSync(snapshot, join(archiveSource, 'smtp.db'))
      const result = Bun.spawnSync(['tar', '-czf', destination, '-C', archiveSource, 'mail', 'smtp.db', 'caldav.db'])
      expect(result.success).toBe(true)
      chmodSync(destination, 0o600)
    }
    archiveNative(oldNative)
    await expect(sealCheckpoint(checkpointDirectory, domain, nativeRevision)).rejects.toThrow('need reconciliation')
    expect(existsSync(join(checkpointDirectory, 'paired-checkpoint.json'))).toBe(false)
    archiveNative(paths.native)
    const sealed = await sealCheckpoint(checkpointDirectory, domain, nativeRevision)
    expect(sealed).toMatchObject({ appRevision, nativeRevision, paidDomain: domain, stripeReconciliationRequired: true })
    expect(await verifyCheckpoint(checkpointDirectory)).toEqual(sealed)
    const sidecar = join(checkpointDirectory, 'billing.sqlite-wal')
    writeFileSync(sidecar, 'pending SQLite writes')
    await expect(verifyCheckpoint(checkpointDirectory)).rejects.toThrow('journal file')
    unlinkSync(sidecar)
    await expect(sealCheckpoint(checkpointDirectory, domain, nativeRevision)).rejects.toThrow('already sealed')

    const retired = 'old@retired.example.test'
    const digest = 'f'.repeat(64)
    native.run('INSERT INTO users VALUES (3, ?, 0)', [retired])
    native.run("INSERT INTO provisioned_mailboxes VALUES (?, 3, 'retired-actor', 'retired-actor', 1, NULL, NULL)", [retired])
    native.run("INSERT INTO provisioning_operations VALUES ('retired-actor', ?, 1)", [retired])
    native.run("INSERT INTO hosted_domain_retirements VALUES ('retire-native', 'retired.example.test', ?, ?)", [digest, now])
    native.run("INSERT INTO hosted_retired_mailboxes VALUES (?, 3, 'retire-native')", [retired])
    expect(checkHostedRecovery(paths, domain).discrepancies).toEqual([
      { check: 'native_assignment_without_app_receipt', subject: retired },
      { check: 'native_retirement_without_app_receipt', subject: 'retired.example.test' },
    ])
    using billingCheckpoint = new Database(paths.billing)
    billingCheckpoint.run(`
      INSERT INTO billing_domain_retirement
        (id, name, owner, owner_token, mailbox_roster, expires_at, native_id, inventory_sha256, completed_at)
      VALUES ('retire-app', 'retired.example.test', ?, 'fixture-proof', '[]', ?, 'retire-native', ?, ?)
    `, [account, now, digest, now])
    expect(checkHostedRecovery(paths, domain).discrepancies).toEqual([])
    const laterNative = join(directory, 'later-native.sqlite')
    native.run('VACUUM INTO ?', [laterNative])
    using later = new Database(laterNative)
    later.run('UPDATE users SET enabled = 0 WHERE username = ?', [paidMailbox])
    later.run('INSERT INTO provisioning_operations VALUES (?, ?, 3)', ['suspend-paid', paidMailbox])
    later.run('UPDATE provisioned_mailboxes SET revision = 3, operation_id = ? WHERE mailbox = ?', ['suspend-paid', paidMailbox])
    later.run('INSERT INTO hosted_sending_holds VALUES (1, ?)', [now + 1])
    const domainProof = 'private-proof-fixture'
    billingCheckpoint.run('UPDATE billing_domain_claim SET account = ?, token = ?, verified_at = ? WHERE name = ?', [recipient, domainProof, now + 1, verifiedDomain])
    billingCheckpoint.run(`INSERT INTO billing_domain_handoff_audit VALUES
      ('handoff-fixture', ?, ?, ?, 'fixture-operator', ?, '[]', ?)`, [verifiedDomain, account, recipient, digest, now])

    async function sealFixture(name: string, nativePath: string) {
      const destination = join(directory, name)
      await captureApp(destination, appRevision, paths)
      archiveNative(nativePath, join(destination, 'native.tgz'))
      await sealCheckpoint(destination, domain, nativeRevision)
      return destination
    }

    setSystemTime((now + 60) * 1000)
    const reference = await sealFixture('reference', laterNative)
    const corrected = await sealFixture('corrected', laterNative)
    expect(await checkRecoveryAuthority(corrected, reference)).toMatchObject({ state: 'checkpoint_authority_agrees', discrepancies: [] })
    const delta = await checkRecoveryAuthority(checkpointDirectory, reference)
    expect(delta).toMatchObject({
      state: 'reconciliation_required',
      discrepancies: [
        { check: 'verified_domain_owner', subject: verifiedDomain },
        { check: 'domain_handoff_receipt', subject: verifiedDomain },
        { check: 'app_domain_retirement', subject: 'retired.example.test' },
        { check: 'native_mailbox_authority', subject: freeMailbox },
        { check: 'native_mailbox_authority', subject: retired },
        { check: 'native_mailbox_authority', subject: paidMailbox },
        { check: 'native_provisioning_receipt', subject: retired },
        { check: 'native_provisioning_receipt', subject: paidMailbox },
        { check: 'native_retired_mailbox', subject: retired },
        { check: 'native_domain_retirement', subject: 'retired.example.test' },
      ],
    })
    expect(JSON.stringify(delta)).not.toContain(domainProof)
    expect(await verifyCheckpoint(checkpointDirectory)).toEqual(sealed)
    await expect(checkRecoveryAuthority(reference, reference)).rejects.toThrow('distinct sealed checkpoint')
    const missed = { id: 'evt_after_original', kind: 'invoice.paid', customer: 'cus_fixture' } as const
    let calls = 0
    const provider = billingFixture('https://restore.example.test', (request) => {
      calls++
      expect(request.method).toBe('GET')
      const url = new URL(request.url)
      const list = (data: object[]) => Response.json({ object: 'list', has_more: false, data })
      switch (url.pathname) {
        case '/v1/events':
          expect(url.searchParams.get('created[gte]')).toBe(String(now))
          return list([{ id: missed.id, type: missed.kind, created: now + 30, livemode: false, data: { object: { customer: missed.customer } } }])
        case '/v1/customers/cus_fixture':
          return Response.json({ id: missed.customer, livemode: false })
        case '/v1/checkout/sessions':
          return list([])
        case '/v1/subscriptions':
          return list([{ id: 'sub_fixture', customer: missed.customer, livemode: false, status: 'active', latest_invoice: 'in_fixture',
            items: { has_more: false, data: [{ id: 'si_fixture', quantity: 2, price: { id: 'price_month' }, current_period_end: serviceUntil }] } }])
        case '/v1/invoices/in_fixture':
          return Response.json({ id: 'in_fixture', customer: missed.customer, livemode: false, status: 'paid',
            parent: { subscription_details: { subscription: 'sub_fixture' } } })
        case '/v1/invoices/in_fixture/lines':
          return list([{ invoice: 'in_fixture', livemode: false, quantity: 2, amount: 1000,
            period: { start: now, end: serviceUntil }, pricing: { price_details: { price: 'price_month' } },
            parent: { subscription_item_details: { subscription_item: 'si_fixture' } } }])
        default:
          return new Response(null, { status: 500 })
      }
    }, { STRIPE_SECRET_KEY: 'sk_test_mailrestorefixture' })
    try {
      const config = hostedBillingConfig()!
      expect(await checkHostedReopen(checkpointDirectory, checkpointDirectory, reference, config)).toMatchObject({
        state: 'reconciliation_required', stripe: null,
      })
      expect(calls).toBe(0)
      await expect(checkHostedReopen(reference, checkpointDirectory, reference, config)).rejects.toThrow('original backup')
      expect(calls).toBe(0)
      expect(await checkHostedReopen(checkpointDirectory, corrected, reference, config)).toMatchObject({
        state: 'reconciliation_required', authority: { discrepancies: [] }, stripe: { eventsToReplay: [missed], discrepancies: [] },
      })
      billingCheckpoint.run('INSERT INTO billing_event (id, kind, customer, received_at, processed_at) VALUES (?, ?, ?, ?, ?)',
        [missed.id, missed.kind, missed.customer, now + 30, now + 60])
      const reconciled = await sealFixture('reconciled', laterNative)
      expect(await checkHostedReopen(checkpointDirectory, reconciled, reference, config)).toMatchObject({
        state: 'reopen_checks_passed', authority: { discrepancies: [] }, stripe: { eventsToReplay: [], discrepancies: [] },
      })
    }
    finally {
      provider.close()
    }

    appendFileSync(archive, 'tampered')
    await expect(checkRecoveryAuthority(checkpointDirectory, reference)).rejects.toThrow('SHA-256 mismatch')

    billingCheckpoint.run('UPDATE billing_entitlement SET review_from = 4 WHERE account = ?', [account])
    expect(checkHostedRecovery(paths, domain).discrepancies).toEqual([])
    billingCheckpoint.run('UPDATE billing_entitlement SET seats = 0 WHERE account = ?', [account])
    expect(checkHostedRecovery(paths, domain).discrepancies).toEqual([
      { check: 'billing_entitlement_needs_review', subject: account },
    ])
    billingCheckpoint.exec("DELETE FROM billing_entitlement")
    expect(checkHostedRecovery(paths, domain).discrepancies).toEqual([
      { check: 'paid_mailbox_evidence_missing', subject: paidMailbox },
    ])
    expect(existsSync(paths.native + '-wal')).toBe(false)
    expect(existsSync(paths.native + '-shm')).toBe(false)
    const absent = join(directory, 'absent.sqlite')
    expect(() => checkHostedRecovery({ ...paths, native: absent }, domain)).toThrow('complete offline SQLite copy')
    expect(existsSync(absent)).toBe(false)
    writeFileSync(paths.native + '-wal', 'incomplete checkpoint')
    expect(() => checkHostedRecovery(paths, domain)).toThrow('complete offline SQLite copy')
  }
  finally {
    setSystemTime()
    rmSync(directory, { recursive: true, force: true })
  }
})
