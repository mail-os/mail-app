import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeImapModifiedUtf7, parseImapListLine } from '../../app/Desktop/imap-client'
import { ImapRealtimePool } from '../../app/Desktop/imap-pool'
import { createMailDesktopAgent } from '../../app/Desktop/NativeAgent'

describe('Wave 5: MUTF-7 Folders, Scheduled/Outbox fromAlias, OAuth XSS Escape & Universal Refresh', () => {
  test('decodes RFC 3501 Modified UTF-7 international folder names while preserving raw IMAP wire name', () => {
    expect(decodeImapModifiedUtf7('Factures &- Re&AOc-us')).toBe('Factures & Reçus')
    expect(decodeImapModifiedUtf7('B&APw-ro')).toBe('Büro')
    expect(decodeImapModifiedUtf7('&ZeVnLIqe-')).toBe('日本語')
    expect(decodeImapModifiedUtf7('INBOX')).toBe('INBOX')

    const parsed = parseImapListLine('* LIST (\\HasNoChildren) "/" "Factures &- Re&AOc-us"')
    expect(parsed).not.toBeNull()
    expect(parsed!.name).toBe('Factures &- Re&AOc-us')
    expect(parsed!.displayName).toBe('Factures & Reçus')
  })

  test('preserves fromAlias through Scheduled Send, to-draft, and escapes OAuth callback errors against XSS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-wave5-test-'))
    const envPath = join(dir, 'mail-accounts.env')
    const dbPath = join(dir, 'cache.db')
    try {
      writeFileSync(envPath, 'WORK_EMAIL=chris@stacksjs.com\nWORK_PASSWORD=secret\nWORK_IMAP_HOST=imap.example.test\nWORK_SMTP_HOST=smtp.example.test\n')
      const agent = createMailDesktopAgent({ dataDir: dir, envPath, dbPath, autoSyncOnBoot: false })
      try {
        // 1. Custom MUTF-7 folder surfaces decoded displayName via /api/desktop/folders
        agent.store.saveFolders('work', [
          { name: 'B&APw-ro', delimiter: '/', flags: [], role: 'other' },
        ])
        const foldersRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/folders?account=work'))
        const foldersJson = await foldersRes.json() as { folders: Array<{ name: string, displayName: string }> }
        expect(foldersJson.folders[0]!.name).toBe('B&APw-ro')
        expect(foldersJson.folders[0]!.displayName).toBe('Büro')

        // 2. Scheduled Send persists fromAlias and carries it to Draft on edit
        const schedRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/scheduled', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountId: 'work',
            fromAlias: 'founder@stacksjs.com',
            to: 'investor@example.test',
            subject: 'Q1 Update',
            text: 'Sending from my alias.',
            sendAtMs: Date.now() + 3600_000,
          }),
        }))
        const schedJson = await schedRes.json() as { item: { id: string, fromAlias: string } }
        expect(schedJson.item.fromAlias).toBe('founder@stacksjs.com')

        const toDraftRes = await agent.handler(new Request(`http://127.0.0.1:47911/api/desktop/scheduled/${schedJson.item.id}/to-draft`, {
          method: 'POST',
        }))
        const toDraftJson = await toDraftRes.json() as { draft: { fromAlias: string } }
        expect(toDraftJson.draft.fromAlias).toBe('founder@stacksjs.com')

        // 3. OAuth callback escapes reflected query error payloads (no raw <script>)
        const startRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/oauth/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: 'gmail', clientId: 'cid-123', openBrowser: false }),
        }))
        const { state } = await startRes.json() as { state: string }
        const xssCb = await agent.handler(new Request(`http://127.0.0.1:47911/api/desktop/oauth/callback?state=${encodeURIComponent(state)}&error=${encodeURIComponent('<script>alert(1)</script>')}`))
        expect(xssCb.status).toBe(400)
        const html = await xssCb.text()
        expect(html).not.toContain('<script>')
        expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      }
      finally {
        agent.close()
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('ImapRealtimePool invokes injected OAuth account refresher before prefetching', async () => {
    let refreshedCalled = false
    const pool = new ImapRealtimePool(async (acc) => {
      refreshedCalled = true
      return { ...acc, password: 'refreshed-token' }
    })
    // Trigger prefetch with unreachable host; resolver should still run before connection attempt
    await pool.prefetchBodies(
      {
        id: 'oauth-1',
        prefix: 'OAUTH',
        label: 'Gmail',
        name: 'Chris',
        email: 'chris@gmail.com',
        username: 'chris@gmail.com',
        password: 'stale-token',
        authMode: 'xoauth2',
        provider: 'gmail',
        imapHost: '127.0.0.1',
        imapPort: 1,
        sendOnly: false,
        color: '#d93025',
        source: 'local',
      },
      [{ folder: 'INBOX', uid: 1, role: 'inbox' }],
      () => {},
    )
    pool.stop()
    expect(refreshedCalled).toBe(true)
  })
})
