import { createHash } from 'node:crypto'
import { hostedBillingConfig, hostedPaidMailboxConfig } from '../app/Billing/config'
import { checkDomainOwnership } from '../app/Billing/domain-dns'
import { billingStore } from '../app/Billing/store'
import { loadProvisioningClient } from '../app/Provisioning/client'
import { readNativeInventory } from './hosted-domain-inventory'

const time = () => Math.floor(Date.now() / 1000)

function retirementSetup(id: string) {
  const billing = hostedBillingConfig()
  const provisioning = hostedPaidMailboxConfig()
  if (!billing || !provisioning) throw new Error('Hosted billing and native provisioning settings are required.')
  const db = billingStore(billing.database)
  const retirement = db.domainRetirement(id)
  if (!retirement) throw new Error('The verified owner must request retirement first.')
  return { db, retirement, provisioning }
}

export async function lockHostedRetirement(id: string, file: string, operator: string) {
  const { db, retirement, provisioning } = retirementSetup(id)
  const raw = await Bun.file(file).text()
  const digest = createHash('sha256').update(raw).digest('hex')
  const rows = db.transferMailboxes(retirement.name)
  if (retirement.locked_at !== null) return db.lockDomainRetirement(id, rows, digest, operator, time())
  if (rows.some(row => row.provisioned_at === null || row.lease_id !== null || row.pending_access_service_until !== null))
    throw new Error('Resolve pending mailbox writes before retirement.')
  const reviewed = readNativeInventory(JSON.parse(raw), retirement.name)
  const native = new Map(reviewed.mailboxes.filter(row => !row.retirement_id).map(row => [row.mailbox, row]))
  if (native.size !== rows.length || rows.some(row => native.get(row.mailbox)?.actor !== row.id))
    throw new Error('The reviewed inventory must match the current native and billing assignments.')
  const client = await loadProvisioningClient(provisioning)
  if (!client.retirement) throw new Error('The Mail SDK must support verified retirement receipts.')
  for (const row of rows) {
    const live = await client.mailbox(row.mailbox, row.id)
    if (live.mailbox !== row.mailbox || live.retired || live.revision !== native.get(row.mailbox)?.revision)
      throw new Error(`Review a fresh inventory for ${row.mailbox}.`)
  }
  if (await checkDomainOwnership(retirement.name, retirement.owner_token) !== 'found')
    throw new Error('The current owner’s TXT proof must verify before locking the retirement.')
  return db.lockDomainRetirement(id, rows, digest, operator, time())
}

export async function releaseRetiredDomain(id: string, operator: string) {
  const { db, retirement, provisioning } = retirementSetup(id)
  if (retirement.completed_at !== null) return retirement
  if (retirement.locked_at === null || !retirement.native_id) throw new Error('Lock the reviewed retirement before releasing the domain.')
  const client = await loadProvisioningClient(provisioning)
  const receipt = await client.retirement?.(retirement.native_id)
  if (!receipt || receipt.version !== 1)
    throw new Error('Mail must confirm the reviewed retirement after the billing lock.')
  for (const row of db.transferMailboxes(retirement.name)) {
    const live = await client.mailbox(row.mailbox, row.id)
    if (live.mailbox !== row.mailbox || live.enabled || live.retired !== true)
      throw new Error(`Mail has not retired ${row.mailbox}.`)
  }
  if (await checkDomainOwnership(retirement.name, retirement.owner_token) !== 'found')
    throw new Error('The current owner’s TXT proof must verify before release.')
  return db.finalizeDomainRetirement(id, receipt, operator, time())
}

if (import.meta.main) {
  const [action, id, argument, extra] = Bun.argv.slice(2)
  const operator = `local-operator:${process.getuid?.() ?? 'unknown'}`
  if (!id || !argument || extra || (action !== 'lock' && !(action === 'release' && argument === '--apply')))
    throw new Error('Usage: bun scripts/retire-hosted-domain.ts lock <id> <reviewed-native-inventory.json> or release <id> --apply')
  const result = await (action === 'lock' ? lockHostedRetirement(id, argument, operator) : releaseRetiredDomain(id, operator))
  console.log(JSON.stringify({
    id: result.id, domain: result.name, native_id: result.native_id, inventory_sha256: result.inventory_sha256,
    locked_at: result.locked_at, completed_at: result.completed_at,
  }, null, 2))
}
