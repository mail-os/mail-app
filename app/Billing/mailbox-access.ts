import { randomUUID } from 'node:crypto'
import type { MailboxAccessWindow } from '../Provisioning/client'
import { loadProvisioningClient } from '../Provisioning/client'
import type { HostedBillingConfig } from './config'
import { hostedBillingConfig, hostedPaidMailboxConfig } from './config'
import { billingStore } from './store'

export function paidMailboxWindow(config: HostedBillingConfig, paidThrough: number): MailboxAccessWindow {
  const serviceUntil = paidThrough + config.graceSeconds
  const readUntil = serviceUntil + config.readOnlySeconds
  if (paidThrough <= 0 || !Number.isSafeInteger(serviceUntil) || !Number.isSafeInteger(readUntil))
    throw new Error('The paid mailbox deadlines are outside the supported range.')
  return { service_until: serviceUntil, read_until: readUntil }
}

export async function synchronizePaidMailboxAccess(): Promise<number> {
  const billing = hostedBillingConfig()
  const provisioning = hostedPaidMailboxConfig()
  if (!billing || !provisioning)
    return 0

  const db = billingStore(billing.database)
  const now = Math.floor(Date.now() / 1000)
  const retryThrough = now - 300
  const updates = db.pendingMailboxAccess(billing.graceSeconds, billing.readOnlySeconds, retryThrough, 25)
  if (!updates.length)
    return 0

  const client = await loadProvisioningClient(provisioning)
  if (!client.applyAccess)
    throw new Error('The installed Mail SDK does not support mailbox access deadlines.')

  let deferred = 0
  for (const update of updates) {
    const { id, mailbox, account, paid_through, pending_access_service_until, pending_access_read_until } = update
    if (!db.claimMailboxAccess(id, account, retryThrough, Math.floor(Date.now() / 1000)))
      continue
    try {
      const observed = await client.mailbox(mailbox, id)
      if (observed.mailbox !== mailbox || !Number.isSafeInteger(observed.revision) || observed.revision < 1)
        throw new Error('The provisioning service returned an incompatible mailbox state.')

      const pending = pending_access_service_until !== null && pending_access_read_until !== null
        ? { service_until: pending_access_service_until, read_until: pending_access_read_until }
        : undefined
      const requested = pending ?? paidMailboxWindow(billing, paid_through)
      const current = observed.access_window
      const window = {
        service_until: Math.max(requested.service_until, current?.service_until ?? 0),
        read_until: Math.max(requested.read_until, current?.read_until ?? 0),
      }
      if (current?.service_until !== window.service_until || current.read_until !== window.read_until) {
        if (!db.beginMailboxAccessWrite(id, account, paid_through, window, pending))
          continue
        const revision = observed.revision + 1
        const updated = await client.applyAccess({ mailbox, actor: id, operation_id: randomUUID(), revision, access_window: window })
        if (updated.mailbox !== mailbox || updated.revision !== revision
          || updated.access_window?.service_until !== window.service_until || updated.access_window.read_until !== window.read_until)
          throw new Error('The provisioning service did not confirm the mailbox deadlines.')
      }
      db.recordMailboxAccess(id, account, window)
    }
    catch {
      deferred++
    }
  }
  return deferred
}
