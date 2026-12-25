import { hostedBillingConfig, hostedDomainSetupConfig } from '../Billing/config'
import { freeSignupConfig } from '../Signup/config'
import pkg from '../../package.json'

/**
 * Public, cache-safe service capability status for the Mail web app and native
 * Craft desktop client. Never exposes secrets, database paths, or operator checks.
 */
export function publicServiceStatus(): Response {
  const billing = hostedBillingConfig()
  const signup = freeSignupConfig()
  return Response.json(
    {
      ok: true,
      service: 'mail',
      version: typeof pkg.version === 'string' ? pkg.version : '0.1.0',
      signupEnabled: Boolean(signup),
      billingEnabled: Boolean(billing),
      domainsEnabled: Boolean(billing && hostedDomainSetupConfig(billing)),
    },
    {
      status: 200,
      headers: {
        'Cache-Control': 'public, max-age=30',
      },
    },
  )
}
