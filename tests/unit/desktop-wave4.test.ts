import { describe, expect, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  loadDiscoveredAccounts,
  saveLocalAccount,
  updateAccountOAuthToken,
} from '../../app/Desktop/accounts'
import { suggestOptimalSendTime } from '../../app/Desktop/html-blocks'
import { createMailDesktopAgent } from '../../app/Desktop/NativeAgent'
import { extractEmailFromIdToken } from '../../app/Desktop/oauth'

describe('Wave 4: OAuth2 Keychain Persistence, Token Refresh & JWT ID Token Parsing', () => {
  test('seals OAuth2 access & refresh tokens without plaintext leaks and supports token rotation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-oauth-test-'))
    const prevDisable = process.env.MAIL_DISABLE_KEYCHAIN
    process.env.MAIL_DISABLE_KEYCHAIN = '1'
    try {
      const saved = saveLocalAccount(dir, {
        email: 'oauth.user@gmail.com',
        provider: 'gmail',
        password: 'ya29.initial-access-token',
        authMode: 'xoauth2',
        oauthClientId: 'google-client-id-123',
        oauthRefreshToken: '1//0g-super-secret-refresh-token',
        oauthExpiresAtMs: Date.now() + 3600_000,
      })

      const rawDisk = readFileSync(join(dir, 'accounts.json'), 'utf8')
      expect(rawDisk).not.toContain('ya29.initial-access-token')
      expect(rawDisk).not.toContain('1//0g-super-secret-refresh-token')
      expect(rawDisk).toContain('"authMode": "xoauth2"')

      const loaded = loadDiscoveredAccounts({ envPath: join(dir, 'none.env'), dataDir: dir })
      expect(loaded).toHaveLength(1)
      expect(loaded[0]!.authMode).toBe('xoauth2')
      expect(loaded[0]!.password).toBe('ya29.initial-access-token')
      expect(loaded[0]!.oauthRefreshToken).toBe('1//0g-super-secret-refresh-token')

      // Rotate access + refresh token
      const rotated = updateAccountOAuthToken(dir, saved.id, {
        accessToken: 'ya29.rotated-access-token',
        refreshToken: '1//0g-rotated-refresh-token',
        expiresAtMs: Date.now() + 7200_000,
      })
      expect(rotated).toBe(true)

      const reloaded = loadDiscoveredAccounts({ envPath: join(dir, 'none.env'), dataDir: dir })
      expect(reloaded[0]!.password).toBe('ya29.rotated-access-token')
      expect(reloaded[0]!.oauthRefreshToken).toBe('1//0g-rotated-refresh-token')
    }
    finally {
      if (prevDisable === undefined)
        delete process.env.MAIL_DISABLE_KEYCHAIN
      else
        process.env.MAIL_DISABLE_KEYCHAIN = prevDisable
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('extracts email from OIDC JWT id_token and schedules weekend emails to Monday 8:30 AM', () => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({ email: 'chris@gmail.com', sub: '123' })).toString('base64url')
    expect(extractEmailFromIdToken(`${header}.${payload}.sig`)).toBe('chris@gmail.com')

    // Saturday Dec 26, 2026 at 11:00 AM -> should suggest Monday Dec 28, 2026 at 8:30 AM
    const saturday = new Date(2026, 11, 26, 11, 0, 0)
    const hint = suggestOptimalSendTime(saturday.getTime())
    expect(hint).not.toBeNull()
    const target = new Date(hint!.sendAtMs)
    expect(target.getDay()).toBe(1) // Monday
    expect(target.getHours()).toBe(8)
    expect(target.getMinutes()).toBe(30)
  })
})

describe('Wave 4: Draft Attachments/Aliases, OAuth Routes & Proactive Auto-Drafts', () => {
  test('persists draft attachments & alias, runs OAuth start/connect, and surfaces cached proactive auto-drafts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-wave4-test-'))
    const envPath = join(dir, 'mail-accounts.env')
    const dbPath = join(dir, 'cache.db')
    const prevDisable = process.env.MAIL_DISABLE_KEYCHAIN
    process.env.MAIL_DISABLE_KEYCHAIN = '1'
    try {
      writeFileSync(envPath, 'WORK_EMAIL=chris@stacksjs.com\nWORK_PASSWORD=secret\nWORK_IMAP_HOST=imap.example.test\nWORK_SMTP_HOST=smtp.example.test\n')
      const agent = createMailDesktopAgent({ dataDir: dir, envPath, dbPath, autoSyncOnBoot: false })
      try {
        // 1. Draft round-trip preserves fromAlias and attachmentPaths
        const saveDraftRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/drafts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountId: 'work',
            fromAlias: 'founder@stacksjs.com',
            to: 'partner@example.test',
            subject: 'Signed Contract',
            body: 'Attached is the signed PDF.',
            attachmentPaths: ['/tmp/contract.pdf', '/tmp/appendix.png'],
          }),
        }))
        const savedDraft = (await saveDraftRes.json() as { draft: { fromAlias: string, attachmentPaths: string[] } }).draft
        expect(savedDraft.fromAlias).toBe('founder@stacksjs.com')
        expect(savedDraft.attachmentPaths).toEqual(['/tmp/contract.pdf', '/tmp/appendix.png'])

        const listDraftsRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/drafts'))
        const listed = (await listDraftsRes.json() as { drafts: Array<{ fromAlias: string, attachmentPaths: string[] }> }).drafts
        expect(listed[0]!.fromAlias).toBe('founder@stacksjs.com')
        expect(listed[0]!.attachmentPaths).toEqual(['/tmp/contract.pdf', '/tmp/appendix.png'])

        // 2. Scheduled email -> Edit as Draft preserves attachments
        const sched = agent.store.queueScheduled({
          accountId: 'work',
          toText: 'client@example.test',
          subject: 'Deck',
          body: 'Slides attached.',
          attachmentPaths: ['/tmp/deck.pdf'],
          sendAtMs: Date.now() + 3600_000,
        })
        const toDraftRes = await agent.handler(new Request(`http://127.0.0.1:47911/api/desktop/scheduled/${sched.id}/to-draft`, {
          method: 'POST',
        }))
        const toDraftJson = await toDraftRes.json() as { draft: { attachmentPaths: string[] } }
        expect(toDraftJson.draft.attachmentPaths).toEqual(['/tmp/deck.pdf'])

        // 3. OAuth PKCE start + invalid callback guard + direct connect
        const startRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/oauth/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'gmail',
            clientId: 'desktop-client-xyz',
            emailHint: 'chris@gmail.com',
            openBrowser: false,
          }),
        }))
        const startJson = await startRes.json() as { ok: boolean, authorizeUrl: string, state: string }
        expect(startJson.ok).toBe(true)
        expect(startJson.authorizeUrl).toContain('accounts.google.com')
        expect(startJson.authorizeUrl).toContain('code_challenge_method=S256')

        const badCb = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/oauth/callback?state=invalid&code=abc'))
        expect(badCb.status).toBe(400)

        const connectRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/oauth/connect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'outlook',
            email: 'chris@outlook.com',
            accessToken: 'eyJ.mock-outlook-token',
            refreshToken: 'refresh-mock-token',
            clientId: 'ms-client-id',
          }),
        }))
        const connectJson = await connectRes.json() as { ok: boolean, account: { authMode: string, email: string } }
        expect(connectJson.ok).toBe(true)
        expect(connectJson.account.authMode).toBe('xoauth2')
        expect(connectJson.account.email).toBe('chris@outlook.com')

        // 4. Proactive Auto-Drafts returns 0 when toggle is off, and detail surfaces cached autoDraft
        const offRun = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/ai/proactive-drafts/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 2 }),
        }))
        expect((await offRun.json() as { drafted: number }).drafted).toBe(0)

        agent.store.saveFullMessage('work', 'INBOX', 'inbox', {
          uid: 401,
          messageId: '<m-401@partner.test>',
          inReplyTo: '',
          references: '',
          threadKey: 'thread-401',
          subject: 'Lunch tomorrow?',
          fromName: 'Alex',
          fromEmail: 'alex@partner.test',
          toList: ['chris@stacksjs.com'],
          ccList: [],
          date: new Date().toISOString(),
          dateMs: Date.now(),
          snippet: 'Free at 12:30?',
          text: 'Hey Chris, are you free for lunch tomorrow at 12:30?',
          html: '',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
          attachments: [],
          links: [],
          size: 512,
          rawHeaders: '',
        })
        agent.store.saveThreadAiCache({
          threadKey: 'thread-401',
          latestUid: 401,
          autoDraft: 'Hey Alex - 12:30 tomorrow works great! See you there.',
        })
        const detailRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages/work/401?folder=INBOX'))
        const detailJson = await detailRes.json() as { ai: { autoDraft: string } }
        expect(detailJson.ai.autoDraft).toContain('12:30 tomorrow works great')
      }
      finally {
        agent.close()
      }
    }
    finally {
      if (prevDisable === undefined)
        delete process.env.MAIL_DISABLE_KEYCHAIN
      else
        process.env.MAIL_DISABLE_KEYCHAIN = prevDisable
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
