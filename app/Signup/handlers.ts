import { mail } from '@stacksjs/email'
import { readJsonBody, RequestBodyError } from '@stacksjs/router'
import { hostedMailboxName, hostedMailboxPassword } from '../Provisioning/address'
import { loadProvisioningClient, provisioningErrorCode } from '../Provisioning/client'
import type { FreeSignupConfig } from './config'
import { freeSignupConfig } from './config'
import type { SignupStore } from './store'
import { signupStore } from './store'

let provisioningClient: ReturnType<typeof loadProvisioningClient> | undefined

function provisioner(config: FreeSignupConfig) {
  return provisioningClient ??= loadProvisioningClient(config).catch((error) => {
    provisioningClient = undefined
    throw error
  })
}

function respond(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({ message, ...extra }, { status, headers: { 'Cache-Control': 'no-store' } })
}

function field(data: unknown, key: string): string {
  if (data && typeof data === 'object' && key in data) {
    const value = Reflect.get(data, key)
    if (typeof value === 'string')
      return value
  }
  return ''
}

type SignupAction = (data: unknown, config: FreeSignupConfig, db: SignupStore) => Promise<Response>

function signupRoute(action: SignupAction) {
  return async (request: Request): Promise<Response> => {
    const config = freeSignupConfig()
    if (!config)
      return respond(503, 'Free hosted signup is currently unavailable.')
    if (request.headers.get('Origin') !== config.origin)
      return respond(403, 'Open signup from the Mail website.')
    if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
      return respond(415, 'Send the signup form as JSON.')
    try {
      // The Stacks router has already parsed JSON. Its clone replays the
      // captured bytes for the bounded protocol reader.
      const data = await readJsonBody(request.clone(), 4096)
      return await action(data, config, signupStore(config.database))
    }
    catch (error) {
      if (error instanceof RequestBodyError)
        return respond(error.status, 'Invalid signup form.')
      return respond(503, 'Mail could not finish this request. Try again shortly.')
    }
  }
}

export const startFreeSignup = signupRoute(async (data, config, db) => {
  const name = hostedMailboxName(field(data, 'name'))
  const rawRecovery = field(data, 'recovery').trim()
  const at = rawRecovery.lastIndexOf('@')
  const recovery = rawRecovery.slice(0, at + 1) + rawRecovery.slice(at + 1).toLowerCase()
  if (!name)
    return respond(400, 'Choose an address with 2 to 32 letters, numbers, dots, dashes, or underscores. Start and end with a letter or number.')
  if (recovery.length > 254 || !/^[a-z0-9!#$%&'*+=?^_`{|}~.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(recovery)
    || recovery.startsWith('.') || recovery.includes('.@') || recovery.includes('..') || recovery.endsWith(`@${config.domain}`))
    return respond(400, 'Enter an existing recovery email address outside the Mail signup domain.')

  await provisioner(config)
  const mailbox = `${name}@${config.domain}`
  const code = db.reserve(mailbox, recovery, Math.floor(Date.now() / 1000))
  if (code) {
    const result = await mail.send({
      to: recovery,
      subject: 'Verify your Mail recovery address',
      text: `Use this verification code to create ${mailbox}:\n\n${code}\n\nOpen ${config.origin}/signup to enter the code. It expires in 30 minutes.\n`,
    })
    if (!result.success)
      return respond(503, 'Mail could not deliver a verification email. Try again in a minute.')
  }
  return respond(202, 'If this address is available, you’ll receive a verification code at your recovery email.')
})

export const finishFreeSignup = signupRoute(async (data, config, db) => {
  const code = field(data, 'code').trim()
  const password = field(data, 'password')
  if (!/^[a-z0-9_-]{43}$/i.test(code) || !hostedMailboxPassword(password))
    return respond(400, 'Enter the verification code and a password of 12 to 1024 bytes.')

  const signup = db.claim(code, Math.floor(Date.now() / 1000))
  if (!signup)
    return respond(400, 'That code is invalid or expired. Request a fresh code.')
  const complete = (handoff?: { proof: string, expires_at: number, exchange: string }) =>
    respond(200, 'Your mailbox is ready.', { mailbox: signup.mailbox, signIn: `${config.inbox}/login`, ...(handoff && { handoff }) })
  const client = await provisioner(config)
  const finish = async () => {
    if (db.activate(signup.id) && config.exchange && client.webmailSignInWithPassword) {
      try {
        const proof = await client.webmailSignInWithPassword(signup.mailbox, signup.id, password)
        return complete({ ...proof, exchange: config.exchange })
      }
      catch {
        // Activation has committed. An unavailable or unverified handoff
        // leaves password sign-in and recovery available.
      }
    }
    return complete()
  }
  try {
    const already = await client.mailbox(signup.mailbox, signup.id)
    if (!already.enabled)
      return respond(409, 'This mailbox is paused. Contact your Mail operator.')
    return signup.state === 'active' ? complete() : finish()
  }
  catch (error) {
    if (provisioningErrorCode(error) !== 'mailbox_not_found')
      throw error
    // Restoring an older native store can remove an already activated assignment.
    if (signup.state === 'active')
      return respond(409, 'This mailbox needs recovery. Contact your Mail operator.')
  }
  try {
    const observed = await client.apply({
      mailbox: signup.mailbox,
      actor: signup.id,
      operation_id: signup.id,
      revision: 1,
      quota_bytes: config.quotaBytes,
      send_recipients_per_day: config.dailyRecipients,
      enabled: true,
      initial_recovery: signup.recovery,
      initial_password: password,
    })
    if (observed.mailbox !== signup.mailbox || observed.revision !== 1
      || observed.quota_bytes !== config.quotaBytes || observed.send_recipients_per_day !== config.dailyRecipients)
      throw new Error('The provisioning service returned an incompatible mailbox state.')
    if (!observed.enabled)
      return respond(409, 'This mailbox is paused. Contact your Mail operator.')
  }
  catch (error) {
    if (provisioningErrorCode(error) !== 'mailbox_unavailable')
      throw error
    db.releaseUnavailable(signup.id)
    return respond(409, 'That mailbox is unavailable. Choose another address and verify it to continue.')
  }
  return finish()
})
