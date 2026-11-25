import { hostedDomainPattern, hostedOrigin } from '../Provisioning/address'
import type { DomainDnsSettings } from './domain-dns'
import { domainName } from './domain-dns'

export function hostedBillingConfig() {
  if (process.env.MAIL_HOSTED_BILLING_ENABLED !== 'true' || process.env.APP_ENV === 'production' || process.env.APP_ENV === 'prod'
    || !process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_'))
    return

  let url: URL
  try {
    url = new URL(process.env.APP_URL ?? '')
  }
  catch {
    return
  }
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)
  if (!(local || url.protocol === 'https:') || url.href !== url.origin + '/')
    return

  const database = process.env.MAIL_HOSTED_BILLING_DB
  const monthly = process.env.MAIL_HOSTED_BILLING_MONTHLY_PRICE
  const annual = process.env.MAIL_HOSTED_BILLING_ANNUAL_PRICE
  const portal = process.env.MAIL_HOSTED_BILLING_PORTAL
  const maxSeats = Number(process.env.MAIL_HOSTED_BILLING_MAX_SEATS)
  const graceSeconds = Number(process.env.MAIL_HOSTED_BILLING_GRACE_SECONDS ?? 0)
  const readOnlySeconds = Number(process.env.MAIL_HOSTED_BILLING_READ_ONLY_SECONDS ?? 0)
  if (!database || !monthly || !annual || !portal || monthly === annual
    || !/^price_[A-Za-z0-9]+$/.test(monthly) || !/^price_[A-Za-z0-9]+$/.test(annual)
    || !/^bpc_[A-Za-z0-9]+$/.test(portal) || !Number.isSafeInteger(maxSeats) || maxSeats < 1
    || !Number.isSafeInteger(graceSeconds) || graceSeconds < 0
    || !Number.isSafeInteger(readOnlySeconds) || readOnlySeconds < 0)
    return

  return {
    origin: url.origin,
    database,
    prices: { monthly, annual },
    maxSeats,
    graceSeconds,
    readOnlySeconds,
    portal,
    automaticTax: process.env.MAIL_HOSTED_BILLING_AUTOMATIC_TAX === 'true',
    promotions: process.env.MAIL_HOSTED_BILLING_PROMOTIONS === 'true',
  }
}

export type HostedBillingConfig = NonNullable<ReturnType<typeof hostedBillingConfig>>

export function hostedDomainSetupConfig(billing: HostedBillingConfig): DomainDnsSettings | undefined {
  if (process.env.MAIL_HOSTED_DOMAIN_SETUP_ENABLED !== 'true')
    return
  const mx = domainName(process.env.MAIL_HOSTED_DOMAIN_MX)
  const spfInclude = process.env.MAIL_HOSTED_DOMAIN_SPF_INCLUDE?.trim().toLowerCase().replace(/\.$/, '')
  const dkimSelector = process.env.MAIL_HOSTED_DOMAIN_DKIM_SELECTOR?.trim().toLowerCase()
  const extra = (process.env.MAIL_HOSTED_DOMAIN_RESERVED ?? '').split(',').filter(value => value.trim()).map(domainName)
  if (!mx || !spfInclude || spfInclude.length > 253 || !domainName(spfInclude.replace(/^_/, ''))
    || !dkimSelector || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(dkimSelector)
    || extra.some(value => !value))
    return
  const reserved = [mx, new URL(billing.origin).hostname, process.env.MAIL_FREE_SIGNUP_DOMAIN,
    process.env.MAIL_HOSTED_PAID_MAILBOX_DOMAIN, ...extra].map(domainName).filter((name): name is string => Boolean(name))
  return { mx, spfInclude, dkimSelector, reserved }
}

export function hostedPaidMailboxConfig() {
  if (process.env.MAIL_HOSTED_PAID_MAILBOXES_ENABLED !== 'true')
    return

  const domain = process.env.MAIL_HOSTED_PAID_MAILBOX_DOMAIN
  const inbox = hostedOrigin(process.env.MAIL_WEBMAIL_ORIGIN ?? '')
  const baseUrl = process.env.MAIL_PROVISIONING_URL
  const token = process.env.MAIL_PROVISIONING_TOKEN
  const quotaBytes = Number(process.env.MAIL_HOSTED_PAID_MAILBOX_QUOTA_BYTES)
  const dailyRecipients = Number(process.env.MAIL_HOSTED_PAID_MAILBOX_SEND_RECIPIENTS_PER_DAY)
  if (!domain || domain.length > 220 || !hostedDomainPattern.test(domain) || !baseUrl || !token || !/^[a-f0-9]{64}$/i.test(token)
    || !Number.isSafeInteger(quotaBytes) || quotaBytes < 1 || quotaBytes > 2 ** 40
    || !Number.isSafeInteger(dailyRecipients) || dailyRecipients < 1 || dailyRecipients > 1_000_000)
    return

  return { domain, baseUrl, token, quotaBytes, dailyRecipients, inbox }
}
