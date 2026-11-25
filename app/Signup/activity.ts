import { loadProvisioningClient } from '../Provisioning/client'
import { freeSignupConfig } from './config'
import { signupStore } from './store'

const checkInterval = 24 * 60 * 60
const batchSize = 25

function validTimestamp(value: number | null, now: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= now + 60
}

export async function reconcileFreeSignupActivity(): Promise<number> {
  const config = freeSignupConfig()
  if (!config)
    return 0
  const store = signupStore(config.database)
  const now = Math.floor(Date.now() / 1000)
  const pending = store.pendingActivity(now - checkInterval, batchSize)
  if (!pending.length)
    return 0
  const client = await loadProvisioningClient(config)
  if (!client.mailboxActivity)
    throw new Error('The Mail SDK does not support mailbox activity.')
  let deferred = 0
  for (const signup of pending) {
    try {
      const { first_sent_at: sentAt, first_received_at: receivedAt } = await client.mailboxActivity(signup.mailbox, signup.id)
      const activeAt = validTimestamp(sentAt, now) && validTimestamp(receivedAt, now) ? Math.max(sentAt, receivedAt) : null
      store.recordActivity(signup.id, now, activeAt)
    }
    catch {
      // A failed lookup leaves the result unknown. Move it behind the other
      // accounts so one unavailable mailbox cannot block the next batch.
      store.recordActivity(signup.id, now, null)
      deferred++
    }
  }
  return deferred
}
