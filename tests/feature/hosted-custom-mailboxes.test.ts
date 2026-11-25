import { expect, test } from 'bun:test'
import { app } from '@stacksjs/config'
import { resetRateLimiters } from '@stacksjs/router'
import { featureTest } from '@stacksjs/testing'
import { billingStore } from '../../app/Billing/store'
import { domainDnsFixture } from '../helpers/domain-dns'
import { billingFixture, prepareBillingAccounts } from '../helpers/hosted-billing'

const native = process.env.MAIL_TEST_PAID_PROVISIONING_URL
const custom = 'one.example.test'
const released = 'two.example.test'
const localOnly = 'local.example.test'
const primary = 'hosted.example.test'
const domains = '/api/billing/domains'
const mailboxes = '/api/billing/mailboxes'
const teams = `${domains}/team`
const sentInvites = `${teams}/invitations`
const receivedInvites = '/api/billing/team-invitations'
const invitedMailbox = `invited-peer@${custom}`

test.skipIf(!native || process.env.MAIL_TEST_CUSTOM_MAILBOX_DOMAINS !== 'true')('custom mailbox setup protects seats and domain ownership through native writes', async () => {
  const sdk = process.env.MAIL_TEST_PAID_PROVISIONING_SDK
  const token = process.env.MAIL_TEST_PAID_PROVISIONING_TOKEN
  const inbox = process.env.MAIL_TEST_PAID_WEBMAIL_ORIGIN
  const certificate = process.env.MAIL_TEST_PAID_WEBMAIL_CA
  if (!native || !/^http:\/\/127\.0\.0\.1:\d+$/.test(native) || !inbox || !/^https:\/\/127\.0\.0\.1:\d+$/.test(inbox) || !token || !certificate)
    throw new Error('Provide a disposable Mail listener, token and TLS certificate.')
  const ca = await Bun.file(certificate).text()
  const origin = new URL(app.url.startsWith('http') ? app.url : `https://${app.url}`).origin
  const readyToReserve = Promise.withResolvers<void>()
  const releaseDomainReply = Promise.withResolvers<void>()
  const nativeCreated = Promise.withResolvers<void>()
  const releaseMailboxReply = Promise.withResolvers<void>()
  const nativeInvited = Promise.withResolvers<void>()
  const releaseInviteReply = Promise.withResolvers<void>()
  const writes: string[] = []
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const response = await fetch(`${native}${url.pathname}${url.search}`, {
        method: request.method, headers: request.headers, body: request.body,
      })
      if (url.pathname === '/provisioning/v1/domain' && url.searchParams.get('name') === released && response.ok) {
        readyToReserve.resolve()
        await releaseDomainReply.promise
      }
      if (url.pathname === '/provisioning/v1/mailbox' && request.method === 'POST' && response.ok) {
        const { mailbox } = await response.clone().json()
        writes.push(mailbox)
        if (mailbox === invitedMailbox) {
          nativeInvited.resolve()
          await releaseInviteReply.promise
          return new Response(null, { status: 503 })
        }
        if (mailbox.endsWith(`@${custom}`)) {
          nativeCreated.resolve()
          await releaseMailboxReply.promise
        }
      }
      return response
    },
  })
  const fixture = billingFixture(origin, () => new Response('Unexpected Stripe request', { status: 500 }), {
    MAIL_HOSTED_DOMAIN_SETUP_ENABLED: 'true',
    MAIL_HOSTED_DOMAIN_MX: 'inbound.mail.example.test',
    MAIL_HOSTED_DOMAIN_SPF_INCLUDE: '_spf.mail.example.test',
    MAIL_HOSTED_DOMAIN_DKIM_SELECTOR: 'service',
    MAIL_HOSTED_PAID_MAILBOXES_ENABLED: 'true',
    MAIL_HOSTED_PAID_MAILBOX_DOMAIN: primary,
    MAIL_HOSTED_PAID_MAILBOX_QUOTA_BYTES: '1048576',
    MAIL_HOSTED_PAID_MAILBOX_SEND_RECIPIENTS_PER_DAY: '7',
    MAIL_PROVISIONING_URL: `http://127.0.0.1:${proxy.port}`,
    MAIL_PROVISIONING_TOKEN: token,
    MAIL_PROVISIONING_SDK_CANDIDATE: sdk ?? '',
    MAIL_WEBMAIL_ORIGIN: inbox,
  })
  const dns = await domainDnsFixture()
  resetRateLimiters()
  try {
    await prepareBillingAccounts()
    const store = billingStore(fixture.path)
    const now = Math.floor(Date.now() / 1000)

    async function verifiedAccount(identity: string, recoveryDomain = 'example.test') {
      const user = await User.create({ name: identity, email: `${identity}@${recoveryDomain}`, password: 'fixture-account-password' })
      await db.unsafe('UPDATE users SET email_verified_at = ? WHERE id = ?', [new Date().toISOString(), user.id]).execute()
      const verified = (await User.find(user.id))!
      return { verified, client: featureTest(origin).actingAs(verified).withHeaders({ Origin: origin }) }
    }

    async function paidAccount(identity: string, recoveryDomain = 'example.test') {
      const { verified, client } = await verifiedAccount(identity, recoveryDomain)
      const account = verified.uuid!
      const customer = `cus_${identity}`
      const event = { id: `evt_${identity}`, customer, kind: 'invoice.paid' }
      store.reserveCustomer(account, verified.email, now)
      store.bindCustomer(account, customer)
      const payment = store.beginEvent(event, now)!
      expect(store.finishEvent(event.id, account, payment.revision, {
        subscription: `sub_${identity}`, invoice: `in_${identity}`, seats: 2, paid_through: now + 7200,
      }, now)).toBe(true)
      return { account, client }
    }

    const { account, client: owner } = await paidAccount('custom-mailbox-owner')
    const { account: outsider, client: other } = await paidAccount('custom-mailbox-outsider', localOnly)
    const password = crypto.randomUUID()
    const form = { name: 'design', password }
    const sharedMailbox = `design@${custom}`
    const primaryMailbox = `design@${primary}`
    const primaryPassword = crypto.randomUUID()
    const provisioning = (availableSeats: number) => ({ domain: primary, availableSeats, signIn: `${inbox}/login` })

    async function mailboxSession(mailbox: string, password: string) {
      const response = await fetch(`${inbox}/webmail/auth/login`, {
        method: 'POST', headers: { Origin: inbox!, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: mailbox, password }), tls: { ca },
      })
      expect(response.status).toBe(200)
      expect((await response.json()).user.username).toBe(mailbox)
      return {
        'Cookie': response.headers.get('Set-Cookie')!.split(';')[0]!,
        'Origin': inbox!,
        'X-Webmail-Account': encodeURIComponent(mailbox),
      }
    }

    async function webmail(headers: Awaited<ReturnType<typeof mailboxSession>>, path: string, status = 200, method = 'GET', body?: object) {
      const response = await fetch(`${inbox}/webmail/api/${path}`, {
        method, headers: { ...headers, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body), tls: { ca },
      })
      const payload = await response.json()
      expect(response.status, JSON.stringify({ path, payload })).toBe(status)
      return payload
    }

    async function start(name: string): Promise<{ name: string, value: string }> {
      const result = await (await owner.post(domains, { name })).assertStatus(200).json()
      return result.domain.proof
    }

    async function verify(name: string, proof: { name: string, value: string }, client = owner) {
      dns.txt.set(proof.name, [[proof.value.slice(0, 45), proof.value.slice(45)]])
      const result = await (await client.post(`${domains}/check`, { name })).assertStatus(200).json()
      expect(result.dns.ownership).toBe('found')
    }

    const proof = await start(custom)
    await (await owner.post(mailboxes, { ...form, domain: custom })).assertStatus(409)
    await (await owner.get('/api/billing')).assertJson({ verifiedMailboxDomains: [], mailboxProvisioning: provisioning(2) })
    await verify(custom, proof)
    await (await owner.get(`${teams}?domain=${custom}`)).assertStatus(200).assertJson({ team: null, owners: [] })
    await (await owner.get('/api/billing')).assertJson({ verifiedMailboxDomains: [custom] })
    await (await other.get('/api/billing')).assertJson({ verifiedMailboxDomains: [] })
    await (await other.post(mailboxes, { ...form, domain: custom })).assertStatus(409)

    dns.txt.delete(proof.name)
    await (await owner.post(mailboxes, { ...form, domain: custom })).assertStatus(409)
    dns.unavailable.add(proof.name)
    await (await owner.post(mailboxes, { ...form, domain: custom })).assertStatus(503)
    dns.unavailable.delete(proof.name)
    dns.txt.set(proof.name, [[proof.value]])
    await verify(localOnly, await start(localOnly))
    await (await owner.post(mailboxes, { ...form, domain: localOnly })).assertStatus(409)
    expect(store.mailboxes(account)).toEqual([])
    expect(writes).toEqual([])

    const releaseProof = await start(released)
    await verify(released, releaseProof)
    const racing = owner.post(mailboxes, { ...form, domain: released })
    try {
      await Promise.race([readyToReserve.promise, racing.then(result => { throw new Error(`Provisioning ended early (${result.status}).`) })])
      await (await owner.post(`${domains}/release`, { name: released, proof: releaseProof.value })).assertStatus(200)
    }
    finally {
      releaseDomainReply.resolve()
    }
    await (await racing).assertStatus(409)
    expect(store.mailboxes(account)).toEqual([])
    expect(writes).toEqual([])

    const pending = owner.post(mailboxes, { ...form, domain: 'ONE.Example.Test.' })
    const transfer = { action: 'offer', name: custom, recipient: `custom-mailbox-outsider@${localOnly}` }
    try {
      await Promise.race([nativeCreated.promise, pending.then(result => { throw new Error(`Provisioning ended before the native reply (${result.status}).`) })])
      expect(store.mailboxes(account)).toEqual([{ mailbox: `design@${custom}`, provisioned_at: null }])
      await (await owner.post(teams, { domain: custom, mailbox: `design@${custom}`, name: 'Pending mailbox' })).assertStatus(409)
      await (await owner.post(`${domains}/release`, { name: custom, proof: proof.value })).assertStatus(409)
      await (await owner.post(`${domains}/transfer`, transfer)).assertStatus(409)
        .assertJson({ message: 'This domain has paid mailboxes or pending setup. Contact Mail support to transfer it.' })
    }
    finally {
      releaseMailboxReply.resolve()
    }
    await (await pending).assertStatus(201).assertJson({ mailbox: `design@${custom}`, reused: false })
    await (await owner.post(`${domains}/release`, { name: custom, proof: proof.value })).assertStatus(409)
    await (await owner.post(`${domains}/transfer`, transfer)).assertStatus(409)
    await (await other.get(`${domains}/transfer`)).assertJson({ incoming: [], outgoing: [] })
    await (await owner.post(mailboxes, { name: form.name, password: primaryPassword })).assertStatus(201).assertJson({ mailbox: `design@${primary}` })
    await (await owner.post(mailboxes, { name: 'third-seat', password })).assertStatus(409)
    await (await owner.post(mailboxes, { ...form, domain: custom })).assertStatus(200).assertJson({ reused: true })
    expect(writes).toEqual([`design@${custom}`, `design@${primary}`])
    await (await owner.get('/api/billing')).assertJson({ mailboxProvisioning: provisioning(0) })

    const teamForm = { domain: custom, mailbox: `design@${custom}`, name: 'Design Studio' }
    await (await other.get(`${teams}?domain=${custom}`)).assertStatus(404)
    await (await other.post(teams, teamForm)).assertStatus(404)
    await (await owner.post(teams, { ...teamForm, mailbox: `design@${primary}` })).assertStatus(409)
    dns.txt.delete(proof.name)
    await (await owner.post(teams, teamForm)).assertStatus(409)
    dns.txt.set(proof.name, [[proof.value]])
    const creation = await Promise.all([owner.post(teams, teamForm), owner.post(teams, { ...teamForm, name: 'Alternate Studio' })])
    expect(creation.map(response => response.status).sort()).toEqual([200, 201])
    const [firstTeam, secondTeam] = await Promise.all(creation.map(async response => (await response.json()).team))
    expect(firstTeam).toEqual(secondTeam)
    expect(firstTeam.domain).toBe(custom)
    await (await owner.get(`${teams}?domain=${custom}`)).assertJson({ team: firstTeam, owners: [form.name + '@' + custom] })

    const sharedSession = await mailboxSession(sharedMailbox, password)
    const primarySession = await mailboxSession(primaryMailbox, primaryPassword)
    expect(await webmail(sharedSession, 'teams')).toEqual([{ id: firstTeam.id, name: firstTeam.name, role: 'owner' }])
    expect(await webmail(primarySession, 'teams')).toEqual([])

    const { verified: invitedUser, client: invitee } = await verifiedAccount('new-invitee')
    const invite = { domain: custom, owner: `design@${custom}`, name: 'invited-peer', recipient: invitedUser.email }
    await (await other.post(sentInvites, invite)).assertStatus(404)
    const issued = await (await owner.post(sentInvites, invite)).assertStatus(200).json()
    const id = issued.invitations[0].id
    await (await other.post(receivedInvites, { id, password })).assertStatus(404)
    await (await other.get(receivedInvites)).assertJson({ invitations: [] })
    await (await invitee.get(receivedInvites)).assertJson({ invitations: [{ id, mailbox: invitedMailbox, teamName: firstTeam.name, accepted: false }] })
    await (await invitee.post(receivedInvites, { id, password })).assertStatus(409)
      .assertJson({ message: 'There is no verified paid seat available for this mailbox.' })

    const customer = 'cus_custom-mailbox-owner'
    const upgrade = { id: 'evt_invite_extra_seat', customer, kind: 'invoice.paid' }
    const payment = store.beginEvent(upgrade, now)!
    expect(store.finishEvent(upgrade.id, account, payment.revision, {
      subscription: 'sub_custom-mailbox-owner', invoice: 'in_invite_extra_seat', seats: 3, paid_through: now + 7200,
    }, now)).toBe(true)
    resetRateLimiters()
    await (await owner.post(mailboxes, { name: invite.name, password, domain: custom })).assertStatus(409)
    await (await owner.get('/api/billing')).assertJson({ mailboxProvisioning: provisioning(1) })

    const invitePassword = crypto.randomUUID()
    const setup = invitee.post(receivedInvites, { id, password: invitePassword })
    try {
      await Promise.race([nativeInvited.promise, setup.then(result => { throw new Error(`Invited mailbox setup ended early (${result.status}).`) })])
      await (await owner.post(sentInvites, { domain: custom, revoke: id })).assertStatus(409)
      await (await owner.get('/api/billing')).assertJson({ mailboxProvisioning: provisioning(0) })
      await (await invitee.post(receivedInvites, { id, password })).assertStatus(409)
    }
    finally {
      releaseInviteReply.resolve()
    }
    await (await setup).assertStatus(503)
    await (await invitee.post(receivedInvites, { id, password: 'different-retry-password' })).assertStatus(200)
      .assertJson({ mailbox: invitedMailbox, reused: true })
    expect(writes.filter(mailbox => mailbox === invitedMailbox)).toHaveLength(1)
    await (await invitee.get(receivedInvites)).assertJson({ invitations: [{ id, mailbox: invitedMailbox, teamName: firstTeam.name, accepted: true }] })
    expect(store.entitlement(invitedUser.uuid!)).toBeNull()
    const invitedSession = await mailboxSession(invitedMailbox, invitePassword)
    expect(await webmail(invitedSession, 'teams')).toEqual([{ id: firstTeam.id, name: firstTeam.name, role: 'member' }])

    // Both mailbox creation paths use seats. Delegating an existing inbox or
    // sender keeps the same three mailboxes and acts through the teammate's session.
    const grants = `teams/${firstTeam.id}/grants`
    const share = { source: sharedMailbox, grantee: invitedMailbox, scope: 'mailbox', allowed: true }
    expect(await webmail(invitedSession, 'shared-inboxes')).toEqual([])
    expect(await webmail(invitedSession, 'sender-identities')).toEqual([])
    await webmail(primarySession, grants, 404, 'PUT', share)
    await webmail(sharedSession, grants, 200, 'PUT', share)
    const sharedInboxes = await webmail(invitedSession, 'shared-inboxes')
    const [{ id: sharedId }] = sharedInboxes
    expect(sharedInboxes).toEqual([
      { id: sharedId, address: sharedMailbox, team: firstTeam.id, name: firstTeam.name },
    ])
    const sharedInbox = `shared-inboxes/${firstTeam.id}/${sharedId}`
    await webmail(primarySession, sharedInbox, 404)
    expect(await webmail(invitedSession, 'sender-identities')).toEqual([])

    async function sendMessage(session: typeof invitedSession, to: string, subject: string, senderId?: string) {
      const sendId = crypto.randomUUID()
      await webmail(session, 'compose', 200, 'POST', {
        to: [to], subject, text: 'Mail from the paid-domain fixture.', sendId, delaySeconds: 0, senderId,
      })
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const item = await webmail(session, `outbox/${sendId}`)
        if (item.state === 'sent') {
          expect(item.result?.delivered).toBe(1)
          return
        }
        expect(['pending', 'sending'], JSON.stringify(item)).toContain(item.state)
        await Bun.sleep(75)
      }
      throw new Error(`Delivery did not finish for ${subject}.`)
    }

    const incomingSubject = 'Mail for the shared paid address'
    await sendMessage(primarySession, sharedMailbox, incomingSubject)
    const sharedPage = await webmail(invitedSession, sharedInbox)
    expect(sharedPage.items).toHaveLength(1)
    expect(sharedPage.items[0].message.subject).toBe(incomingSubject)
    expect((await webmail(invitedSession, 'messages?folder=INBOX')).items).toEqual([])

    const senderGrant = { ...share, scope: 'sender' }
    await webmail(sharedSession, grants, 200, 'PUT', senderGrant)
    expect(await webmail(invitedSession, 'sender-identities')).toEqual([{ id: sharedId, address: sharedMailbox }])
    const delegatedSubject = 'Reply from the shared paid address'
    await sendMessage(invitedSession, primaryMailbox, delegatedSubject, sharedId)
    const personalInbox = await webmail(primarySession, 'messages?folder=INBOX')
    expect(personalInbox.items).toHaveLength(1)
    expect(personalInbox.items[0]).toMatchObject({ subject: delegatedSubject, from: sharedMailbox })

    await webmail(sharedSession, grants, 200, 'PUT', { ...share, allowed: false })
    await webmail(sharedSession, grants, 200, 'PUT', { ...senderGrant, allowed: false })
    await webmail(invitedSession, sharedInbox, 404)
    expect(await webmail(invitedSession, 'sender-identities')).toEqual([])
    const rejected = await webmail(invitedSession, 'compose', 403, 'POST', {
      to: [primaryMailbox], text: 'Former sender grant', senderId: sharedId,
    })
    expect(rejected.error).toBe('sender_identity_unavailable')
    const personalSubject = 'Mail still arrives in the personal inbox'
    await sendMessage(primarySession, invitedMailbox, personalSubject)
    expect((await webmail(invitedSession, 'messages?folder=INBOX')).items[0].subject).toBe(personalSubject)
    const bill = await (await owner.get('/api/billing')).assertStatus(200).json()
    expect(bill).toMatchObject({ paidSeats: 3, mailboxProvisioning: provisioning(0) })
    expect(bill.mailboxes).toHaveLength(3)
    expect(bill.mailboxes).toEqual(expect.arrayContaining(
      [sharedMailbox, primaryMailbox, invitedMailbox].map(mailbox => ({ mailbox, status: 'ready' })),
    ))
    expect(writes).toEqual([sharedMailbox, primaryMailbox, invitedMailbox])
    const cancelled = await (await owner.post(sentInvites, { ...invite, name: 'cancelled-peer' })).assertStatus(200).json()
    const cancelledId = cancelled.invitations.find((item: { mailbox: string }) => item.mailbox === `cancelled-peer@${custom}`).id
    await (await owner.post(sentInvites, { domain: custom, revoke: cancelledId })).assertStatus(200)
    await (await invitee.post(receivedInvites, { id: cancelledId, password: invitePassword })).assertStatus(404)

    // Start an independent setup attempt after the ownership race. The route
    // test transport gives both accounts the same loopback rate-limit identity.
    resetRateLimiters()
    const fresh = await (await other.post(domains, { name: released })).assertStatus(200).json()
    expect(fresh.domain.proof.value).not.toBe(releaseProof.value)
    await verify(released, fresh.domain.proof, other)
    await (await other.post(mailboxes, { ...form, domain: released })).assertStatus(409)
      .assertJson({ message: 'Mail rejected the mailbox details. Confirm that your verified recovery address uses an external mail provider.' })
    expect(store.mailboxes(outsider)).toEqual([])
    await (await other.post(`${domains}/release`, { name: released, proof: fresh.domain.proof.value })).assertStatus(200)

    const { client: recipient } = await paidAccount('custom-mailbox-transferee')
    const offeredDomain = await (await other.post(domains, { name: released })).assertStatus(200).json()
    await verify(released, offeredDomain.domain.proof, other)
    const transferPath = `${domains}/transfer`
    await (await other.post(transferPath, { action: 'offer', name: released, recipient: 'custom-mailbox-transferee@example.test' })).assertStatus(200)
    const { incoming: [offer] } = await (await recipient.get(transferPath)).assertStatus(200).json()
    dns.txt.set(offer.proof.name, [[offeredDomain.domain.proof.value], [offer.proof.value]])
    await (await recipient.post(transferPath, { action: 'accept', id: offer.id })).assertStatus(200)
    await (await other.post(mailboxes, { ...form, domain: released })).assertStatus(409)
    await (await recipient.post(mailboxes, { ...form, domain: released })).assertStatus(201)
      .assertJson({ mailbox: `design@${released}` })
    const transferredSession = await mailboxSession(`design@${released}`, password)
    expect(await webmail(transferredSession, 'shared-inboxes')).toEqual([])
    expect(await webmail(transferredSession, 'sender-identities')).toEqual([])
    await webmail(transferredSession, sharedInbox, 404)
    await webmail(transferredSession, grants, 404, 'PUT', share)
  }
  finally {
    releaseDomainReply.resolve()
    releaseMailboxReply.resolve()
    releaseInviteReply.resolve()
    dns.close()
    fixture.close()
    proxy.stop(true)
    resetRateLimiters()
  }
}, 25_000)
