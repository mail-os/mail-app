import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { app } from '@stacksjs/config'
import { resetRateLimiters } from '@stacksjs/router'
import { featureTest } from '@stacksjs/testing'
import { hostedPaidMailboxConfig } from '../../app/Billing/config'
import { synchronizePaidMailboxAccess } from '../../app/Billing/mailbox-access'
import { billingStore } from '../../app/Billing/store'
import { loadProvisioningClient } from '../../app/Provisioning/client'
import { applyHostedDomainTransfer } from '../../scripts/apply-hosted-domain-transfer'
import { lockHostedRetirement, releaseRetiredDomain } from '../../scripts/retire-hosted-domain'
import { domainDnsFixture } from '../helpers/domain-dns'
import { billingFixture, prepareBillingAccounts } from '../helpers/hosted-billing'

const binary = process.env.MAIL_TEST_INVENTORY_NATIVE
const engine = process.env.MAIL_TEST_PAID_PROVISIONING_URL
const domain = 'handoff.example.test'
const domains = '/api/billing/domains'
const transfers = `${domains}/transfer`

test.skipIf(!binary || !engine)('occupied handoff retains mailbox access and retirement releases the domain after native confirmation', async () => {
  const runtime = process.env.MAIL_TEST_INVENTORY_RUNTIME
  const inbox = process.env.MAIL_TEST_PAID_WEBMAIL_ORIGIN!
  if (!runtime || !engine?.startsWith('http://127.0.0.1:') || !inbox.startsWith('https://127.0.0.1:'))
    throw new Error('Use a disposable local engine for this test.')
  const { cwd, env } = JSON.parse(runtime) as { cwd: string, env: Record<string, string> }
  const ca = await Bun.file(process.env.MAIL_TEST_PAID_WEBMAIL_CA!).text()
  const origin = new URL(app.url.startsWith('http') ? app.url : `https://${app.url}`).origin
  const now = Math.floor(Date.now() / 1000)
  const fixture = billingFixture(origin, () => new Response('Unexpected Stripe request', { status: 500 }), {
    MAIL_HOSTED_DOMAIN_SETUP_ENABLED: 'true', MAIL_HOSTED_DOMAIN_MX: 'inbound.mail.example.test',
    MAIL_HOSTED_DOMAIN_SPF_INCLUDE: '_spf.mail.example.test', MAIL_HOSTED_DOMAIN_DKIM_SELECTOR: 'service',
    MAIL_HOSTED_BILLING_GRACE_SECONDS: '0', MAIL_HOSTED_BILLING_READ_ONLY_SECONDS: '0',
    MAIL_HOSTED_PAID_MAILBOXES_ENABLED: 'true', MAIL_HOSTED_PAID_MAILBOX_DOMAIN: 'hosted.example.test',
    MAIL_HOSTED_PAID_MAILBOX_QUOTA_BYTES: '1048576', MAIL_HOSTED_PAID_MAILBOX_SEND_RECIPIENTS_PER_DAY: '7',
    MAIL_PROVISIONING_URL: engine, MAIL_PROVISIONING_TOKEN: process.env.MAIL_TEST_PAID_PROVISIONING_TOKEN!,
    MAIL_PROVISIONING_SDK_CANDIDATE: process.env.MAIL_TEST_PAID_PROVISIONING_SDK ?? '', MAIL_WEBMAIL_ORIGIN: inbox,
  })
  const dns = await domainDnsFixture()
  const ledger = new Database(fixture.path)
  resetRateLimiters()
  try {
    await prepareBillingAccounts()
    const store = billingStore(fixture.path)
    function native(...args: string[]) {
      const result = Bun.spawnSync([binary!, ...args], { cwd, env })
      if (result.exitCode) throw new Error(result.stderr.toString())
      return result.stdout.toString()
    }
    function pay(account: string, seats: number, revision = 1, paidThrough = now + 7200) {
      const customer = `cus_${account}`
      store.reserveCustomer(account, `${account}@example.test`, now)
      store.bindCustomer(account, customer)
      const event = { id: `evt_${account}_${revision}`, customer, kind: 'invoice.paid' }
      const bound = store.beginEvent(event, now)!
      expect(store.finishEvent(event.id, bound.account, bound.revision, {
        subscription: `sub_${account}`, invoice: `in_${account}_${revision}`, seats, paid_through: paidThrough,
      }, now)).toBe(true)
    }
    async function verified(label: string, seats: number) {
      const email = `occupied-${label}@example.test`
      const original = await User.create({ name: label, email, password: crypto.randomUUID() })
      await db.unsafe('UPDATE users SET email_verified_at = ? WHERE id = ?', [new Date().toISOString(), original.id]).execute()
      const user = (await User.find(original.id))!
      pay(user.uuid!, seats)
      return { account: user.uuid!, email, client: featureTest(origin).actingAs(user).withHeaders({ Origin: origin }) }
    }
    const owner = await verified('owner', 3)
    const recipient = await verified('recipient', 1)
    const stranger = await verified('stranger', 2)
    const { domain: claim } = await (await owner.client.post(domains, { name: domain })).assertStatus(200).json()
    dns.txt.set(claim.proof.name, [[claim.proof.value]])
    await (await owner.client.post(`${domains}/check`, { name: domain })).assertStatus(200)

    const password = crypto.randomUUID()
    const mailbox = `first@${domain}`
    const second = `second@${domain}`
    for (const name of ['first', 'second'])
      await (await owner.client.post('/api/billing/mailboxes', { name, domain, password })).assertStatus(201)
    const { team } = await (await owner.client.post(`${domains}/team`, { domain, mailbox, name: 'Existing team' })).assertStatus(201).json()
    native('team', 'member', team.id, second, 'member')
    native('team', 'grant', team.id, mailbox, second, 'mailbox')

    const send = (subject: string) => {
      const program = `import smtplib,ssl,sys
from email.message import EmailMessage
port,cert,to,subject=sys.argv[1:]
with smtplib.SMTP('127.0.0.1',int(port),timeout=10) as smtp:
    smtp.starttls(context=ssl.create_default_context(cafile=cert))
    message=EmailMessage()
    message['From']='origin@example.test'
    message['To']=to
    message['Subject']=subject
    message.set_content('fixture delivery')
    assert smtp.send_message(message)=={}`
      const result = Bun.spawnSync(['python3', '-c', program, process.env.MAIL_TEST_INVENTORY_SMTP_PORT!, process.env.MAIL_TEST_PAID_WEBMAIL_CA!, mailbox, subject])
      if (result.exitCode) throw new Error(result.stderr.toString())
    }
    async function signIn(address: string, secret: string) {
      return fetch(`${inbox}/webmail/auth/login`, {
        method: 'POST', tls: { ca }, headers: { Origin: inbox, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: address, password: secret }),
      })
    }
    send('Retained before transfer')

    const { offer } = await (await owner.client.post(transfers, { action: 'offer', name: domain, recipient: recipient.email, retainsMailboxes: true })).assertStatus(200).json()
    const { incoming: [received] } = await (await recipient.client.get(transfers)).assertStatus(200).json()
    expect(received).toMatchObject({ id: offer.id, retainsMailboxes: true, awaitingOperator: false, mailboxCount: 2 })
    await (await recipient.client.post(transfers, { action: 'accept', id: offer.id })).assertStatus(400)
    const consent = { action: 'accept', id: offer.id, retainsMailboxes: true }
    await (await stranger.client.post(transfers, consent)).assertStatus(404)
    await (await stranger.client.post(transfers, { action: 'decline', id: offer.id })).assertStatus(404)
    await (await recipient.client.post(transfers, consent)).assertStatus(409)
    dns.txt.set(claim.proof.name, [[claim.proof.value], [received.proof.value]])
    await (await recipient.client.post(transfers, consent)).assertStatus(202).assertJson({ awaitingOperator: true })
    expect(store.domainClaim(recipient.account, domain)).toBeNull()

    const path = join(cwd, 'reviewed-native-inventory.json')
    await Bun.write(path, native('domain', 'inventory', domain))
    const apply = () => applyHostedDomainTransfer(offer.id, path, 'local-operator:test')
    await expect(apply()).rejects.toThrow('enough active paid seats')
    pay(recipient.account, 2, 2, now + 3600)
    await expect(apply()).rejects.toThrow('does not cover the retained mailbox deadlines')
    pay(recipient.account, 2, 3, now + 10_800)
    const reviewedClaim = store.domainClaim(owner.account, domain)!
    const extra = store.reserveMailbox(owner.account, `extra@${domain}`, owner.email, { quotaBytes: 1048576, dailyRecipients: 7 }, now, reviewedClaim)
    if (extra.result !== 'reserved') throw new Error('Expected an additional reservation after consent.')
    await (await recipient.client.post(transfers, consent)).assertStatus(409)
    await expect(apply()).rejects.toThrow('pending or mismatched')
    // The test reservation never reached native Mail.
    ledger.run('DELETE FROM billing_mailbox WHERE id = ?', [extra.assignment.id])

    // An access update was sent, but the app never received the reply.
    const row = store.transferMailboxes(domain).find(item => item.mailbox === mailbox)!
    const window = { service_until: now + 7300, read_until: now + 7300 }
    expect(store.beginMailboxAccessWrite(row.id, owner.account, now + 7200, window)).toBe(true)
    const sdk = await loadProvisioningClient(hostedPaidMailboxConfig()!)
    const live = await sdk.mailbox(mailbox, row.id)
    const updated = await sdk.applyAccess!({ mailbox, actor: row.id, operation_id: crypto.randomUUID(), revision: live.revision + 1, access_window: window })
    await expect(apply()).rejects.toThrow('pending or mismatched')
    expect(updated.access_window).toEqual(window)
    expect(await synchronizePaidMailboxAccess()).toBe(0)
    await expect(apply()).rejects.toThrow('review a fresh inventory')
    await Bun.write(path, native('domain', 'inventory', domain))

    dns.txt.set(claim.proof.name, [[received.proof.value]])
    await expect(apply()).rejects.toThrow('Both ownership TXT proofs')
    dns.txt.set(claim.proof.name, [[claim.proof.value], [received.proof.value]])
    ledger.exec(`CREATE TRIGGER reject_handoff_audit BEFORE INSERT ON billing_domain_handoff_audit
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`)
    await expect(apply()).rejects.toThrow('fixture audit failure')
    expect(store.domainClaim(owner.account, domain)?.verified_at).toBeGreaterThanOrEqual(now)
    expect(store.transferMailboxes(domain).every(item => item.account === owner.account)).toBe(true)
    ledger.exec('DROP TRIGGER reject_handoff_audit')
    const receipt = await apply()
    expect(receipt).toMatchObject({ owner: owner.account, recipient: recipient.account, domain, operator: 'local-operator:test' })
    expect(JSON.parse(receipt.mailboxes)).toHaveLength(2)
    expect(await applyHostedDomainTransfer(offer.id, `${path}.missing`, 'local-operator:retry')).toEqual(receipt)
    expect(store.domainClaim(owner.account, domain)).toBeNull()
    expect(store.domainClaim(recipient.account, domain)?.verified_at).toBeGreaterThanOrEqual(now)
    expect(store.beginMailboxAccessWrite(row.id, owner.account, now + 7200, window)).toBe(false)
    expect(store.transferMailboxes(domain).every(item => item.account === recipient.account)).toBe(true)
    await (await recipient.client.post(transfers, { action: 'decline', id: offer.id })).assertStatus(404)
    await (await recipient.client.get(`${domains}/team?domain=${domain}`)).assertStatus(200).assertJson({ team: null, owners: [] })
    await (await recipient.client.post(`${domains}/team`, { mailbox, domain, name: 'Attempted replacement' })).assertStatus(409)
    await (await recipient.client.post('/api/billing/mailboxes', { name: 'first', domain, password: 'a-different-fixture-password' })).assertStatus(409)
    expect((await signIn(mailbox, 'a-different-fixture-password')).status).toBe(401)
    send('Delivered after transfer')
    const signedIn = await signIn(mailbox, password)
    expect(signedIn.status).toBe(200)
    const cookie = signedIn.headers.get('Set-Cookie')!.split(';')[0]!
    const list = await fetch(`${inbox}/webmail/api/messages?folder=INBOX`, { tls: { ca }, headers: { Cookie: cookie } })
    const listing = await list.json() as { items: Array<{ subject: string }> }
    expect(new Set(listing.items.map(item => item.subject))).toEqual(new Set(['Retained before transfer', 'Delivered after transfer']))
    const final = JSON.parse(native('domain', 'inventory', domain))
    expect(final.team_grants).toContainEqual({ team: team.id, source: mailbox, grantee: second, scope: 'mailbox', resource: '' })
    expect(final.mailboxes.find((item: { mailbox: string }) => item.mailbox === mailbox).recovery).toBe(owner.email)

    resetRateLimiters()
    const retire = `${domains}/retirement`
    await (await stranger.client.post(retire, { name: domain, confirm: domain })).assertStatus(404)
    await (await recipient.client.post(retire, { name: domain, confirm: 'typo.example.test' })).assertStatus(400)
    const request = () => recipient.client.post(retire, { name: domain, confirm: domain })
    const { retirement: canceled } = await (await request()).assertStatus(202).json()
    await (await recipient.client.post(retire, { name: domain, cancel: canceled.id })).assertStatus(200).assertJson({ retirement: null })
    const { retirement } = await (await request()).assertStatus(202).json()
    await expect(releaseRetiredDomain(retirement.id, 'local-operator:test')).rejects.toThrow('Lock the reviewed retirement')
    await Bun.write(path, native('domain', 'inventory', domain))
    const lock = await lockHostedRetirement(retirement.id, path, 'local-operator:test')
    expect(lock.native_id).toBeTruthy()
    expect(await lockHostedRetirement(retirement.id, path, 'local-operator:retry')).toEqual(lock)
    await (await recipient.client.post(retire, { name: domain, cancel: retirement.id })).assertStatus(409)
    expect(store.beginMailboxAccessWrite(row.id, recipient.account, now + 10_800, window)).toBe(false)
    await (await recipient.client.post(`${domains}/release`, { name: domain, proof: received.proof.value })).assertStatus(409)
    await expect(releaseRetiredDomain(retirement.id, 'local-operator:test')).rejects.toThrow()
    expect(store.transferMailboxes(domain)).toHaveLength(2)
    const nativeReceipt = JSON.parse(native('domain', 'retire', lock.native_id!, path, '--yes'))
    expect(nativeReceipt.mailbox_count).toBe(2)
    expect(await sdk.retirement!(lock.native_id!)).toEqual(nativeReceipt)

    dns.txt.delete(claim.proof.name)
    await expect(releaseRetiredDomain(retirement.id, 'local-operator:test')).rejects.toThrow('TXT proof')
    expect(store.domainClaim(recipient.account, domain)).not.toBeNull()
    dns.txt.set(claim.proof.name, [[received.proof.value]])
    ledger.exec(`CREATE TRIGGER fail_retirement_release BEFORE UPDATE OF completed_at ON billing_domain_retirement
      BEGIN SELECT RAISE(ABORT, 'fixture release failure'); END`)
    await expect(releaseRetiredDomain(retirement.id, 'local-operator:test')).rejects.toThrow('fixture release failure')
    expect(store.transferMailboxes(domain)).toHaveLength(2)
    expect(store.domainClaim(recipient.account, domain)).not.toBeNull()
    ledger.exec('DROP TRIGGER fail_retirement_release')
    const released = await releaseRetiredDomain(retirement.id, 'local-operator:test')
    expect(released.completed_at).toBeGreaterThanOrEqual(now)
    expect(await releaseRetiredDomain(retirement.id, 'local-operator:retry')).toEqual(released)
    expect(store.transferMailboxes(domain)).toEqual([])
    expect(store.domainClaim(recipient.account, domain)).toBeNull()
    expect((await signIn(mailbox, password)).status).toBe(401)

    const { domain: reclaimed } = await (await stranger.client.post(domains, { name: domain })).assertStatus(200).json()
    expect(reclaimed.proof.value).not.toBe(received.proof.value)
    dns.txt.set(claim.proof.name, [[reclaimed.proof.value]])
    await (await stranger.client.post(`${domains}/check`, { name: domain })).assertStatus(200)
    await (await stranger.client.post('/api/billing/mailboxes', { name: 'first', domain, password })).assertStatus(409)
    await (await stranger.client.post('/api/billing/mailboxes', { name: 'new-owner', domain, password })).assertStatus(201)
  }
  finally {
    ledger.close()
    dns.close()
    fixture.close()
    resetRateLimiters()
  }
}, 30_000)
