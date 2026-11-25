import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'

type ProductEvent = 'self_host_guide_opened' | 'free_mailbox_activated' | 'paid_checkout_verified' | 'domain_dns_ready'
interface DailyCount { day: string, event: ProductEvent, count: number }

function readCounts(path: string | undefined, table: string, sql: string, from: string, until: string): DailyCount[] {
  if (!path || !existsSync(path))
    return []
  using db = new Database(path, { readonly: true, strict: true })
  db.exec('PRAGMA busy_timeout = 3000')
  if (!db.query('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?').get('table', table))
    return []
  return db.query<DailyCount, [string, string]>(sql).all(from, until)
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
  `, from, until)
  const free = readCounts(process.env.MAIL_FREE_SIGNUP_DB, 'free_signup_activity', `
    SELECT date(activated_at, 'unixepoch') AS day, 'free_mailbox_activated' AS event, COUNT(*) AS count
    FROM free_signup_activity WHERE activated_at >= unixepoch(?1) AND activated_at < unixepoch(?2) GROUP BY day
  `, from, until)
  const paid = readCounts(process.env.MAIL_HOSTED_BILLING_DB, 'billing_product_milestones', `
    SELECT date(occurred_at, 'unixepoch') AS day, event, COUNT(*) AS count
    FROM billing_product_milestones WHERE occurred_at >= unixepoch(?1) AND occurred_at < unixepoch(?2) GROUP BY day, event
  `, from, until)

  const daily = [...guide, ...free, ...paid].sort((a, b) => a.day.localeCompare(b.day) || a.event.localeCompare(b.event))
  const totals: Record<ProductEvent, number> = {
    self_host_guide_opened: 0,
    free_mailbox_activated: 0,
    paid_checkout_verified: 0,
    domain_dns_ready: 0,
  }
  for (const { event, count } of daily)
    totals[event] += count
  return { from, until, totals, daily }
}

if (import.meta.main) {
  const [, , from, until] = process.argv
  if (!from || !until || process.argv.length !== 4)
    throw new Error('Usage: bun scripts/report-product-activation.ts YYYY-MM-DD YYYY-MM-DD')
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(productActivationReport(from, until), null, 2))
}
