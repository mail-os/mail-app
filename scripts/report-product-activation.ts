import { Database } from 'bun:sqlite'
import { statSync } from 'node:fs'

type ProductEvent = 'self_host_guide_opened' | 'free_mailbox_activated' | 'paid_checkout_verified' | 'domain_dns_ready'
type SourceStatus = 'unconfigured' | 'missing_database' | 'missing_table' | 'unreadable' | 'readable'
interface DailyCount { day: string, event: ProductEvent, count: number }
interface SourceCounts { status: SourceStatus, counts: DailyCount[] }

function readCounts(path: string | undefined, table: string, sql: string, from: string, until: string, allowedEvents: readonly ProductEvent[]): SourceCounts {
  if (!path)
    return { status: 'unconfigured', counts: [] }
  try {
    const file = statSync(path, { throwIfNoEntry: false })
    if (!file)
      return { status: 'missing_database', counts: [] }
    if (!file.isFile())
      return { status: 'unreadable', counts: [] }
    using db = new Database(path, { readonly: true, strict: true })
    db.exec('PRAGMA busy_timeout = 3000')
    if (!db.query('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?').get('table', table))
      return { status: 'missing_table', counts: [] }
    const counts = db.query<DailyCount, [string, string]>(sql).all(from, until)
    const totals = new Map<ProductEvent, number>()
    for (const { day, event, count } of counts) {
      isoDay(day)
      const total = (totals.get(event) ?? 0) + count
      if (!allowedEvents.includes(event) || !Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(total))
        return { status: 'unreadable', counts: [] }
      totals.set(event, total)
    }
    return { status: 'readable', counts }
  }
  catch {
    return { status: 'unreadable', counts: [] }
  }
}

function isoDay(input: string | undefined): number {
  const date = new Date(input + 'T00:00:00Z')
  if (!input || !/^\d{4}-\d{2}-\d{2}$/.test(input) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== input)
    throw new Error('Use UTC dates in YYYY-MM-DD format.')
  return date.getTime() / 1000
}

export function productActivationReport(from: string, until: string) {
  const days = (isoDay(until) - isoDay(from)) / 86400
  if (days < 1 || days > 366)
    throw new Error('Choose a reporting window of 1 to 366 days.')

  const guide = readCounts(process.env.MAIL_PRODUCT_METRICS_DB, 'guide_daily_opens', `
    SELECT day, 'self_host_guide_opened' AS event, count FROM guide_daily_opens WHERE day >= ?1 AND day < ?2
  `, from, until, ['self_host_guide_opened'])
  const free = readCounts(process.env.MAIL_FREE_SIGNUP_DB, 'free_signup_activity', `
    SELECT date(activated_at, 'unixepoch') AS day, 'free_mailbox_activated' AS event, COUNT(*) AS count
    FROM free_signup_activity WHERE activated_at >= unixepoch(?1) AND activated_at < unixepoch(?2) GROUP BY day
  `, from, until, ['free_mailbox_activated'])
  const paid = readCounts(process.env.MAIL_HOSTED_BILLING_DB, 'billing_product_milestones', `
    SELECT date(occurred_at, 'unixepoch') AS day, event, COUNT(*) AS count
    FROM billing_product_milestones WHERE occurred_at >= unixepoch(?1) AND occurred_at < unixepoch(?2) GROUP BY day, event
  `, from, until, ['paid_checkout_verified', 'domain_dns_ready'])

  const daily = [...guide.counts, ...free.counts, ...paid.counts].sort((a, b) => a.day.localeCompare(b.day) || a.event.localeCompare(b.event))
  const totals: Record<ProductEvent, number> = {
    self_host_guide_opened: 0,
    free_mailbox_activated: 0,
    paid_checkout_verified: 0,
    domain_dns_ready: 0,
  }
  for (const { event, count } of daily)
    totals[event] += count
  const sources: Record<ProductEvent, SourceStatus> = {
    self_host_guide_opened: guide.status,
    free_mailbox_activated: free.status,
    paid_checkout_verified: paid.status,
    domain_dns_ready: paid.status,
  }
  return { from, until, totals, daily, sources }
}

if (import.meta.main) {
  const [, , from, until] = process.argv
  if (!from || !until || process.argv.length !== 4)
    throw new Error('Usage: bun scripts/report-product-activation.ts YYYY-MM-DD YYYY-MM-DD')
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(productActivationReport(from, until), null, 2))
}
