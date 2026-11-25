import { hostedDomainPattern, hostedOrigin, hostedWebmailExchange } from '../Provisioning/address'

export function freeSignupConfig() {
  if (process.env.MAIL_FREE_SIGNUP_ENABLED !== 'true')
    return
  const domain = process.env.MAIL_FREE_SIGNUP_DOMAIN
  const origin = hostedOrigin(process.env.MAIL_FREE_SIGNUP_ORIGIN ?? '')
  const inbox = hostedOrigin(process.env.MAIL_WEBMAIL_ORIGIN ?? '')
  const baseUrl = process.env.MAIL_PROVISIONING_URL
  const token = process.env.MAIL_PROVISIONING_TOKEN
  const database = process.env.MAIL_FREE_SIGNUP_DB
  const quota = Number(process.env.MAIL_FREE_SIGNUP_QUOTA_BYTES)
  const dailyRecipients = Number(process.env.MAIL_FREE_SIGNUP_SEND_RECIPIENTS_PER_DAY)
  if (!domain || domain.length > 220 || !hostedDomainPattern.test(domain) || !origin || !inbox || !baseUrl || !token || !database
    || !/^[a-f0-9]{64}$/i.test(token) || !Number.isSafeInteger(quota) || quota < 1 || quota > 2 ** 40
    || !Number.isSafeInteger(dailyRecipients) || dailyRecipients < 1 || dailyRecipients > 1_000_000)
    return
  return { domain, origin, inbox, baseUrl, token, database, quota, dailyRecipients, exchange: hostedWebmailExchange(origin, inbox) }
}

export type FreeSignupConfig = NonNullable<ReturnType<typeof freeSignupConfig>>

export function freeMailboxLimits(config: FreeSignupConfig): string {
  const units = [[2 ** 30, 'GiB'], [2 ** 20, 'MiB'], [2 ** 10, 'KiB']] as const
  const unit = units.find(([bytes]) => config.quota % bytes === 0)
  const storage = unit ? `${(config.quota / unit[0]).toLocaleString('en-US')} ${unit[1]}` : `${config.quota.toLocaleString('en-US')} bytes`
  const recipients = config.dailyRecipients === 1 ? 'recipient' : 'recipients'
  return `${storage} of mailbox storage and ${config.dailyRecipients.toLocaleString('en-US')} ${recipients} per day across sent messages. The sending allowance resets at midnight UTC.`
}
