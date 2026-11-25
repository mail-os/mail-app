import { readJsonBody } from '@stacksjs/router'
import { loadProvisioningClient, provisioningErrorCode } from '../Provisioning/client'
import { hostedDomainSetupConfig, hostedPaidMailboxConfig } from './config'
import { canSetUpHostedDomain, checkDomainOwnership, domainName } from './domain-dns'
import { billingRoute, json, problem } from './handlers'

export const hostedDomainTeam = billingRoute(async (request, billing, db, account) => {
  const settings = hostedDomainSetupConfig(billing)
  const provisioning = hostedPaidMailboxConfig()
  if (!settings || !provisioning)
    return problem(503, 'Hosted team setup is unavailable.')
  const creating = request.method === 'POST'
  if (creating && request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
    return problem(415, 'Send the team form as JSON.')
  const data = creating ? await readJsonBody(request.clone(), 2048) : { domain: new URL(request.url).searchParams.get('domain') }
  if (!data || typeof data !== 'object' || !('domain' in data))
    return problem(400, 'Choose a verified domain.')
  const domain = domainName(data.domain)
  const claim = domain && db.domainClaim(account, domain)
  if (!domain || !claim || claim.verified_at === null || !canSetUpHostedDomain(domain, settings))
    return problem(404, 'This verified domain is unavailable.')

  const now = () => Math.floor(Date.now() / 1000)
  if (!db.hasPaidSeats(account, now()))
    return problem(409, 'A verified paid subscription is required to set up a team.')
  const mailboxes = db.readyDomainMailboxes(account, domain, now())
  const owners = mailboxes.map(candidate => candidate.mailbox)
  const sharedInboxes = provisioning.inbox ? `${provisioning.inbox}/shared` : null
  if (!creating && mailboxes.length === 0)
    return json(200, { team: null, owners, sharedInboxes })

  if (!creating) {
    const client = await loadProvisioningClient(provisioning)
    if (!client.team)
      return problem(503, 'Hosted team setup is unavailable.')
    for (const candidate of mailboxes) {
      try {
        const result = await client.team(candidate.mailbox, candidate.id)
        if (result.team && result.team.domain !== domain)
          throw new Error('Mail returned a team for a different domain.')
        return json(200, { team: result.team, owners, sharedInboxes })
      }
      catch (error) {
        if (provisioningErrorCode(error) !== 'mailbox_not_found')
          throw error
      }
    }
    return json(200, { team: null, owners: [], sharedInboxes })
  }

  const name = 'name' in data && typeof data.name === 'string' ? data.name.trim() : ''
  if (!name || Buffer.byteLength(name) > 100 || /[\u0000-\u001f\u007f]/u.test(name))
    return problem(400, 'Enter a team name of 1 to 100 bytes.')
  const owner = 'mailbox' in data && mailboxes.find(candidate => candidate.mailbox === data.mailbox)
  if (!owner)
    return problem(409, 'Choose an active paid mailbox from this domain as the first owner.')

  const ownership = await checkDomainOwnership(domain, claim.token)
  if (ownership === 'unavailable')
    return problem(503, 'Mail could not check the ownership record. Try again shortly.')
  if (ownership !== 'found')
    return problem(409, 'Restore the ownership TXT record before creating a team.')
  const client = await loadProvisioningClient(provisioning)
  if (!client.createTeam)
    return problem(503, 'Hosted team setup is unavailable.')
  if (!db.hasPaidSeats(account, now()) || db.domainClaim(account, domain)?.token !== claim.token)
    return problem(409, 'The paid domain setup changed. Reopen the domain before trying again.')
  try {
    const result = await client.createTeam({ mailbox: owner.mailbox, actor: owner.id, name })
    if (!result.team || result.team.domain !== domain)
      throw new Error('Mail did not confirm the hosted team.')
    return json(result.created ? 201 : 200, { team: result.team, owners, sharedInboxes })
  }
  catch (error) {
    if (provisioningErrorCode(error) === 'mailbox_not_found')
      return problem(409, 'The owner mailbox no longer has active service.')
    throw error
  }
})
