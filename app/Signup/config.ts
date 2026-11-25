import { hostedDomainPattern, hostedOrigin, hostedWebmailExchange } from '../Provisioning/address'
import { hostedPlanCatalog } from '../Provisioning/plans'

export function freeSignupConfig() {
  if (process.env.MAIL_FREE_SIGNUP_ENABLED !== 'true')
    return
  const domain = process.env.MAIL_FREE_SIGNUP_DOMAIN
  const origin = hostedOrigin(process.env.MAIL_FREE_SIGNUP_ORIGIN ?? '')
  const inbox = hostedOrigin(process.env.MAIL_WEBMAIL_ORIGIN ?? '')
  const baseUrl = process.env.MAIL_PROVISIONING_URL
  const token = process.env.MAIL_PROVISIONING_TOKEN
  const database = process.env.MAIL_FREE_SIGNUP_DB
  const allowance = hostedPlanCatalog().free
  if (!domain || domain.length > 220 || !hostedDomainPattern.test(domain) || !origin || !inbox || !baseUrl || !token || !database
    || !/^[a-f0-9]{64}$/i.test(token) || !allowance)
    return
  return { domain, origin, inbox, baseUrl, token, database, ...allowance, exchange: hostedWebmailExchange(origin, inbox) }
}

export type FreeSignupConfig = NonNullable<ReturnType<typeof freeSignupConfig>>
