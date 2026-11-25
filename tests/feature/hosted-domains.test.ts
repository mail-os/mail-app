import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { app } from '@stacksjs/config'
import { featureTest } from '@stacksjs/testing'
import { domainName } from '../../app/Billing/domain-dns'
import { productActivationReport } from '../../scripts/report-product-activation'
import { billingStore } from '../../app/Billing/store'
import { domainDnsFixture } from '../helpers/domain-dns'
import { billingFixture, prepareBillingAccounts } from '../helpers/hosted-billing'

const path = '/api/billing/domains'
const name = 'studio.example.test'
const mx = 'inbound.mail.example.test'
const ownership = `_mail-verify.${name}`
const selector = `service._domainkey.${name}`
const dmarc = `_dmarc.${name}`

test('paid domain setup checks live DNS and grants a single account ownership', async () => {
  const origin = new URL(app.url.startsWith('http') ? app.url : `https://${app.url}`).origin
  const now = Math.floor(Date.now() / 1000)
  const fixture = billingFixture(origin, () => new Response('Unexpected Stripe request', { status: 500 }), {
    MAIL_HOSTED_DOMAIN_SETUP_ENABLED: 'true',
    MAIL_HOSTED_DOMAIN_MX: mx,
    MAIL_HOSTED_DOMAIN_SPF_INCLUDE: '_spf.mail.example.test',
    MAIL_HOSTED_DOMAIN_DKIM_SELECTOR: 'service',
    MAIL_HOSTED_DOMAIN_RESERVED: 'stacks.test',
  })
  const dns = await domainDnsFixture()
  try {
    await prepareBillingAccounts()
    const firstUser = await User.create({ name: 'First Domain Owner', email: 'domain-owner@example.test', password: 'fixture-account-password' })
    const secondUser = await User.create({ name: 'Second Domain Owner', email: 'other-domain-owner@example.test', password: 'fixture-account-password' })
    await (await featureTest(origin).post(path, { name })).assertStatus(401)
    await (await featureTest(origin).actingAs(firstUser).post(path, { name })).assertStatus(403)
    for (const user of [firstUser, secondUser])
      await db.unsafe('UPDATE users SET email_verified_at = ? WHERE id = ?', [new Date().toISOString(), user.id]).execute()
    const users = [(await User.find(firstUser.id))!, (await User.find(secondUser.id))!]
    const first = featureTest(origin).actingAs(users[0]!).withHeaders({ Origin: origin })
    const second = featureTest(origin).actingAs(users[1]!).withHeaders({ Origin: origin })
    await (await first.post(path, { name })).assertStatus(409)
    await (await featureTest(origin).actingAs(users[0]!).withHeaders({ Origin: 'https://elsewhere.example.test' }).post(path, { name })).assertStatus(403)
    const store = billingStore(fixture.path)
    const report = () => productActivationReport(new Date(now * 1000).toISOString().slice(0, 10),
      new Date((now + 86400) * 1000).toISOString().slice(0, 10)).totals.domain_dns_ready
    users.forEach((user, index) => {
      const customer = `cus_domain_${index}`
      store.reserveCustomer(user.uuid!, user.email, now)
      store.bindCustomer(user.uuid!, customer)
      const event = { id: `evt_domain_${index}`, kind: 'invoice.paid', customer }
      const bound = store.beginEvent(event, now)!
      expect(store.finishEvent(event.id, bound.account, bound.revision, {
        subscription: `sub_domain_${index}`, invoice: `in_domain_${index}`, seats: 1, paid_through: now + 7200,
      }, now)).toBe(true)
    })

    await (await first.post(path, { name: 'https://studio.example.test' })).assertStatus(400)
    expect(domainName('127.0.0.1')).toBeUndefined()
    expect(domainName('Bücher.Example.TEST.')).toBe('xn--bcher-kva.example.test')
    await (await first.post(path, { name: 'mail.example.test' })).assertStatus(409)
    await (await first.post(path, { name: 'sub.stacks.test' })).assertStatus(409)
    const { domain: ownerClaim } = await (await first.post(path, { name: 'STUDIO.Example.Test.' })).assertStatus(200).json()
    await (await first.post(path, { name })).assertStatus(200).assertJson({ domain: ownerClaim })
    await (await second.get(path)).assertStatus(200).assertJson({ domains: [], canStart: true })
    await (await second.post(`${path}/check`, { name })).assertStatus(404)
    const { domain: otherClaim } = await (await second.post(path, { name })).assertStatus(200).json()
    expect(ownerClaim.proof.name).toBe(ownership)
    expect(ownerClaim.proof.value).not.toBe(otherClaim.proof.value)

    expect(await (await first.post(`${path}/check`, { name })).assertStatus(200).json()).toMatchObject({
      domain: { verifiedAt: null },
      dns: { ownership: 'missing', mx: 'missing', spf: 'missing', dkim: 'missing', dmarc: 'missing' },
    })

    const token = ownerClaim.proof.value as string
    dns.txt.set(ownership, [[token.slice(0, 32)], [token.slice(32)]])
    dns.mx.set(name, [mx, 'old-mail.example.test'])
    dns.txt.set(name, [['v=spf1 -all include:_spf.mail.example.test']])
    dns.txt.set(selector, [['v=DKIM1; p=']])
    dns.unavailable.add(dmarc)
    expect(await (await first.post(`${path}/check`, { name })).assertStatus(200).json()).toMatchObject({
      domain: { verifiedAt: null },
      dns: { ownership: 'different', mx: 'different', spf: 'different', dkim: 'different', dmarc: 'unavailable' },
    })
    expect(report()).toBe(0)

    dns.txt.set(ownership, [[token.slice(0, 32), token.slice(32)], [otherClaim.proof.value]])
    dns.mx.set(name, [mx.toUpperCase()])
    dns.txt.set(name, [['v=spf1 include:_spf.mail.example.test ', '-all']])
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    dns.aliases.set(selector, 'studio-key.mail.example.test')
    dns.txt.set('studio-key.mail.example.test', [[`v=DKIM1; p=${key.slice(0, 160)}`, key.slice(160)]])
    dns.unavailable.delete(dmarc)
    dns.txt.set(dmarc, [['v=DMARC1; p=none']])
    const clients = [first, second]
    const races = await Promise.all(clients.map(client => client.post(`${path}/check`, { name })))
    const ownerIndex = races.findIndex(response => response.status === 200)
    expect(ownerIndex).not.toBe(-1)
    const winner = clients[ownerIndex]!
    const loser = clients[1 - ownerIndex]!
    const winningClaim = ownerIndex === 0 ? ownerClaim : otherClaim
    const verified = await races[ownerIndex]!.assertStatus(200).json()
    expect(verified.dns).toMatchObject({ ownership: 'found', mx: 'found', spf: 'found', dkim: 'found', dmarc: 'found' })
    races[1 - ownerIndex]!.assertStatus(409)
    expect(report()).toBe(1)
    expect(store.domainClaims(users[ownerIndex]!.uuid!)[0]?.verified_at).toBeGreaterThan(0)
    expect(store.domainClaims(users[1 - ownerIndex]!.uuid!)[0]?.verified_at).toBeNull()

    // Rolling back mail delivery changes the MX result while the ownership TXT stays valid.
    dns.mx.set(name, ['old-mail.example.test'])
    expect(await (await winner.post(`${path}/check`, { name })).assertStatus(200).json()).toMatchObject({
      domain: { verifiedAt: verified.domain.verifiedAt },
      dns: { ownership: 'found', mx: 'different', spf: 'found', dkim: 'found', dmarc: 'found' },
    })
    dns.mx.set(name, [mx])
    expect(await (await winner.post(`${path}/check`, { name })).assertStatus(200).json()).toMatchObject({
      domain: { verifiedAt: verified.domain.verifiedAt },
      dns: { ownership: 'found', mx: 'found' },
    })

    await (await loser.post(`${path}/release`, { name, proof: winningClaim.proof.value })).assertStatus(404)
    await (await winner.post(`${path}/release`, { name, proof: winningClaim.proof.value })).assertStatus(200)
    expect(report()).toBe(1)
    await (await loser.post(`${path}/check`, { name })).assertStatus(404)
    const { domain: fresh } = await (await winner.post(path, { name })).assertStatus(200).json()
    expect(fresh.proof.value).not.toBe(winningClaim.proof.value)
    expect(await (await winner.post(`${path}/check`, { name })).assertStatus(200).json()).toMatchObject({ domain: { verifiedAt: null }, dns: { ownership: 'different' } })
    await (await winner.post(`${path}/release`, { name, proof: winningClaim.proof.value })).assertStatus(404)

    const ledger = new Database(fixture.path)
    try {
      ledger.run('UPDATE billing_domain_claim SET expires_at = ? WHERE account = ? AND name = ?', [now - 1, users[ownerIndex]!.uuid!, name])
      await (await winner.post(`${path}/check`, { name })).assertStatus(409)
      const { domain: renewed } = await (await winner.post(path, { name })).assertStatus(200).json()
      expect(renewed.proof.value).not.toBe(fresh.proof.value)
      ledger.run('UPDATE billing_entitlement SET paid_through = ? WHERE account = ?', [now - 1, users[ownerIndex]!.uuid!])
      await (await winner.post(`${path}/check`, { name })).assertStatus(409)
      expect(store.domainClaims(users[ownerIndex]!.uuid!)[0]?.verified_at).toBeNull()
    }
    finally {
      ledger.close()
    }
  }
  finally {
    dns.close()
    fixture.close()
  }
}, 15_000)
