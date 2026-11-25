import { readJsonBody } from '@stacksjs/router'
import { hostedDomainSetupConfig } from './config'
import { canSetUpHostedDomain, checkDomainOwnership, domainName } from './domain-dns'
import { billingRoute, json, problem } from './handlers'

const time = () => Math.floor(Date.now() / 1000)

export const domainRetirement = billingRoute(async (request, billing, db, owner) => {
  const settings = hostedDomainSetupConfig(billing)
  if (!settings) return problem(503, 'Custom domain setup is unavailable.')
  const writing = request.method === 'POST'
  const input = writing ? await readJsonBody(request.clone(), 2048) : { name: new URL(request.url).searchParams.get('name') }
  const name = input && typeof input === 'object' && 'name' in input ? domainName(input.name) : undefined
  const claim = name && db.domainClaim(owner, name)
  if (!claim || claim.verified_at === null || !canSetUpHostedDomain(claim.name, settings))
    return problem(404, 'This verified domain is unavailable.')
  if (!writing) {
    const retirement = db.pendingDomainRetirement(owner, claim.name, time())
    return json(200, { retirement: retirement ? { id: retirement.id, locked: retirement.locked_at !== null } : null })
  }
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json' || !input || typeof input !== 'object')
    return problem(415, 'Send the retirement form as JSON.')
  if ('cancel' in input && typeof input.cancel === 'string')
    return db.cancelDomainRetirement(owner, claim.name, input.cancel) ? json(200, { retirement: null }) : problem(409, 'The retirement is already locked or unavailable.')
  if (!('confirm' in input) || input.confirm !== claim.name)
    return problem(400, 'Enter the exact domain name to confirm mailbox retirement.')
  const proof = await checkDomainOwnership(claim.name, claim.token)
  if (proof === 'unavailable') return problem(503, 'Mail could not check the ownership record. Try again shortly.')
  if (proof !== 'found') return problem(409, 'Restore the ownership TXT record before requesting retirement.')
  const retirement = db.requestDomainRetirement(owner, claim, time())
  if (!retirement) return problem(409, 'This domain has no matching mailbox roster to retire.')
  return json(202, { retirement: { id: retirement.id, locked: retirement.locked_at !== null } })
})
