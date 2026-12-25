import type { EnhancedRequest as RouteRequest } from '@stacksjs/router'
import { readJsonBody } from '@stacksjs/router'
import { hostedDomainSetupConfig } from './config'
import { canSetUpHostedDomain, domainName, inspectDomainDns, ownershipRecord } from './domain-dns'
import { billingRoute, json, problem } from './handlers'
import type { DomainClaim } from './store'

const currentTime = () => Math.floor(Date.now() / 1000)

export function claimSummary(claim: DomainClaim) {
  return {
    name: claim.name,
    proof: ownershipRecord(claim.name, claim.token),
    verifiedAt: claim.verified_at,
    expiresAt: claim.verified_at === null ? claim.expires_at : null,
  }
}

async function claimInput(request: RouteRequest) {
  const body = await readJsonBody(request.clone(), 2048)
  const name = body && typeof body === 'object' && 'name' in body ? domainName(body.name) : undefined
  const proof = body && typeof body === 'object' && 'proof' in body ? body.proof : undefined
  return { name, proof }
}

export const domainSetupStatus = billingRoute(async (_request, billing, db, account) => {
  const settings = hostedDomainSetupConfig(billing)
  if (!settings)
    return problem(503, 'Custom domain setup is unavailable.')
  return json(200, {
    canStart: db.hasPaidSeats(account, currentTime()),
    mx: settings.mx,
    spfInclude: settings.spfInclude,
    dkimSelector: settings.dkimSelector,
    domains: db.domainClaims(account).map(claimSummary),
  })
})

export const startCustomDomain = billingRoute(async (request, billing, db, account) => {
  const settings = hostedDomainSetupConfig(billing)
  if (!settings)
    return problem(503, 'Custom domain setup is unavailable.')
  const { name } = await claimInput(request)
  if (!name)
    return problem(400, 'Enter a domain name such as example.com.')
  if (!canSetUpHostedDomain(name, settings))
    return problem(409, 'This domain is unavailable for setup.')
  const claim = db.startDomainClaim(account, name, currentTime())
  if (claim === 'unpaid')
    return problem(409, 'A verified paid subscription is required to set up a custom domain.')
  if (claim === 'unavailable')
    return problem(409, 'This domain is unavailable for setup.')
  return json(200, { domain: claimSummary(claim) })
})

export const checkCustomDomain = billingRoute(async (request, billing, db, account) => {
  const settings = hostedDomainSetupConfig(billing)
  if (!settings)
    return problem(503, 'Custom domain setup is unavailable.')
  const { name } = await claimInput(request)
  const claim = name ? db.domainClaim(account, name) : null
  if (!claim || !canSetUpHostedDomain(claim.name, settings))
    return problem(404, 'This domain is unavailable for setup.')
  const now = currentTime()
  if (!db.hasPaidSeats(account, now))
    return problem(409, 'A verified paid subscription is required to check your domain.')
  if (claim.verified_at === null && claim.expires_at <= now)
    return problem(409, 'The ownership record expired. Add the domain again to get a fresh record.')

  const dns = await inspectDomainDns(claim.name, claim.token, settings)
  if (dns.ownership === 'found') {
    const dnsReady = [dns.mx, dns.spf, dns.dkim, dns.dmarc].every(status => status === 'found')
    const result = db.recordDomainProof(account, claim, currentTime(), dnsReady)
    if (result === 'unavailable')
      return problem(409, 'This domain is unavailable for setup.')
    if (result === 'unpaid')
      return problem(409, 'The paid subscription changed while checking DNS.')
    if (result === 'changed')
      return problem(409, 'The setup changed while checking DNS. Reopen the domain and try again.')
  }
  const current = db.domainClaim(account, claim.name)
  if (current?.token !== claim.token)
    return problem(409, 'The setup changed while checking DNS. Reopen the domain and try again.')
  return json(200, { domain: claimSummary(current), dns })
})

export const releaseCustomDomain = billingRoute(async (request, billing, db, account) => {
  if (!hostedDomainSetupConfig(billing))
    return problem(503, 'Custom domain setup is unavailable.')
  const { name, proof } = await claimInput(request)
  const claim = name ? db.domainClaim(account, name) : null
  if (!claim || proof !== ownershipRecord(claim.name, claim.token).value)
    return problem(404, 'This domain setup was already removed or changed.')
  const result = db.releaseDomainClaim(account, claim.name, claim.token)
  if (result === 'missing')
    return problem(404, 'This domain setup was already removed or changed.')
  if (result === 'mailboxes')
    return problem(409, 'This domain has paid mailboxes or pending setup. Contact Mail support to release it.')
  return json(200, { released: true })
})
