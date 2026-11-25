import process from 'node:process'
import { Schedule } from '@stacksjs/scheduler'
import { hostedBillingConfig } from './Billing/config'
import { synchronizePaidMailboxAccess } from './Billing/mailbox-access'
import { retryPendingBillingEvents } from './Billing/reconciliation'
import { billingStore } from './Billing/store'
import { reconcileFreeSignupActivity } from './Signup/activity'
import { freeSignupConfig } from './Signup/config'

/**
 * **Scheduler**
 *
 * Define your scheduled tasks here. Jobs, actions, and shell commands
 * can all be scheduled with a fluent, expressive API.
 *
 * @see https://docs.stacksjs.com/scheduling
 */
export default function (): void {
  if (freeSignupConfig()) {
    new Schedule(async () => {
      try {
        const deferred = await reconcileFreeSignupActivity()
        if (deferred)
          console.warn(`Mail activation will retry ${deferred} mailbox activity check(s).`)
      }
      catch {
        console.warn('Mail activation could not read mailbox activity.')
      }
    })
      .everyFiveMinutes()
      .withName('mail-activation-reconcile')
      .withoutOverlapping()
  }

  const billing = hostedBillingConfig()
  if (billing) {
    new Schedule(async () => {
      const deferred = await retryPendingBillingEvents()
      if (deferred)
        console.warn(`Mail billing reconciliation left ${deferred} event(s) pending for retry.`)
      const pendingAccess = await synchronizePaidMailboxAccess()
      billingStore(billing.database).recordReconciliationRun(Math.floor(Date.now() / 1000), pendingAccess)
      if (pendingAccess)
        console.warn(`Mail left ${pendingAccess} mailbox access window(s) pending for retry.`)
    })
      .everyFiveMinutes()
      .withName('mail-billing-reconcile')
      .withoutOverlapping()
  }

  // Run the Inspire job every hour. An example, so it ships commented out
  // like the others: live, it put an always-on scheduler daemon on every
  // deploy of every new app, and `buddy new --minimal` (which removes
  // app/Jobs) left it naming a job that no longer exists.
  // schedule.job('Inspire').hourly().setTimeZone('America/Los_Angeles')

  // Run a custom action every five minutes
  // schedule.action('CleanupTempFiles').everyFiveMinutes()

  // Run a shell command daily at midnight
  // schedule.command('echo "Daily maintenance complete"').daily()
}

process.on('SIGINT', () => {
  Schedule.gracefulShutdown().then(() => process.exit(0))
})
