import { stripe } from '@stacksjs/payments'
import { migrateAuthTables } from '@stacksjs/database'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let databaseReady: Promise<void> | undefined

export function prepareBillingAccounts(): Promise<void> {
  return databaseReady ??= prepareAccountSchema()
}

async function prepareAccountSchema(): Promise<void> {
  // The pinned migrations helper locates its SQLite snapshot relative to the
  // app directory. Use the live fixture connection and the auth migrator.
  const databases = await db.unsafe('PRAGMA database_list').execute() as Array<{ name: string, file: string }>
  const opened = databases.find(entry => entry.name === 'main')?.file
  const expected = Bun.env.DB_DATABASE_PATH
  if (!opened || !expected || realpathSync(opened) !== realpathSync(expected))
    throw new Error(`Expected the disposable Stacks authentication database at ${expected}, opened ${opened}.`)

  const schema = await Bun.file(new URL('../../database/migrations/0000000044-create-users-table.sql', import.meta.url)).text()
  await db.unsafe(schema).execute()
  await db.unsafe('ALTER TABLE users ADD COLUMN uuid TEXT').execute()
  const result = await migrateAuthTables()
  if (!result.success)
    throw new Error(result.error ?? 'Could not prepare test authentication tables.')
}

export function billingFixture(origin: string, fetch: (request: Request) => Response | Promise<Response>, extraEnv: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'mail-billing-test-'))
  const path = join(directory, 'billing.sqlite')
  const env = {
    APP_URL: origin,
    MAIL_HOSTED_BILLING_ENABLED: 'true',
    MAIL_HOSTED_BILLING_DB: path,
    MAIL_HOSTED_BILLING_MONTHLY_PRICE: 'price_month',
    MAIL_HOSTED_BILLING_ANNUAL_PRICE: 'price_year',
    MAIL_HOSTED_BILLING_PORTAL: 'bpc_mail',
    MAIL_HOSTED_BILLING_MAX_SEATS: '20',
    ...extraEnv,
  }
  const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)

  const fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })

  // Keep the installed Stripe SDK and its request serialization. Route its
  // transport to the loopback fixture so the test cannot touch Stripe.
  const sdk = (stripe.customers as unknown as {
    _stripe: {
      getApiField: (key: string) => unknown
      _setApiField: (key: string, value: unknown) => void
    }
  })._stripe
  const sdkFields = { host: '127.0.0.1', port: fixture.port, protocol: 'http', maxNetworkRetries: 0 }
  const previousSdk = Object.fromEntries(Object.keys(sdkFields).map(key => [key, sdk.getApiField(key)]))
  for (const [key, value] of Object.entries(sdkFields))
    sdk._setApiField(key, value)

  return {
    path,
    close() {
      fixture.stop(true)
      for (const [key, value] of Object.entries(previousSdk))
        sdk._setApiField(key, value)
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined)
          delete process.env[key]
        else
          process.env[key] = value
      }
      rmSync(directory, { recursive: true, force: true })
    },
  }
}
