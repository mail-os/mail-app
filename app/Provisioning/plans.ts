interface MailboxAllowance {
  quotaBytes: number
  dailyRecipients: number
}

function mailboxAllowance(quota: string | undefined, recipients: string | undefined): MailboxAllowance | undefined {
  const quotaBytes = Number(quota)
  const dailyRecipients = Number(recipients)
  if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1 || quotaBytes > 2 ** 40
    || !Number.isSafeInteger(dailyRecipients) || dailyRecipients < 1 || dailyRecipients > 1_000_000)
    return
  return { quotaBytes, dailyRecipients }
}

export function hostedPlanCatalog() {
  const maxSeats = Number(process.env.MAIL_HOSTED_BILLING_MAX_SEATS)
  return {
    free: mailboxAllowance(process.env.MAIL_FREE_SIGNUP_QUOTA_BYTES, process.env.MAIL_FREE_SIGNUP_SEND_RECIPIENTS_PER_DAY),
    paid: {
      mailbox: mailboxAllowance(process.env.MAIL_HOSTED_PAID_MAILBOX_QUOTA_BYTES, process.env.MAIL_HOSTED_PAID_MAILBOX_SEND_RECIPIENTS_PER_DAY),
      maxSeats: Number.isSafeInteger(maxSeats) && maxSeats >= 1 ? maxSeats : undefined,
    },
  }
}

export function mailboxLimitsText({ quotaBytes, dailyRecipients }: MailboxAllowance): string {
  const units = [[2 ** 30, 'GiB'], [2 ** 20, 'MiB'], [2 ** 10, 'KiB']] as const
  const unit = units.find(([bytes]) => quotaBytes % bytes === 0)
  const storage = unit ? `${(quotaBytes / unit[0]).toLocaleString('en-US')} ${unit[1]}` : `${quotaBytes.toLocaleString('en-US')} bytes`
  const recipients = dailyRecipients === 1 ? 'recipient' : 'recipients'
  return `${storage} of mailbox storage and ${dailyRecipients.toLocaleString('en-US')} ${recipients} per day across sent messages. The sending allowance resets at midnight UTC.`
}
