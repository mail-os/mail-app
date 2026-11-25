import { readJsonBody } from '@stacksjs/router'
import { hostedMailboxName, hostedMailboxPassword } from '../Provisioning/address'
import { loadProvisioningClient, provisioningErrorCode } from '../Provisioning/client'
import { hostedDomainSetupConfig, hostedPaidMailboxConfig } from './config'
import { canSetUpHostedDomain, checkDomainOwnership, domainName } from './domain-dns'
import { billingRoute, completePaidMailbox, json, problem } from './handlers'

const now = () => Math.floor(Date.now() / 1000)

export const manageMailboxInvitations = billingRoute(async (request, billing, db, account) => {
  const settings = hostedDomainSetupConfig(billing)
  const config = hostedPaidMailboxConfig()
  if (!settings || !config)
    return problem(503, 'Mailbox invitations are unavailable.')
  const writing = request.method === 'POST'
  const input = writing ? await readJsonBody(request.clone(), 2048) : { domain: new URL(request.url).searchParams.get('domain') }
  if (!input || typeof input !== 'object' || !('domain' in input))
    return problem(400, 'Choose a verified domain.')
  const domain = domainName(input.domain)
  const claim = domain && db.domainClaim(account, domain)
  if (!domain || !claim || claim.verified_at === null || !canSetUpHostedDomain(domain, settings))
    return problem(404, 'This verified domain is unavailable.')

  if (writing && 'revoke' in input) {
    if (typeof input.revoke !== 'string' || !db.revokeMailboxInvitation(account, domain, input.revoke))
      return problem(409, 'This invitation was removed or the mailbox setup has already started.')
    return json(200, { revoked: true })
  }
  const invitations = () => db.mailboxInvitations({ account, domain }, now()).map(invite => ({
    id: invite.id, mailbox: invite.mailbox, recipient: invite.recipient,
    status: invite.accepted_at !== null ? 'accepted' : invite.reserved ? 'setting_up' : 'pending',
  }))
  if (!writing)
    return json(200, { invitations: invitations() })
  if (!db.hasPaidSeats(account, now()))
    return problem(409, 'A verified paid subscription is required to invite a teammate.')
  const name = 'name' in input ? hostedMailboxName(input.name) : undefined
  const recipient = 'recipient' in input && typeof input.recipient === 'string' ? input.recipient.trim().toLowerCase() : ''
  if (!name || name.length + domain.length >= 254)
    return problem(400, 'Choose a mailbox name of 2 to 32 characters within the address length limit.')
  const at = recipient.lastIndexOf('@')
  const recoveryDomain = at > 0 ? domainName(recipient.slice(at + 1)) : undefined
  if (recipient.length > 254 || !recoveryDomain || recipient.slice(at + 1) !== recoveryDomain
    || !/^[a-z0-9!#$%&'*+=?^_`{|}~.-]+@[a-z0-9.-]+$/.test(recipient)
    || recipient.startsWith('.') || recipient.includes('..') || recipient.includes('.@')
    || recoveryDomain === domain || recoveryDomain === config.domain)
    return problem(400, 'Enter the teammate’s verified email address outside the hosted domain.')

  const ownerAddress = 'owner' in input ? input.owner : undefined
  const owner = db.readyDomainMailboxes(account, domain, now()).find(mailbox => mailbox.mailbox === ownerAddress)
  if (!owner)
    return problem(409, 'Choose an active team owner mailbox.')
  const ownership = await checkDomainOwnership(domain, claim.token)
  if (ownership === 'unavailable')
    return problem(503, 'Mail could not check the ownership record. Try again shortly.')
  if (ownership !== 'found')
    return problem(409, 'Restore the ownership TXT record before inviting teammates.')
  const client = await loadProvisioningClient(config)
  const authority = await client.team?.(owner.mailbox, owner.id).catch((error) => {
    if (provisioningErrorCode(error) !== 'mailbox_not_found')
      throw error
    return undefined
  })
  if (!authority?.team || !authority.can_invite || authority.team.domain !== domain)
    return problem(409, 'Choose an active team owner mailbox.')

  const invite = db.createMailboxInvitation({
    account, domain, mailbox: `${name}@${domain}`, recipient, team: authority.team.id,
    team_name: authority.team.name, owner: owner.mailbox, owner_actor: owner.id,
  }, claim, now())
  if (!invite)
    return problem(409, 'This mailbox or paid domain setup is unavailable.')
  return json(200, { invitations: invitations() })
})

export const receivedMailboxInvitations = billingRoute(async (_request, _billing, db, _account, email) => {
  const config = hostedPaidMailboxConfig()
  if (!config)
    return problem(503, 'Mailbox invitations are unavailable.')
  const invitations = db.mailboxInvitations({ recipient: email.toLowerCase() }, now()).map(invite => ({
    id: invite.id, mailbox: invite.mailbox, teamName: invite.team_name, accepted: invite.accepted_at !== null,
  }))
  return json(200, { invitations, signIn: config.inbox ? `${config.inbox}/login` : null })
})

export const acceptMailboxInvitation = billingRoute(async (request, billing, db, _account, email) => {
  const config = hostedPaidMailboxConfig()
  const settings = hostedDomainSetupConfig(billing)
  if (!config || !settings)
    return problem(503, 'Mailbox invitations are unavailable.')
  const input = await readJsonBody(request.clone(), 4096)
  if (!input || typeof input !== 'object' || !('id' in input) || typeof input.id !== 'string')
    return problem(400, 'Choose a mailbox invitation.')
  const recipient = email.toLowerCase()
  const invitation = db.mailboxInvitation(input.id, recipient)
  if (!invitation)
    return problem(404, 'This mailbox invitation is unavailable.')
  if (invitation.accepted_at !== null)
    return json(200, { mailbox: invitation.mailbox, reused: true })
  if (!('password' in input) || !hostedMailboxPassword(input.password))
    return problem(400, 'Use a mailbox password of 12 to 1024 bytes.')
  const claim = db.domainClaim(invitation.account, invitation.domain)
  if (!claim || claim.verified_at === null || !canSetUpHostedDomain(invitation.domain, settings))
    return problem(409, 'This domain setup is no longer available.')
  const ownership = await checkDomainOwnership(invitation.domain, claim.token)
  if (ownership === 'unavailable')
    return problem(503, 'Mail could not check the ownership record. Try again shortly.')
  if (ownership !== 'found')
    return problem(409, 'The team owner needs to restore the domain ownership TXT record.')
  return completePaidMailbox(billing, db, config, {
    account: invitation.account, mailbox: invitation.mailbox, recovery: recipient,
    password: input.password, claim, invitation,
  })
})
