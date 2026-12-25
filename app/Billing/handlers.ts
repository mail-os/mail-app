import type { EnhancedRequest as RouteRequest } from '@stacksjs/router'
import type { Stripe } from '@stacksjs/payments'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { assertSameOriginUrl, manageCheckout, stripe } from '@stacksjs/payments'
import { readJsonBody, RequestBodyError } from '@stacksjs/router'
import { hostedMailboxName, hostedMailboxPassword, hostedWebmailExchange } from '../Provisioning/address'
import type { MailboxAccessWindow } from '../Provisioning/client'
import { loadProvisioningClient, provisioningErrorCode } from '../Provisioning/client'
import { hostedBillingConfig, hostedDomainSetupConfig, hostedPaidMailboxConfig } from './config'
import type { HostedBillingConfig } from './config'
import { canSetUpHostedDomain, checkDomainOwnership, domainName } from './domain-dns'
import { paidMailboxWindow } from './mailbox-access'
import type { BillingStore, DomainClaim, MailboxInvitation } from './store'
import { billingStore } from './store'

const retryWindow = 23 * 60 * 60

export function json(status: number, data: object): Response {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
}

export function problem(status: number, message: string) {
  return json(status, { message })
}

function closedSubscription(status: Stripe.Subscription.Status): boolean {
  return status === 'canceled' || status === 'incomplete_expired'
}

function redirectUrl(value: string | null, host: string): string {
  if (!value)
    throw new Error('Stripe did not return a billing URL.')
  const url = new URL(value)
  if (url.origin !== `https://${host}` || url.username || url.password)
    throw new Error('Stripe returned an unexpected billing URL.')
  return url.href
}

type BillingUser = Parameters<typeof manageCheckout.create>[0]
type BillingAction = (request: RouteRequest, config: HostedBillingConfig, db: BillingStore, account: string, email: string, user: BillingUser) => Promise<Response>

export function billingRoute(action: BillingAction) {
  return async (request: RouteRequest): Promise<Response> => {
    const config = hostedBillingConfig()
    if (!config)
      return problem(503, 'Hosted billing is unavailable.')
    if (request.method === 'POST' && request.headers.get('Origin') !== config.origin)
      return problem(403, 'Open billing from the Mail website.')

    const user = await authenticatedUser(request)
    if (!user)
      return problem(401, 'Sign in to your Mail account.')
    if (typeof user.uuid !== 'string' || !user.uuid || typeof user.email !== 'string' || !user.email)
      return problem(403, 'This account does not have a billing identity.')
    const token = request._currentAccessToken
    if (token && !token.scopes?.includes('*'))
      return problem(403, 'Sign in with your account to manage billing.')
    const userId = Number(user.id)
    const billingRecord = Number.isInteger(userId) ? await User.find(userId) : undefined
    if (!billingRecord)
      return problem(401, 'Sign in to your Mail account.')

    const billingUser: BillingUser = {
      id: billingRecord.id,
      uuid: user.uuid,
      name: billingRecord.name,
      email: user.email,
      password: billingRecord.password,
      avatar: billingRecord.avatar,
      two_factor_secret: billingRecord.two_factor_secret,
      public_key: billingRecord.public_key,
      created_at: billingRecord.created_at ?? '',
      updated_at: billingRecord.updated_at ?? null,
      stripe_id: typeof user.stripe_id === 'string' ? user.stripe_id : null,
      update: async (data: Record<string, unknown>) => {
        await billingRecord.update(data)
        return billingUser
      },
    }

    try {
      return await action(request, config, billingStore(config.database), user.uuid, user.email, billingUser)
    }
    catch (error) {
      if (error instanceof RequestBodyError)
        return problem(error.status, 'Invalid billing request.')
      return problem(503, 'Mail could not finish this billing request. Try again shortly.')
    }
  }
}

export const billingStatus = billingRoute(async (_request, config, db, account) => {
  const entitlement = db.entitlement(account)
  const paidThrough = entitlement?.paid_through || null
  const elapsed = paidThrough !== null ? Math.floor(Date.now() / 1000) - paidThrough : null
  let access = 'none'
  if (elapsed !== null) {
    if (elapsed < 0)
      access = 'paid'
    else if (elapsed < config.graceSeconds)
      access = 'grace'
    else if (elapsed - config.graceSeconds < config.readOnlySeconds)
      access = 'read_only'
    else
      access = 'expired'
  }
  const paidConfig = hostedPaidMailboxConfig()
  const domainSettings = paidConfig && hostedDomainSetupConfig(config)
  const paidSeats = access === 'paid' ? entitlement?.seats ?? 0 : 0
  const mailboxes = db.mailboxes(account)
  const webmailMailboxes = hostedWebmailExchange(config.origin, paidConfig?.inbox)
    ? mailboxes.filter(entry => entry.provisioned_at !== null && db.signInMailbox(account, entry.mailbox)).map(entry => entry.mailbox)
    : undefined
  return json(200, {
    maxSeats: config.maxSeats,
    hasBillingAccount: Boolean(db.customer(account)?.customer),
    access,
    paidSeats,
    paidThrough,
    seatReductionPending: entitlement?.review_from ? entitlement.seats : null,
    mailboxes: mailboxes.map(({ mailbox, provisioned_at, accessEnds }) => ({ mailbox, status: provisioned_at === null ? 'pending' : 'ready', accessEnds })),
    verifiedMailboxDomains: domainSettings ? db.domainClaims(account)
      .filter(claim => claim.verified_at !== null && canSetUpHostedDomain(claim.name, domainSettings))
      .map(claim => claim.name) : [],
    mailboxProvisioning: paidConfig ? {
      domain: paidConfig.domain,
      availableSeats: Math.max(0, paidSeats - mailboxes.filter(mailbox => !mailbox.accessEnds).length),
      signIn: paidConfig.inbox ? `${paidConfig.inbox}/login` : null,
      ...(webmailMailboxes && { webmailMailboxes }),
    } : null,
  })
})

export const openPaidWebmail = billingRoute(async (request, billing, db, account) => {
  const config = hostedPaidMailboxConfig()
  const exchange = config && hostedWebmailExchange(billing.origin, config.inbox)
  if (!config || !exchange)
    return problem(503, 'Hosted sign-in is unavailable. You can sign in with your mailbox password.')
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
    return problem(415, 'Send the mailbox selection as JSON.')
  const data = await readJsonBody(request.clone(), 1024)
  const mailbox = data && typeof data === 'object' && 'mailbox' in data && typeof data.mailbox === 'string' ? data.mailbox : ''
  const assigned = db.signInMailbox(account, mailbox)
  if (!assigned)
    return problem(404, 'This mailbox is unavailable.')

  const client = await loadProvisioningClient(config)
  if (!client.webmailSignIn)
    return problem(503, 'Hosted sign-in is unavailable. You can sign in with your mailbox password.')
  try {
    const proof = await client.webmailSignIn(mailbox, assigned.id)
    if (db.signInMailbox(account, mailbox)?.id !== assigned.id)
      return problem(404, 'This mailbox is unavailable.')
    return json(200, { ...proof, exchange })
  }
  catch (error) {
    if (provisioningErrorCode(error) === 'mailbox_not_found')
      return problem(404, 'This mailbox is unavailable.')
    throw error
  }
})

export const provisionPaidMailbox = billingRoute(async (request, billing, db, account, email) => {
  const config = hostedPaidMailboxConfig()
  if (!config)
    return problem(503, 'Paid mailbox provisioning is unavailable.')
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
    return problem(415, 'Send the mailbox form as JSON.')
  const data = await readJsonBody(request.clone(), 4096)
  if (!data || typeof data !== 'object' || !('name' in data) || !('password' in data))
    return problem(400, 'Choose a mailbox name and password.')
  const name = hostedMailboxName(data.name)
  const password = data.password
  if (!name || !hostedMailboxPassword(password))
    return problem(400, 'Use a mailbox name of 2 to 32 characters and a password of 12 to 1024 bytes.')
  const domain = 'domain' in data ? domainName(data.domain) : config.domain
  if (!domain)
    return problem(400, 'Choose a valid mailbox domain.')
  const mailbox = `${name}@${domain}`
  if (mailbox.length > 254)
    return problem(400, 'Choose a shorter mailbox name for this domain.')
  const recovery = email.toLowerCase()
  if (recovery.endsWith(`@${domain}`) || recovery.endsWith(`@${config.domain}`))
    return problem(409, 'Billing must use a verified recovery address outside the mailbox domain.')

  let claim: DomainClaim | undefined
  let client: Awaited<ReturnType<typeof loadProvisioningClient>> | undefined
  if (domain !== config.domain) {
    const settings = hostedDomainSetupConfig(billing)
    const current = db.domainClaim(account, domain)
    if (!settings || !canSetUpHostedDomain(domain, settings) || !current || current.verified_at === null)
      return problem(409, 'Verify ownership of this domain in Mail before setting up mailboxes.')
    if (!db.hasPaidSeats(account, Math.floor(Date.now() / 1000)))
      return problem(409, 'There is no verified paid seat available for this mailbox.')
    const ownership = await checkDomainOwnership(domain, current.token)
    if (ownership === 'unavailable')
      return problem(503, 'Mail could not check the ownership record. Try again shortly.')
    if (ownership !== 'found')
      return problem(409, 'Restore the ownership TXT record before setting up mailboxes on this domain.')

    client = await loadProvisioningClient(config)
    const target = await client.domain?.(domain).catch((error) => {
      if (provisioningErrorCode(error) !== 'domain_not_found')
        throw error
      return undefined
    })
    if (!target?.configured || target.name !== domain)
      return problem(409, 'Mail has not enabled mailbox setup for this domain yet.')
    if (!client.applyAccess)
      throw new Error('The installed Mail SDK does not support mailbox access deadlines.')
    claim = current
  }

  return completePaidMailbox(billing, db, config, { account, mailbox, recovery: email, password, claim, client })
})

export async function completePaidMailbox(billing: HostedBillingConfig, db: BillingStore, config: NonNullable<ReturnType<typeof hostedPaidMailboxConfig>>, input: {
  account: string
  mailbox: string
  recovery: string
  password: string
  claim?: DomainClaim
  client?: Awaited<ReturnType<typeof loadProvisioningClient>>
  invitation?: MailboxInvitation
}): Promise<Response> {
  const { account, mailbox, recovery, password, claim, invitation } = input
  const reservation = db.reserveMailbox(account, mailbox, recovery, config, Math.floor(Date.now() / 1000), claim, invitation?.id)
  if (reservation.result === 'ready') {
    const client = input.client ?? await loadProvisioningClient(config)
    try {
      const observed = await client.mailbox(mailbox, reservation.assignment.id)
      if (!observed.enabled || observed.retired)
        return problem(409, 'This mailbox is paused. Contact your Mail operator.')
      return json(200, { mailbox, reused: true })
    }
    catch (error) {
      if (provisioningErrorCode(error) !== 'mailbox_not_found')
        throw error
      return problem(409, 'This mailbox needs recovery. Contact your Mail operator.')
    }
  }
  if (reservation.result === 'no_capacity')
    return problem(409, 'There is no verified paid seat available for this mailbox.')
  if (reservation.result === 'busy')
    return problem(409, 'This mailbox is already being provisioned. Try again shortly.')
  if (reservation.result === 'domain_changed')
    return problem(409, 'The domain setup changed. Verify ownership before trying again.')
  if (reservation.result !== 'reserved')
    return problem(409, 'That address is unavailable.')

  const { assignment, lease } = reservation
  let rejected = false
  try {
    const client = input.client ?? await loadProvisioningClient(config)
    if (!client.applyAccess)
      throw new Error('The installed Mail SDK does not support mailbox access deadlines.')
    let observed = await client.mailbox(mailbox, assignment.id).catch((error) => {
      if (provisioningErrorCode(error) !== 'mailbox_not_found')
        throw error
      return undefined
    })
    const reused = observed !== undefined
    let requestedWindow: MailboxAccessWindow | undefined
    if (!observed) {
      const paidThrough = db.beginMailboxCreation(assignment.id, lease, Math.floor(Date.now() / 1000))
      if (paidThrough === undefined)
        return problem(409, 'There is no verified paid seat available for this mailbox.')
      requestedWindow = paidMailboxWindow(billing, paidThrough)
      observed = await client.apply({
        mailbox,
        actor: assignment.id,
        operation_id: assignment.id,
        revision: 1,
        quota_bytes: assignment.quota_bytes,
        send_recipients_per_day: assignment.daily_recipients,
        enabled: true,
        access_window: requestedWindow,
        initial_recovery: assignment.recovery,
        initial_password: password,
        ...(invitation ? { team_invitation: { team: invitation.team, owner: invitation.owner, owner_actor: invitation.owner_actor } } : {}),
      })
    }
    if (observed.mailbox !== mailbox || observed.revision !== 1 || observed.quota_bytes !== assignment.quota_bytes
      || observed.send_recipients_per_day !== assignment.daily_recipients)
      throw new Error('The provisioning service returned an incompatible mailbox state.')
    if (requestedWindow && (observed.access_window?.service_until !== requestedWindow.service_until || observed.access_window.read_until !== requestedWindow.read_until))
      throw new Error('The provisioning service did not confirm the mailbox deadlines.')
    if (!observed.enabled)
      return problem(409, 'This mailbox is paused. Contact your Mail operator.')
    db.confirmMailbox(assignment.id, lease, Math.floor(Date.now() / 1000), observed.access_window, invitation?.id)
    return json(reused ? 200 : 201, { mailbox, reused })
  }
  catch (error) {
    const code = provisioningErrorCode(error)
    if (code === 'team_invitation_unavailable') {
      rejected = true
      return problem(409, 'The team invitation is no longer available. Ask the team owner for a new invitation.')
    }
    if (code === 'mailbox_unavailable' || code === 'invalid_request') {
      rejected = true
      return problem(409, code === 'mailbox_unavailable' ? 'That address is unavailable.'
        : 'Mail rejected the mailbox details. Confirm that your verified recovery address uses an external mail provider.')
    }
    throw error
  }
  finally {
    db.releaseMailboxLease(assignment.id, lease, rejected)
  }
}

export const startCheckout = billingRoute(async (request, config, db, account, email, user) => {
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
    return problem(415, 'Send the checkout form as JSON.')
  const data = await readJsonBody(request.clone(), 4096)
  if (!data || typeof data !== 'object' || !('interval' in data) || !('seats' in data))
    return problem(400, 'Choose a billing interval and mailbox count.')
  const { interval, seats } = data
  if ((interval !== 'monthly' && interval !== 'annual') || typeof seats !== 'number'
    || !Number.isSafeInteger(seats) || seats < 1 || seats > config.maxSeats)
    return problem(400, `Choose monthly or annual billing and 1 to ${config.maxSeats} mailboxes.`)

  const now = Math.floor(Date.now() / 1000)
  const binding = db.reserveCustomer(account, email, now)
  let customer = binding.customer
  if (!customer) {
    if (now - binding.created_at >= retryWindow)
      return problem(409, 'Contact Mail support to recover your billing account.')
    const created = await stripe.customers.create({ email: binding.email }, { idempotencyKey: `mail-customer:${binding.key}` })
    if (created.livemode !== false)
      throw new Error('Expected a Stripe sandbox customer.')
    customer = created.id
    db.bindCustomer(account, customer)
  }

  for await (const subscription of stripe.subscriptions.list({ customer, status: 'all', limit: 100 })) {
    if (!closedSubscription(subscription.status))
      return problem(409, 'Open the billing portal to manage your existing subscription.')
  }

  const price = config.prices[interval]
  let attempt = db.attempt(account)
  let reusable = false
  let existingSession: Stripe.Checkout.Session | undefined
  if (attempt?.session) {
    const session = await stripe.checkout.sessions.retrieve(attempt.session, { expand: ['subscription'] })
    if (session.livemode !== false || session.customer !== customer || session.client_reference_id !== attempt.id)
      throw new Error('Stripe returned an unrelated checkout.')
    const subscription = session.subscription
    const ended = subscription && typeof subscription === 'object' && closedSubscription(subscription.status)
    if (session.status === 'open') {
      reusable = true
      existingSession = session
    }
    else if (session.status !== 'expired' && !(session.status === 'complete' && ended))
      return problem(409, 'Your previous checkout is being processed. Check the billing portal.')
  }
  else if (attempt) {
    if (now - attempt.created_at >= retryWindow)
      return problem(409, 'Contact Mail support to recover your previous checkout.')
    reusable = true
  }

  if (!reusable) {
    const productPrice = await stripe.prices.retrieve(price)
    if (productPrice.livemode !== false || !productPrice.active || productPrice.billing_scheme !== 'per_unit'
      || productPrice.recurring?.usage_type !== 'licensed' || productPrice.recurring.interval_count !== 1
      || productPrice.recurring.interval !== (interval === 'monthly' ? 'month' : 'year'))
      return problem(503, 'This billing option is unavailable.')

    const successUrl = `${config.origin}/billing?checkout=returned`
    const cancelUrl = `${config.origin}/billing`
    assertSameOriginUrl(successUrl, 'success_url')
    assertSameOriginUrl(cancelUrl, 'cancel_url')
    attempt = db.reserveCheckout(account, attempt?.id ?? null, {
      customer,
      mode: 'subscription',
      line_items: [{ price, quantity: seats }],
      success_url: successUrl,
      cancel_url: cancelUrl,
      allow_promotion_codes: config.promotions,
      automatic_tax: { enabled: config.automaticTax },
      ...(config.automaticTax ? { customer_update: { address: 'auto' } } : {}),
    }, now)
  }

  if (!attempt)
    return problem(409, 'A checkout was started in another request. Try again.')
  const params: Stripe.Checkout.SessionCreateParams = JSON.parse(attempt.payload)
  if (params.customer !== customer || params.line_items?.[0]?.price !== price || params.line_items[0].quantity !== seats)
    return problem(409, 'A checkout is already open. Retry with the same billing interval and mailbox count.')

  const session = existingSession ?? await manageCheckout.create(user, params, { idempotencyKey: `mail-checkout:${attempt.id}` })
  if (session.livemode !== false || session.customer !== customer || session.client_reference_id !== attempt.id)
    throw new Error('Stripe returned an unrelated checkout.')
  db.bindSession(account, attempt.id, session.id)
  if (session.status !== 'open')
    return problem(409, 'This checkout is closed. Check the billing portal or start again.')
  return json(200, { url: redirectUrl(session.url, 'checkout.stripe.com') })
})

export const openBillingPortal = billingRoute(async (_request, config, db, account) => {
  const customer = db.customer(account)?.customer
  if (!customer)
    return problem(409, 'Start checkout to set up your billing account.')
  const returnUrl = `${config.origin}/billing`
  assertSameOriginUrl(returnUrl, 'return_url')
  const session = await stripe.billingPortal.sessions.create({
    configuration: config.portal,
    customer,
    return_url: returnUrl,
  })
  if (session.livemode !== false || session.customer !== customer)
    throw new Error('Stripe returned an unrelated billing portal session.')
  return json(200, { url: redirectUrl(session.url, 'billing.stripe.com') })
})
