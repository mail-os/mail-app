import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const script = resolve(import.meta.dir, '../../scripts/report-product-activation.ts')
const windowStart = '2026-11-24'
const windowEnd = '2026-11-26'

function report(directory: string, sources: Record<string, string>) {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', script, windowStart, windowEnd], {
    cwd: directory,
    env: { TZ: 'America/Los_Angeles', ...sources },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const output = result.stdout.toString()
  expect(output).not.toContain(directory)
  return JSON.parse(output)
}

test('activation report distinguishes unconfigured, missing, and uninitialized sources', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mail-activation-sources-'))
  try {
    const missing = join(directory, 'missing.sqlite')
    const billing = join(directory, 'billing.sqlite')
    using db = new Database(billing)
    db.exec('CREATE TABLE billing_account (id TEXT PRIMARY KEY)')
    const output = report(directory, {
      MAIL_FREE_SIGNUP_DB: missing,
      MAIL_HOSTED_BILLING_DB: billing,
    })
    expect(output.sources).toEqual({
      self_host_guide_opened: 'unconfigured',
      free_mailbox_activated: 'missing_database',
      paid_checkout_verified: 'missing_table',
      domain_dns_ready: 'missing_table',
    })
    expect(output.totals).toEqual({ self_host_guide_opened: 0, free_mailbox_activated: 0, paid_checkout_verified: 0, domain_dns_ready: 0 })
    expect(output.daily).toEqual([])
    expect(existsSync(missing)).toBe(false)
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('activation report reads UTC counts and labels a queryable source with zero observations', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mail-activation-counts-'))
  try {
    const guide = join(directory, 'guide.sqlite')
    const signup = join(directory, 'signup.sqlite')
    const billing = join(directory, 'billing.sqlite')
    for (const [path, fixture] of [
      [guide, `CREATE TABLE guide_daily_opens (day TEXT PRIMARY KEY, count INTEGER);
        INSERT INTO guide_daily_opens VALUES ('2026-11-23', 30), ('2026-11-26', 40);`],
      [signup, `CREATE TABLE free_signup_activity (activated_at INTEGER);
        INSERT INTO free_signup_activity VALUES (unixepoch('2026-11-23 23:59:59')),
          (unixepoch('2026-11-24 00:00:00')), (unixepoch('2026-11-25 23:59:59')), (unixepoch('2026-11-26 00:00:00'));`],
      [billing, `CREATE TABLE billing_product_milestones (event TEXT, occurred_at INTEGER);
        INSERT INTO billing_product_milestones VALUES ('paid_checkout_verified', unixepoch('2026-11-24 00:00:00')),
          ('domain_dns_ready', unixepoch('2026-11-25 23:59:59')), ('domain_dns_ready', unixepoch('2026-11-26 00:00:00'));`],
    ] as const) {
      using db = new Database(path)
      db.exec(fixture)
    }
    const fixtures = [guide, signup, billing]
    const originals = fixtures.map(path => readFileSync(path))
    const output = report(directory, {
      MAIL_PRODUCT_METRICS_DB: guide,
      MAIL_FREE_SIGNUP_DB: signup,
      MAIL_HOSTED_BILLING_DB: billing,
    })
    expect(output.sources).toEqual({
      self_host_guide_opened: 'readable',
      free_mailbox_activated: 'readable',
      paid_checkout_verified: 'readable',
      domain_dns_ready: 'readable',
    })
    expect(output.totals).toEqual({ self_host_guide_opened: 0, free_mailbox_activated: 2, paid_checkout_verified: 1, domain_dns_ready: 1 })
    expect(output.daily).toEqual([
      { day: '2026-11-24', event: 'free_mailbox_activated', count: 1 },
      { day: '2026-11-24', event: 'paid_checkout_verified', count: 1 },
      { day: '2026-11-25', event: 'domain_dns_ready', count: 1 },
      { day: '2026-11-25', event: 'free_mailbox_activated', count: 1 },
    ])
    expect(fixtures.map(path => readFileSync(path))).toEqual(originals)
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('activation report keeps readable counts when other configured sources cannot be read', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mail-activation-unreadable-'))
  try {
    const guide = join(directory, 'guide.sqlite')
    const signup = join(directory, 'signup.sqlite')
    const billing = join(directory, 'billing.sqlite')
    {
      using db = new Database(guide)
      db.exec(`CREATE TABLE guide_daily_opens (day TEXT PRIMARY KEY, count INTEGER);
        INSERT INTO guide_daily_opens VALUES ('2026-11-24', 3);`)
    }
    const invalidDatabase = 'An incomplete copy of the signup database.'
    writeFileSync(signup, invalidDatabase)
    {
      using db = new Database(billing)
      db.exec('CREATE TABLE billing_product_milestones (event TEXT)')
    }
    const originalBilling = readFileSync(billing)
    const output = report(directory, {
      MAIL_PRODUCT_METRICS_DB: guide,
      MAIL_FREE_SIGNUP_DB: signup,
      MAIL_HOSTED_BILLING_DB: billing,
    })
    expect(output.sources).toEqual({
      self_host_guide_opened: 'readable',
      free_mailbox_activated: 'unreadable',
      paid_checkout_verified: 'unreadable',
      domain_dns_ready: 'unreadable',
    })
    expect(output.totals).toEqual({ self_host_guide_opened: 3, free_mailbox_activated: 0, paid_checkout_verified: 0, domain_dns_ready: 0 })
    expect(output.daily).toEqual([{ day: '2026-11-24', event: 'self_host_guide_opened', count: 3 }])
    expect(readFileSync(signup, 'utf8')).toBe(invalidDatabase)
    expect(readFileSync(billing)).toEqual(originalBilling)
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('activation report keeps private text and invalid aggregate rows out of its output', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mail-activation-invalid-values-'))
  try {
    const guide = join(directory, 'guide.sqlite')
    const signup = join(directory, 'signup.sqlite')
    const billing = join(directory, 'billing.sqlite')
    {
      using db = new Database(signup)
      db.exec(`CREATE TABLE free_signup_activity (activated_at INTEGER);
        INSERT INTO free_signup_activity VALUES (unixepoch('2026-11-24 12:00:00'));`)
    }
    {
      using db = new Database(billing)
      db.exec(`CREATE TABLE billing_product_milestones (event TEXT, occurred_at INTEGER);
        INSERT INTO billing_product_milestones VALUES ('private legacy event', unixepoch('2026-11-24 13:00:00'));`)
    }
    const sources = { MAIL_PRODUCT_METRICS_DB: guide, MAIL_FREE_SIGNUP_DB: signup, MAIL_HOSTED_BILLING_DB: billing }
    using db = new Database(guide)
    db.exec('CREATE TABLE guide_daily_opens (day TEXT PRIMARY KEY, count INTEGER NOT NULL)')
    for (const observations of [
      "('2026-11-24', 'private count')",
      "('2026-11-24 private day', 3)",
      "('2026-11-24', -1)",
      "('2026-11-24', 9007199254740991), ('2026-11-25', 1)",
    ]) {
      db.exec(`DELETE FROM guide_daily_opens; INSERT INTO guide_daily_opens VALUES ${observations}`)
      const before = Object.values(sources).map(filename => readFileSync(filename))
      const output = report(directory, sources)
      expect(output.sources).toEqual({
        self_host_guide_opened: 'unreadable',
        free_mailbox_activated: 'readable',
        paid_checkout_verified: 'unreadable',
        domain_dns_ready: 'unreadable',
      })
      expect(output.totals).toEqual({ self_host_guide_opened: 0, free_mailbox_activated: 1, paid_checkout_verified: 0, domain_dns_ready: 0 })
      expect(output.daily).toEqual([{ day: '2026-11-24', event: 'free_mailbox_activated', count: 1 }])
      expect(JSON.stringify(output)).not.toContain('private')
      expect(Object.values(sources).map(filename => readFileSync(filename))).toEqual(before)
    }
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
