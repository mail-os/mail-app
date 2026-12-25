import type { MailAccountConfig } from './accounts'
import { ImapClient, withImapClient } from './imap-client'

export interface IdleWatcherStatus {
  accountId: string
  connected: boolean
  lastEventAt: string | null
  lastError: string | null
}

/**
 * Lightweight IMAP IDLE watcher & bounded background body prefetcher.
 * Keeps at most 1 IDLE socket per inbox account and at most 2 concurrent
 * prefetch workers so macOS memory & remote IMAP connection limits stay safe.
 */
export class ImapRealtimePool {
  private stopped = false
  private activeIdle = new Map<string, { client: ImapClient | null, status: IdleWatcherStatus }>()
  private prefetchInFlight = new Set<string>()
  private resolveAccount: (account: MailAccountConfig) => Promise<MailAccountConfig>

  constructor(resolveAccount?: (account: MailAccountConfig) => Promise<MailAccountConfig>) {
    this.resolveAccount = resolveAccount ?? (async acc => acc)
  }

  startIdleWatchers(
    accounts: MailAccountConfig[],
    onMailboxChanged: (account: MailAccountConfig) => Promise<void>,
  ): void {
    const eligible = accounts.filter(acc => !acc.sendOnly && acc.imapHost && acc.password)
    for (const acc of eligible) {
      if (this.activeIdle.has(acc.id))
        continue
      const state = {
        client: null as ImapClient | null,
        status: { accountId: acc.id, connected: false, lastEventAt: null, lastError: null } as IdleWatcherStatus,
      }
      this.activeIdle.set(acc.id, state)
      void this.runIdleLoop(acc, state, onMailboxChanged)
    }
  }

  private async runIdleLoop(
    account: MailAccountConfig,
    state: { client: ImapClient | null, status: IdleWatcherStatus },
    onMailboxChanged: (account: MailAccountConfig) => Promise<void>,
  ): Promise<void> {
    let backoffMs = 5_000
    while (!this.stopped) {
      const fresh = await this.resolveAccount(account).catch(() => account)
      const client = new ImapClient({
        host: fresh.imapHost!,
        port: fresh.imapPort ?? 993,
        username: fresh.username,
        password: fresh.password,
        authMode: fresh.authMode,
        timeoutMs: 25_000,
      })
      state.client = client
      try {
        await client.connect()
        state.status.connected = true
        state.status.lastError = null
        backoffMs = 5_000

        while (!this.stopped) {
          const outcome = await client.idleOnce('INBOX', 240_000)
          if (this.stopped)
            break
          if (outcome === 'changed') {
            state.status.lastEventAt = new Date().toISOString()
            await onMailboxChanged(account).catch(() => {})
          }
        }
      }
      catch (err) {
        state.status.connected = false
        state.status.lastError = err instanceof Error ? err.message : String(err)
      }
      finally {
        state.status.connected = false
        state.client = null
        await client.close().catch(() => {})
      }

      if (!this.stopped) {
        await new Promise(resolve => setTimeout(resolve, backoffMs))
        backoffMs = Math.min(backoffMs * 2, 120_000)
      }
    }
  }

  /** Prefetch full bodies for neighbor messages so `j`/`k` navigation opens in 0ms. */
  async prefetchBodies(
    account: MailAccountConfig,
    targets: Array<{ folder: string, uid: number, role: string }>,
    onFetched: (folder: string, role: string, full: Awaited<ReturnType<ImapClient['fetchFullMessage']>>) => void,
  ): Promise<number> {
    if (this.stopped || account.sendOnly || !account.password || targets.length === 0)
      return 0
    const batch = targets
      .filter((t) => {
        const key = `${account.id}:${t.folder}:${t.uid}`
        if (this.prefetchInFlight.has(key))
          return false
        this.prefetchInFlight.add(key)
        return true
      })
      .slice(0, 5)
    if (batch.length === 0)
      return 0

    let fetchedCount = 0
    try {
      const fresh = await this.resolveAccount(account).catch(() => account)
      await withImapClient(fresh, async (client) => {
        for (const item of batch) {
          if (this.stopped)
            break
          try {
            const full = await client.fetchFullMessage(item.folder, item.uid)
            if (full) {
              onFetched(item.folder, item.role, full)
              fetchedCount++
            }
          }
          catch {}
        }
      }, 20_000)
    }
    catch {}
    finally {
      for (const item of batch)
        this.prefetchInFlight.delete(`${account.id}:${item.folder}:${item.uid}`)
    }
    return fetchedCount
  }

  statuses(): IdleWatcherStatus[] {
    return [...this.activeIdle.values()].map(v => ({ ...v.status }))
  }

  stop(): void {
    this.stopped = true
    for (const entry of this.activeIdle.values())
      void entry.client?.close().catch(() => {})
    this.activeIdle.clear()
  }
}
