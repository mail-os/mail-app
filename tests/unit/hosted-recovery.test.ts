import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BillingStore } from '../../app/Billing/store'
import { SignupStore } from '../../app/Signup/store'
import { checkHostedRecovery } from '../../scripts/check-hosted-recovery'
import { captureApp, sealCheckpoint, verifyCheckpoint } from '../../scripts/hosted-recovery-checkpoint'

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

    using auth = new Database(paths.accounts)
    auth.exec('CREATE TABLE users (uuid TEXT NOT NULL UNIQUE)')
    auth.run('INSERT INTO users VALUES (?)', [account])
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
      CREATE TABLE hosted_domain_retirements (id TEXT PRIMARY KEY, domain TEXT NOT NULL, inventory_sha256 TEXT NOT NULL);
      CREATE TABLE hosted_retired_mailboxes (mailbox TEXT PRIMARY KEY, user_id INTEGER NOT NULL, retirement_id TEXT NOT NULL);
      CREATE TABLE hosted_sending_holds (user_id INTEGER PRIMARY KEY);
    `)
    native.run('INSERT INTO users VALUES (1, ?, 0), (2, ?, 1)', [freeMailbox, paidMailbox])
    native.run('INSERT INTO provisioned_mailboxes VALUES (?, 1, ?, ?, 2, NULL, NULL), (?, 2, ?, ?, 2, ?, ?)',
      [freeMailbox, signupId, 'suspend-free', paidMailbox, paid.assignment.id, 'renew-paid', serviceUntil, readUntil])
    native.run('INSERT INTO provisioning_operations VALUES (?, ?, 1), (?, ?, 2), (?, ?, 1), (?, ?, 2)',
      [signupId, freeMailbox, 'suspend-free', freeMailbox, paid.assignment.id, paidMailbox, 'renew-paid', paidMailbox])
    native.exec('INSERT INTO hosted_sending_holds VALUES (2)')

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
    await captureApp(checkpointDirectory, appRevision, paths)
    await expect(captureApp(checkpointDirectory, appRevision, paths)).rejects.toThrow()
    const archiveSource = join(directory, 'archive')
    const archive = join(checkpointDirectory, 'native.tgz')
    mkdirSync(join(archiveSource, 'mail'), { recursive: true })
    {
      using dav = new Database(join(archiveSource, 'caldav.db'))
      dav.exec('CREATE TABLE calendar_fixture(id INTEGER PRIMARY KEY)')
    }
    function archiveNative(snapshot: string) {
      copyFileSync(snapshot, join(archiveSource, 'smtp.db'))
      const result = Bun.spawnSync(['tar', '-czf', archive, '-C', archiveSource, 'mail', 'smtp.db', 'caldav.db'])
      expect(result.success).toBe(true)
      chmodSync(archive, 0o600)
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
    appendFileSync(archive, 'tampered')
    await expect(verifyCheckpoint(checkpointDirectory)).rejects.toThrow('SHA-256 mismatch')

    const retired = 'old@retired.example.test'
    const digest = 'f'.repeat(64)
    native.run('INSERT INTO users VALUES (3, ?, 0)', [retired])
    native.run("INSERT INTO provisioned_mailboxes VALUES (?, 3, 'retired-actor', 'retired-actor', 1, NULL, NULL)", [retired])
    native.run("INSERT INTO hosted_domain_retirements VALUES ('retire-native', 'retired.example.test', ?)", [digest])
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
    rmSync(directory, { recursive: true, force: true })
  }
})
