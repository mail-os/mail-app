function publicHttpsLink(value: string | undefined): string | undefined {
  const link = value?.trim()
  if (!link || !/^https:\/\//i.test(link))
    return

  try {
    const url = new URL(link)
    if (!url.username && !url.password)
      return url.href
  }
  catch {}
}

export function hostedHelpLinks() {
  return {
    support: publicHttpsLink(process.env.MAIL_HOSTED_SUPPORT_URL),
    privacy: publicHttpsLink(process.env.MAIL_HOSTED_PRIVACY_URL),
    terms: publicHttpsLink(process.env.MAIL_HOSTED_TERMS_URL),
  }
}
