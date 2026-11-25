export interface MailboxAccessWindow {
  service_until: number
  read_until: number
}

export interface ObservedMailbox {
  mailbox: string
  revision: number
  enabled: boolean
  quota_bytes: number
  send_recipients_per_day: number
  access_window?: MailboxAccessWindow
  retired?: true
}

export interface NativeRetirementReceipt {
  version: number
  id: string
  domain: string
  inventory_sha256: string
  operator: string
  retired_at: number
  mailbox_count: number
}

interface MailboxAccessChange {
  mailbox: string
  actor: string
  operation_id: string
  revision: number
  access_window: MailboxAccessWindow
}

export interface HostedTeamResult {
  team: { id: string, name: string, domain: string } | null
  created: boolean
  can_invite: boolean
}

export interface HostedMailboxInvitation {
  team: string
  owner: string
  owner_actor: string
}

interface ProvisioningClient {
  status: () => Promise<{ version: number, domain: string }>
  domain?: (name: string) => Promise<{ name: string, configured: boolean }>
  retirement?: (id: string) => Promise<NativeRetirementReceipt>
  mailbox: (mailbox: string, actor: string) => Promise<ObservedMailbox>
  mailboxActivity?: (mailbox: string, actor: string) => Promise<{ first_sent_at: number | null, first_received_at: number | null }>
  apply: (change: ObservedMailbox & {
    actor: string
    operation_id: string
    initial_recovery: string
    initial_password: string
    team_invitation?: HostedMailboxInvitation
  }) => Promise<ObservedMailbox>
  applyAccess?: (change: MailboxAccessChange) => Promise<ObservedMailbox>
  webmailSignIn?: (mailbox: string, actor: string) => Promise<{ proof: string, expires_at: number }>
  webmailSignInWithPassword?: (mailbox: string, actor: string, password: string) => Promise<{ proof: string, expires_at: number }>
  team?: (mailbox: string, actor: string) => Promise<HostedTeamResult>
  createTeam?: (change: { mailbox: string, actor: string, name: string }) => Promise<HostedTeamResult>
}

export interface ProvisioningConfig {
  baseUrl: string
  token: string
  domain: string
}

export async function loadProvisioningClient(config: ProvisioningConfig): Promise<ProvisioningClient> {
  // Before the SDK release, local and staging checks can load the built candidate.
  const candidate = process.env.APP_ENV !== 'production' && process.env.APP_ENV !== 'prod'
    && process.env.MAIL_PROVISIONING_SDK_CANDIDATE
  const sdk = candidate ? await import(candidate) : await import('@stacksjs/mail')
  const create = Reflect.get(sdk, 'createMailProvisioningClient')
  if (typeof create !== 'function')
    throw new Error('The installed Mail SDK does not support hosted provisioning.')
  const client = create({ baseUrl: config.baseUrl, token: config.token }) as ProvisioningClient
  const version = await client.status()
  if (version.version !== 1 || version.domain !== config.domain)
    throw new Error('The hosted domain and provisioning API version must match.')
  return client
}

export function provisioningErrorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}
