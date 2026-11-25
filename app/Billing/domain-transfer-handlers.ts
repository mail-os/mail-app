import { readJsonBody } from '@stacksjs/router'
import { hostedDomainSetupConfig } from './config'
import { canSetUpHostedDomain, checkDomainOwnership, domainName, ownershipRecord } from './domain-dns'
import { claimSummary } from './domain-handlers'
import { billingRoute, json, problem } from './handlers'
import type { DomainTransfer } from './store'

const now = () => Math.floor(Date.now() / 1000)
const unavailable = () => problem(404, 'This domain transfer is no longer available.')
const hasMailboxes = () => problem(409, 'This domain has paid mailboxes or pending setup. Contact Mail support to transfer it.')

function retainedTransfer(offer: DomainTransfer) {
  return offer.retains_mailboxes ? {
    retainsMailboxes: true, awaitingOperator: offer.consented_account !== null,
    mailboxCount: offer.mailbox_roster ? JSON.parse(offer.mailbox_roster).length : 0,
  } : {}
}

function offeredTransfer(offer: DomainTransfer) {
  const { id, name, recipient, expires_at } = offer
  return { id, name, recipient, expiresAt: expires_at, ...retainedTransfer(offer) }
}

function recipientAddress(input: unknown): string | undefined {
  if (typeof input !== 'string')
    return
  const address = input.trim().toLowerCase()
  const [local, host, extra] = address.split('@')
  if (address.length <= 254 && extra === undefined && host && domainName(host) === host
    && local && /^[a-z0-9!#$%&'*+=?^_`{|}~.-]+$/.test(local) && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..'))
    return address
}

export const domainTransfers = billingRoute(async (_request, billing, db, account, email) => {
  const settings = hostedDomainSetupConfig(billing)
  if (!settings)
    return problem(503, 'Custom domain setup is unavailable.')
  const transfers = db.domainTransfers(account, email.toLowerCase(), now()).filter(offer => canSetUpHostedDomain(offer.name, settings))
  return json(200, {
    incoming: transfers.filter(offer => offer.owner !== account).map(offer => ({
      id: offer.id, name: offer.name, proof: ownershipRecord(offer.name, offer.token), expiresAt: offer.expires_at, ...retainedTransfer(offer),
    })),
    outgoing: transfers.filter(offer => offer.owner === account).map(offeredTransfer),
  })
})

export const manageDomainTransfer = billingRoute(async (request, billing, db, account, email) => {
  const settings = hostedDomainSetupConfig(billing)
  if (!settings)
    return problem(503, 'Custom domain setup is unavailable.')
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
    return problem(415, 'Send the domain transfer form as JSON.')
  const data = await readJsonBody(request.clone(), 2048)
  if (!data || typeof data !== 'object' || !('action' in data))
    return problem(400, 'Choose a domain transfer action.')

  const recipient = email.toLowerCase()
  if (data.action === 'offer') {
    const name = 'name' in data ? domainName(data.name) : undefined
    const claim = name && db.domainClaim(account, name)
    if (!claim || claim.verified_at === null || !canSetUpHostedDomain(claim.name, settings))
      return unavailable()
    const destination = 'recipient' in data ? recipientAddress(data.recipient) : undefined
    if (!destination || destination === recipient || destination.endsWith(`@${claim.name}`))
      return problem(400, 'Enter another account’s verified email outside this domain.')
    const dns = await checkDomainOwnership(claim.name, claim.token)
    if (dns === 'unavailable')
      return problem(503, 'Mail could not check the ownership record. Try again shortly.')
    if (dns !== 'found')
      return problem(409, 'Restore your ownership TXT record before offering the domain.')
    const result = db.offerDomainTransfer(account, claim, destination, now(), 'retainsMailboxes' in data && data.retainsMailboxes === true)
    if (result === 'mailboxes')
      return hasMailboxes()
    if (result === 'empty')
      return problem(409, 'This domain has no mailbox assignments. Turn off the option to retain mailbox access.')
    if (result === 'missing')
      return unavailable()
    if (result === 'pending')
      return problem(409, 'Cancel the current transfer before offering the domain to someone else.')
    return json(200, { offer: offeredTransfer(result) })
  }

  if (!('id' in data) || typeof data.id !== 'string' || data.id.length !== 36)
    return problem(400, 'Choose a domain transfer.')
  if (data.action === 'revoke')
    return db.revokeDomainTransfer(account, data.id) ? json(200, { revoked: true }) : unavailable()
  if (data.action === 'decline')
    return db.declineDomainTransfer(account, recipient, data.id) ? json(200, { declined: true }) : unavailable()
  if (data.action !== 'accept')
    return problem(400, 'Choose a domain transfer action.')

  const offer = db.domainTransfer(data.id, recipient)
  if (!offer || offer.owner === account || !canSetUpHostedDomain(offer.name, settings))
    return unavailable()
  if (offer.retains_mailboxes && (!('retainsMailboxes' in data) || data.retainsMailboxes !== true))
    return problem(400, 'Confirm that the current mailbox users will keep their access.')
  if (!offer.accepted_account) {
    if (offer.expires_at <= now())
      return unavailable()
    if (!db.hasPaidSeats(account, now()))
      return problem(409, 'A verified paid subscription is required to accept a domain.')
    const dns = await checkDomainOwnership(offer.name, offer.token)
    if (dns === 'unavailable')
      return problem(503, 'Mail could not check the ownership record. Try again shortly.')
    if (dns !== 'found')
      return problem(409, 'Publish the new ownership TXT record before accepting the domain.')
  }
  const result = db.acceptDomainTransfer(account, offer, now())
  if (result === 'missing')
    return unavailable()
  if (result === 'mailboxes')
    return hasMailboxes()
  if (result === 'unpaid')
    return problem(409, 'The paid subscription changed while checking DNS.')
  if (result === 'changed')
    return problem(409, 'The mailbox roster changed. Ask the current owner for a new transfer offer.')
  if (result === 'operator_review')
    return json(202, { awaitingOperator: true })
  return json(200, { domain: claimSummary(result) })
})
