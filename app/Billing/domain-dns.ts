import { createPublicKey } from 'node:crypto'
import { domainToASCII } from 'node:url'
import { hostedDomainPattern } from '../Provisioning/address'
import { resolveDomainRecords } from './domain-resolver'

export function domainName(value: unknown): string | undefined {
  if (typeof value !== 'string')
    return
  const input = value.trim().replace(/\.$/, '')
  if (!input || input.length > 253 || /[\s/:@%\\?#\u0000-\u001f]/u.test(input))
    return
  const name = domainToASCII(input).toLowerCase()
  const suffix = name.split('.').at(-1) ?? ''
  if (name.length <= 253 && hostedDomainPattern.test(name) && /^[a-z]/.test(suffix)
    && !['internal', 'local', 'localhost', 'onion'].includes(suffix))
    return name
}

export interface DomainDnsSettings {
  mx: string
  spfInclude: string
  dkimSelector: string
  reserved: string[]
}

export type DnsStatus = 'found' | 'missing' | 'different' | 'unavailable'

export interface DomainDnsResult {
  ownership: DnsStatus
  mx: DnsStatus
  spf: DnsStatus
  dkim: DnsStatus
  dmarc: DnsStatus
}

export function ownershipRecord(domain: string, token: string) {
  return { name: `_mail-verify.${domain}`, value: `mail-domain-verification=${token}` }
}

export function canSetUpHostedDomain(name: string, settings: DomainDnsSettings): boolean {
  return name.length + settings.dkimSelector.length + '._domainkey.'.length <= 253
    && !settings.reserved.some(domain => domain === name || domain.endsWith(`.${name}`) || name.endsWith(`.${domain}`))
}

function tags(value: string): Map<string, string> | undefined {
  const fields = new Map<string, string>()
  for (const item of value.trim().replace(/;$/, '').split(';')) {
    const tag = /^\s*([a-z][a-z\d_]*)\s*=\s*(.*?)\s*$/i.exec(item)
    const name = tag?.[1]
    if (!name || fields.has(name))
      return
    fields.set(name, tag?.[2] ?? '')
  }
  return fields
}

function validDkimKey(value: string): boolean {
  const fields = tags(value)
  const key = fields?.get('p')?.replace(/\s+/g, '')
  const keyType = fields?.get('k') ?? 'rsa'
  if (!key || !/^[a-z0-9+/]+={0,2}$/i.test(key) || (fields?.has('v') && fields.get('v') !== 'DKIM1'))
    return false
  const bytes = Buffer.from(key, 'base64')
  if (keyType === 'ed25519')
    return bytes.length === 32
  if (keyType !== 'rsa')
    return false
  for (const type of ['spki', 'pkcs1'] as const) {
    try {
      const publicKey = createPublicKey({ key: bytes, format: 'der', type })
      return publicKey.asymmetricKeyType === 'rsa' && (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) >= 1024
    }
    catch { /* DNS records in use carry either public-key representation. */ }
  }
  return false
}

function publishedDmarc(record: string): boolean {
  const fields = tags(record)
  return /^(?:none|quarantine|reject)$/.test(fields?.get('p') ?? '')
}

function includesSpf(record: string, include: string): boolean {
  const mechanisms = record.toLowerCase().trim().split(/\s+/).slice(1)
  for (const mechanism of mechanisms) {
    if (/^[+?~-]?all$/.test(mechanism))
      return false
    if (mechanism.replace(/^\+/, '').replace(/\.$/, '') === `include:${include}`)
      return true
  }
  return false
}

async function check<T>(lookup: Promise<T[]>, matches: (records: T[]) => boolean): Promise<DnsStatus> {
  try {
    const records = await lookup
    return !records.length ? 'missing' : matches(records) ? 'found' : 'different'
  }
  catch {
    return 'unavailable'
  }
}

async function txt(name: string): Promise<string[]> {
  return (await resolveDomainRecords(name, 'TXT')).map(record => {
    if (!Array.isArray(record.data))
      throw new Error('DNS TXT response has an invalid record.')
    return record.data.join('')
  })
}

export function checkDomainOwnership(domain: string, token: string): Promise<DnsStatus> {
  const proof = ownershipRecord(domain, token)
  return check(txt(proof.name), records => records.includes(proof.value))
}

export async function inspectDomainDns(domain: string, token: string, settings: DomainDnsSettings): Promise<DomainDnsResult> {
  const [ownership, mx, spf, dkim, dmarc] = await Promise.all([
    checkDomainOwnership(domain, token),
    check(resolveDomainRecords(domain, 'MX'), records => records.every(record => domainName(record.exchange) === settings.mx)),
    check(txt(domain).then(records => records.filter(record => /^v=spf1(?:\s|$)/i.test(record))),
      records => records.length === 1 && includesSpf(records[0]!, settings.spfInclude)),
    check(txt(`${settings.dkimSelector}._domainkey.${domain}`), records => records.length === 1 && validDkimKey(records[0]!)),
    check(txt(`_dmarc.${domain}`).then(records => records.filter(record => /^v=DMARC1\s*(?:;|$)/.test(record))),
      records => records.length === 1 && publishedDmarc(records[0]!)),
  ])
  return { ownership, mx, spf, dkim, dmarc }
}
