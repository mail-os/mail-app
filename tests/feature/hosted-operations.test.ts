import { expect, test } from 'bun:test'
import { app } from '@stacksjs/config'
import { featureTest } from '@stacksjs/testing'
import { billingStore } from '../../app/Billing/store'
import { SignupStore } from '../../app/Signup/store'
import { billingFixture } from '../helpers/hosted-billing'

test('the hosted watchdog reads only authenticated operational checks and sees recovery', async () => {
  const origin = new URL(app.url.startsWith('http') ? app.url : `https://${app.url}`).origin
  const domain = 'hosted.example.test'
  const token = 'a'.repeat(64)
  let available = true
  const privateListener = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (!available || new URL(request.url).pathname !== '/provisioning/v1/status'
        || request.headers.get('Authorization') !== `Bearer ${'b'.repeat(64)}`) return new Response(null, { status: 503 })
      return Response.json({ version: 1, domain })
    },
  })
  const adapter = 'export const createMailProvisioningClient = ({baseUrl,token}) => ({async status() {'
    + 'const response = await fetch(baseUrl + "/provisioning/v1/status",{headers:{Authorization:"Bearer "+token}});'
    + 'if (!response.ok) throw new Error("Listener offline"); return response.json(); }});'
  const fixture = billingFixture(origin, () => new Response(null, { status: 500 }), {
    MAIL_OPERATIONS_TOKEN: token,
    MAIL_FREE_SIGNUP_ENABLED: 'true', MAIL_FREE_SIGNUP_ORIGIN: origin, MAIL_FREE_SIGNUP_DOMAIN: domain,
    MAIL_FREE_SIGNUP_DB: ':memory:', MAIL_FREE_SIGNUP_QUOTA_BYTES: '1000000', MAIL_FREE_SIGNUP_SEND_RECIPIENTS_PER_DAY: '1',
    MAIL_HOSTED_PAID_MAILBOXES_ENABLED: 'true', MAIL_HOSTED_PAID_MAILBOX_DOMAIN: domain,
    MAIL_HOSTED_PAID_MAILBOX_QUOTA_BYTES: '1000000', MAIL_HOSTED_PAID_MAILBOX_SEND_RECIPIENTS_PER_DAY: '10',
    MAIL_WEBMAIL_ORIGIN: 'https://inbox.example.test', MAIL_PROVISIONING_URL: `http://127.0.0.1:${privateListener.port}`,
    MAIL_PROVISIONING_TOKEN: 'b'.repeat(64), MAIL_PROVISIONING_SDK_CANDIDATE: '',
  })
  try {
    process.env.MAIL_FREE_SIGNUP_DB = fixture.path
    process.env.MAIL_PROVISIONING_SDK_CANDIDATE = `${fixture.path}.mjs`
    await Bun.write(process.env.MAIL_PROVISIONING_SDK_CANDIDATE, adapter)
    const path = '/api/operations/health'
    const client = featureTest(origin)
    const auth = { Authorization: `Bearer ${token}` }
    await (await client.get(path)).assertStatus(401)
    await (await featureTest(origin).withHeaders({ ...auth, Origin: origin }).get(path)).assertStatus(401)
    await (await featureTest(origin).withHeaders({ ...auth, Cookie: 'session=unrelated' }).get(path)).assertStatus(401)
    await (await featureTest(origin).withHeaders({ Authorization: `Bearer ${'c'.repeat(64)}` }).get(path)).assertStatus(401)
    const watcher = featureTest(origin).withHeaders(auth)
    const now = Math.floor(Date.now() / 1000)
    const old = now - 960
    using signup = new SignupStore(fixture.path)
    const code = signup.reserve(`reader@${domain}`, 'private-recovery@example.test', old)!
    const free = signup.claim(code, old)!
    signup.reserve(`unconfirmed@${domain}`, 'unused-recovery@example.test', old)
    const billing = billingStore(fixture.path)
    const account = 'billing-owner'
    const customer = 'cus_operational'
    billing.reserveCustomer(account, 'invoice-owner@example.test', old)
    billing.bindCustomer(account, customer)
    const initial = billing.beginEvent({ id: 'evt_setup', kind: 'invoice.paid', customer }, old)!
    expect(billing.finishEvent('evt_setup', account, initial.revision, {
      subscription: 'sub_operational', invoice: 'in_setup', seats: 2, paid_through: now + 3600,
    }, old)).toBe(true)
    const mailbox = `delayed@${domain}`
    const limits = { quotaBytes: 1000000, dailyRecipients: 10 }
    expect(billing.reserveMailbox(account, mailbox, 'invoice-owner@example.test', limits, old).result).toBe('reserved')
    const delayed = billing.beginEvent({ id: 'evt_delayed', kind: 'invoice.paid', customer }, old)!
    billing.recordReconciliationRun(old, 2)
    billing.recordReconciliationRun(now, 1)

    const response = (await watcher.get(path)).assertStatus(200)
    const report = await response.json()
    expect(report).toMatchObject({
      schema: 1,
      checks: {
        provisioning_listener: { status: 'healthy' },
        free_provisioning_backlog: { status: 'degraded', count: 1 },
        paid_provisioning_backlog: { status: 'degraded', count: 1 },
        billing_webhook_backlog: { status: 'degraded', count: 1 },
        billing_reconciliation: { status: 'healthy' },
        billing_mailbox_access: { status: 'degraded', count: 1 },
      },
    })
    expect(JSON.stringify(report)).not.toMatch(/example\.test|cus_operational|evt_delayed|billing-owner/)

    available = false
    expect((await (await watcher.get(path)).assertStatus(200).json()).checks.provisioning_listener).toEqual({ status: 'unavailable' })
    available = true
    expect(signup.activate(free.id)).toBe(true)
    const retry = billing.reserveMailbox(account, mailbox, 'invoice-owner@example.test', limits, now)
    if (retry.result !== 'reserved') throw new Error('Could not retry the disposable mailbox.')
    billing.confirmMailbox(retry.assignment.id, retry.lease, now)
    expect(billing.finishEvent('evt_delayed', account, delayed.revision, null, now)).toBe(true)
    billing.recordReconciliationRun(now, 0)
    const recovered = await (await watcher.get(path)).assertStatus(200).json()
    expect(Object.values(recovered.checks)).toHaveLength(6)
    expect(Object.values(recovered.checks)).toEqual(expect.arrayContaining([
      { status: 'healthy' }, { status: 'healthy', count: 0 },
    ]))
    expect(Object.values(recovered.checks).every(check => (check as { status: string }).status === 'healthy')).toBe(true)
    process.env.MAIL_OPERATIONS_TOKEN = ''
    await (await watcher.get(path)).assertStatus(404)
  }
  finally {
    fixture.close()
    privateListener.stop(true)
  }
})
