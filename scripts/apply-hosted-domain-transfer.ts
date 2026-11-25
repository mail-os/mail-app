import { createHash } from 'node:crypto'
import { hostedBillingConfig, hostedDomainSetupConfig, hostedPaidMailboxConfig } from '../app/Billing/config'
import { canSetUpHostedDomain, checkDomainOwnership } from '../app/Billing/domain-dns'
import { paidMailboxWindow } from '../app/Billing/mailbox-access'
import { billingStore } from '../app/Billing/store'
import { loadProvisioningClient } from '../app/Provisioning/client'
import { readNativeInventory } from './hosted-domain-inventory'

const time = () => Math.floor(Date.now() / 1000)

export async function applyHostedDomainTransfer(id: string, inventoryFile: string, operator: string) {
  const billing = hostedBillingConfig()
  const provisioning = hostedPaidMailboxConfig()
  const settings = billing && hostedDomainSetupConfig(billing)
  if (!billing || !provisioning || !settings)
    throw new Error('Hosted billing and native provisioning settings are required.')
  const db = billingStore(billing.database)
  const replay = db.retainedMailboxReceipt(id)
  if (replay) return replay
  const transfer = db.occupiedDomainTransfer(id)
  if (!transfer?.consented_account || transfer.expires_at <= time() || !canSetUpHostedDomain(transfer.name, settings))
    throw new Error('The occupied-domain offer must be active and accepted by the recipient.')
  const paidThrough = db.entitlement(transfer.consented_account)?.paid_through
  if (!paidThrough || paidThrough <= time())
    throw new Error('The recipient does not have active paid service.')

  const raw = await Bun.file(inventoryFile).text()
  const approved = readNativeInventory(JSON.parse(raw), transfer.name)
  const assignments = db.transferMailboxes(transfer.name)
  if (!assignments.length || assignments.some(row => row.account !== transfer.owner || row.provisioned_at === null
    || row.lease_id !== null || row.pending_access_service_until !== null))
    throw new Error('Resolve pending or mismatched mailbox assignments before applying.')
  const native = new Map(approved.mailboxes.map(row => [row.mailbox, row]))
  if (native.size !== assignments.length || assignments.some(row => native.get(row.mailbox)?.actor !== row.id))
    throw new Error('The reviewed inventory must match the current native and billing assignments.')

  const client = await loadProvisioningClient(provisioning)
  const domain = await client.domain?.(transfer.name)
  if (!domain?.configured || domain.name !== transfer.name)
    throw new Error('Mail no longer has provisioning enabled for this domain.')
  for (const assignment of assignments) {
    const live = await client.mailbox(assignment.mailbox, assignment.id)
    const inspected = native.get(assignment.mailbox)!
    const window = live.access_window
    if (live.mailbox !== assignment.mailbox || live.revision !== inspected.revision
      || !window || window.service_until !== assignment.service_until || window.read_until !== assignment.read_until)
      throw new Error(`Reconcile native provisioning for ${assignment.mailbox} and review a fresh inventory.`)
  }
  const proofs = await Promise.all([checkDomainOwnership(transfer.name, transfer.owner_token), checkDomainOwnership(transfer.name, transfer.token)])
  if (proofs.some(result => result !== 'found'))
    throw new Error('Both ownership TXT proofs must verify before applying the transfer.')
  const hash = createHash('sha256').update(raw).digest('hex')
  return db.applyRetainedMailboxTransfer(transfer, assignments, operator, hash, { paidThrough, window: paidMailboxWindow(billing, paidThrough) }, time())
}

if (import.meta.main) {
  const [id, inventory, apply, ...extra] = Bun.argv.slice(2)
  if (!id || !inventory || apply !== '--apply' || extra.length)
    throw new Error('Usage: bun scripts/apply-hosted-domain-transfer.ts <transfer-id> <reviewed-native-inventory.json> --apply')
  const receipt = await applyHostedDomainTransfer(id, inventory, `local-operator:${process.getuid?.() ?? 'unknown'}`)
  console.log(JSON.stringify({ ...receipt, mailboxes: JSON.parse(receipt.mailboxes) }, null, 2))
}
