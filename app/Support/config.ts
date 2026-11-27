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
    support: publicHttpsLink(process.env.MAIL_HOSTED_SUPPORT_URL) || (hostedSupportProject() ? '/help/contact' : undefined),
    privacy: publicHttpsLink(process.env.MAIL_HOSTED_PRIVACY_URL),
    terms: publicHttpsLink(process.env.MAIL_HOSTED_TERMS_URL),
  }
}

export function hostedSupportProject() {
  if (process.env.MAIL_HOSTED_SUPPORT_INTAKE_ENABLED !== 'true' || process.env.SUPPORTHQ_ENABLED !== 'true')
    return
  const project = process.env.SUPPORTHQ_PROJECT_ID?.trim()
  if (!project || !/^[a-z0-9_-]{1,128}$/i.test(project))
    return
  try {
    const endpoint = new URL(process.env.SUPPORTHQ_URL || 'https://hq.support')
    const loopback = (process.env.APP_ENV === 'test' || process.env.APP_ENV === 'development')
      && endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
    if ((!loopback && endpoint.protocol !== 'https:') || endpoint.href !== endpoint.origin + '/')
      return
    return { project, endpoint: endpoint.origin, loaderUrl: endpoint.origin + '/support.js' }
  }
  catch {}
}
