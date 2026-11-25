import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { app } from '@stacksjs/config'
import { resetRateLimiters } from '@stacksjs/router'
import { featureTest } from '@stacksjs/testing'
import { billingStore } from '../../app/Billing/store'
import { domainDnsFixture } from '../helpers/domain-dns'
import { billingFixture, prepareBillingAccounts } from '../helpers/hosted-billing'

const domains = '/api/billing/domains'
const transfers = `${domains}/transfer`
const name = 'handoff.example.test'

test('a verified paid account can accept an unused domain with fresh DNS and the owner’s consent', async () => {
  const origin = new URL(app.url.startsWith('http') ? app.url : `https://${app.url}`).origin
  const now = Math.floor(Date.now() / 1000)
  const fixture = billingFixture(origin, () => new Response('Unexpected Stripe request', { status: 500 }), {
    MAIL_HOSTED_DOMAIN_SETUP_ENABLED: 'true',
    MAIL_HOSTED_DOMAIN_MX: 'inbound.mail.example.test',
    MAIL_HOSTED_DOMAIN_SPF_INCLUDE: '_spf.mail.example.test',
    MAIL_HOSTED_DOMAIN_DKIM_SELECTOR: 'service',
  })
  const dns = await domainDnsFixture()
  const ledger = new Database(fixture.path)
  resetRateLimiters()
  try {
    await prepareBillingAccounts()
    const store = billingStore(fixture.path)
    const users = []
    for (const role of ['owner', 'recipient', 'unrelated']) {
      const email = `transfer-${role}@example.test`
      const original = await User.create({ name: `Domain transfer ${role}`, email, password: 'fixture-account-password' })
      await db.unsafe('UPDATE users SET email_verified_at = ? WHERE id = ?', [new Date().toISOString(), original.id]).execute()
      const user = (await User.find(original.id))!
      const account = user.uuid!
      const customer = `cus_transfer_${role}`
      store.reserveCustomer(account, email, now)
      store.bindCustomer(account, customer)
      const event = { id: `evt_transfer_${role}`, kind: 'invoice.paid', customer }
      const bound = store.beginEvent(event, now)!
      store.finishEvent(event.id, bound.account, bound.revision, {
        subscription: `sub_transfer_${role}`, invoice: `in_transfer_${role}`, seats: 2, paid_through: now + 7200,
      }, now)
      users.push({ account, email, client: featureTest(origin).actingAs(user).withHeaders({ Origin: origin }) })
    }
    const [owner, recipient, stranger] = users
    if (!owner || !recipient || !stranger) throw new Error('Expected three transfer test accounts.')
    const { domain: old } = await (await owner.client.post(domains, { name })).assertStatus(200).json()
    const { domain: competing } = await (await stranger.client.post(domains, { name })).assertStatus(200).json()
    const proof = old.proof.name
    dns.txt.set(proof, [[old.proof.value]])
    await (await owner.client.post(`${domains}/check`, { name })).assertStatus(200)
    const offer = () => owner.client.post(transfers, { action: 'offer', name, recipient: recipient.email.toUpperCase() })
    const received = async () => (await (await recipient.client.get(transfers)).assertStatus(200).json()).incoming
    await (await featureTest(origin).get(transfers)).assertStatus(401)
    await (await stranger.client.post(transfers, { action: 'offer', name, recipient: recipient.email })).assertStatus(404)
    await (await offer()).assertStatus(200)
    const [canceled] = await received()
    await (await offer()).assertStatus(200)
    expect(await received()).toEqual([canceled])
    expect((await (await owner.client.get(transfers)).assertStatus(200).json()).outgoing).toEqual([
      { id: canceled.id, name, recipient: recipient.email, expiresAt: canceled.expiresAt },
    ])
    await (await stranger.client.get(transfers)).assertStatus(200).assertJson({ incoming: [], outgoing: [] })
    await (await stranger.client.post(transfers, { action: 'accept', id: canceled.id })).assertStatus(404)
    await (await recipient.client.post(transfers, { action: 'revoke', id: canceled.id })).assertStatus(404)
    await (await recipient.client.post(transfers, { action: 'accept', id: canceled.id })).assertStatus(409)
    dns.txt.set(proof, [[old.proof.value], [canceled.proof.value]])
    const queried = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<void>()
    dns.beforeTxt.set(proof, async () => {
      queried.resolve()
      await answer.promise
    })
    const pending = recipient.client.post(transfers, { action: 'accept', id: canceled.id })
    try {
      // The request must reach DNS before the owner revokes its invitation.
      const observed = await Promise.race([queried.promise.then(() => true), pending.then(() => false)])
      expect(observed).toBe(true)
      await (await owner.client.post(transfers, { action: 'revoke', id: canceled.id })).assertStatus(200)
    }
    finally {
      dns.beforeTxt.delete(proof)
      answer.resolve()
    }
    await (await pending).assertStatus(404)

    await (await offer()).assertStatus(200)
    const [expired] = await received()
    ledger.run('UPDATE billing_domain_transfer SET expires_at = ? WHERE id = ?', [now - 1, expired.id])
    await (await recipient.client.post(transfers, { action: 'accept', id: expired.id })).assertStatus(404)
    await (await offer()).assertStatus(200)
    const [current] = await received()
    expect(current.proof.value).not.toBe(old.proof.value)
    expect(current.proof.value).not.toBe(expired.proof.value)
    dns.txt.set(proof, [[old.proof.value], [current.proof.value]])
    const accept = () => recipient.client.post(transfers, { action: 'accept', id: current.id })
    ledger.run('UPDATE billing_entitlement SET paid_through = ? WHERE account = ?', [now - 1, recipient.account])
    await (await accept()).assertStatus(409)
    ledger.run('UPDATE billing_entitlement SET paid_through = ? WHERE account = ?', [now + 7200, recipient.account])

    // A reservation can appear after an offer is sent, even before native setup starts.
    const oldClaim = store.domainClaim(owner.account, name)!
    const assignment = store.reserveMailbox(owner.account, `desk@${name}`, owner.email, { quotaBytes: 1024, dailyRecipients: 10 }, now, oldClaim)
    expect(assignment.result).toBe('reserved')
    if (assignment.result !== 'reserved') throw new Error('Mailbox reservation unexpectedly failed.')
    await (await accept()).assertStatus(409)
    store.confirmMailbox(assignment.assignment.id, assignment.lease, now)
    await (await accept()).assertStatus(409)
    expect(store.domainClaim(owner.account, name)).toEqual(oldClaim)
    // This fixture created the row locally and never provisioned a native mailbox.
    ledger.run('DELETE FROM billing_mailbox WHERE id = ?', [assignment.assignment.id])

    const results = await Promise.all([accept(), accept()])
    for (const response of results) {
      const { domain } = await response.assertStatus(200).json()
      expect(domain).toMatchObject({ name, proof: current.proof, expiresAt: null })
      expect(domain.verifiedAt).toBeGreaterThanOrEqual(now)
    }
    expect(store.domainClaim(owner.account, name)).toBeNull()
    expect(store.domainClaim(stranger.account, name)).toBeNull()
    expect(store.domainClaim(recipient.account, name)?.verified_at).toBeGreaterThanOrEqual(now)
    expect(await received()).toEqual([])
    expect(store.reserveMailbox(owner.account, `desk@${name}`, owner.email, { quotaBytes: 1024, dailyRecipients: 10 }, now, oldClaim)).toEqual({ result: 'domain_changed' })
    resetRateLimiters()
    await (await owner.client.post(`${domains}/release`, { name, proof: old.proof.value })).assertStatus(404)
    dns.txt.set(proof, [[competing.proof.value], [current.proof.value]])
    await (await stranger.client.post(domains, { name })).assertStatus(409)
    await (await recipient.client.post(`${domains}/release`, { name, proof: current.proof.value })).assertStatus(200)
    await (await accept()).assertStatus(404)
  }
  finally {
    resetRateLimiters()
    ledger.close()
    dns.close()
    fixture.close()
  }
}, 15_000)
