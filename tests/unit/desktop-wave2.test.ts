import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkRecipientGuardrails,
  detectPhishingSignals,
  estimateReadingTimeMin,
} from '../../app/Desktop/html-blocks'
import { createMailDesktopAgent } from '../../app/Desktop/NativeAgent'
import {
  buildOAuthAuthorizeUrl,
  buildXoauth2Token,
  createPkcePair,
} from '../../app/Desktop/oauth'
import type { DesktopMailMessage } from '../../resources/native/desktop/mail-client'
import {
  bundleMessagesBySender,
  dateGroupLabel,
} from '../../resources/native/desktop/mail-client'
import { createShortcutRouter } from '../../resources/native/desktop/shortcuts'

describe('Wave 2: XOAUTH2 SASL & PKCE', () => {
  test('encodes RFC 7628 XOAUTH2 SASL token and builds PKCE S256 authorize URL', () => {
    const token = buildXoauth2Token('chris@gmail.com', 'ya29.test-token')
    const decoded = Buffer.from(token, 'base64').toString('utf8')
    expect(decoded).toBe('user=chris@gmail.com\x01auth=Bearer ya29.test-token\x01\x01')

    const pkce = createPkcePair()
    expect(pkce.verifier.length).toBeGreaterThanOrEqual(40)
    expect(pkce.challenge.length).toBeGreaterThanOrEqual(40)
    expect(pkce.challenge).not.toBe(pkce.verifier)

    const authUrl = buildOAuthAuthorizeUrl({
      provider: 'gmail',
      clientId: 'client-123',
      redirectUri: 'http://127.0.0.1:47911/oauth/callback',
      state: 'st-xyz',
      codeChallenge: pkce.challenge,
      loginHint: 'chris@gmail.com',
    })
    expect(authUrl).toContain('accounts.google.com')
    expect(authUrl).toContain('code_challenge_method=S256')
    expect(authUrl).toContain('login_hint=chris%40gmail.com')
  })
})

describe('Wave 2: Phishing Guard, Reading Time & External Recipient Guardrails', () => {
  test('flags brand impersonation, spoofed display name email, SPF/DKIM fail, and Reply-To mismatch', () => {
    const res = detectPhishingSignals({
      fromName: 'PayPal Security <support@paypal.com>',
      fromEmail: 'alerts@evil-billing-check.ru',
      rawHeaders: 'Reply-To: collector@phish-drop.xyz\r\nFrom: PayPal Security <alerts@evil-billing-check.ru>',
      authStatus: { spf: 'fail', dkim: 'fail', dmarc: 'fail' },
    })
    expect(res.suspicious).toBe(true)
    expect(res.reasons.some(r => r.toLowerCase().includes('paypal'))).toBe(true)
    expect(res.reasons.some(r => r.toLowerCase().includes('spf'))).toBe(true)
    expect(res.reasons.some(r => r.toLowerCase().includes('phish-drop.xyz'))).toBe(true)

    const legit = detectPhishingSignals({
      fromName: 'PayPal',
      fromEmail: 'service@paypal.com',
      authStatus: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
    })
    expect(legit.suspicious).toBe(false)
    expect(legit.reasons).toHaveLength(0)
  })

  test('computes reading time and flags external domains + large reply-all', () => {
    expect(estimateReadingTimeMin('Short note.')).toBe(0)
    expect(estimateReadingTimeMin('word '.repeat(120))).toBe(1)
    expect(estimateReadingTimeMin('word '.repeat(660))).toBe(3)

    const guard = checkRecipientGuardrails({
      senderEmail: 'chris@stacksjs.com',
      to: ['a@stacksjs.com', 'bob@external.io', 'carol@partner.co'],
      cc: ['d@stacksjs.com', 'e@stacksjs.com', 'f@stacksjs.com'],
      bcc: [],
    })
    expect(guard.externalDomains).toEqual(['external.io', 'partner.co'])
    expect(guard.totalRecipients).toBe(6)
    expect(guard.largeReplyAll).toBe(true)
  })
})

describe('Wave 2: NativeAgent Endpoints (Sweep, Backup, Deep Links, MCP, Outbox Retry, Catch-Up)', () => {
  test('supports sweep-sender, scheduled retry/to-draft, portable backup, deep-link, catch-up, and gated MCP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-wave2-test-'))
    const envPath = join(dir, 'mail-accounts.env')
    const dbPath = join(dir, 'cache.db')
    try {
      writeFileSync(envPath, 'WORK_EMAIL=chris@stacksjs.com\nWORK_PASSWORD=secret\nWORK_IMAP_HOST=imap.example.test\nWORK_SMTP_HOST=smtp.example.test\n')
      const agent = createMailDesktopAgent({
        dataDir: dir,
        envPath,
        dbPath,
        autoSyncOnBoot: false,
      })
      try {
        // Seed messages directly into agent.store under accountId 'work'
        const now = Date.now()
        agent.store.saveFullMessage('work', 'INBOX', 'inbox', {
          uid: 101,
          messageId: '<msg-101@example.test>',
          inReplyTo: '',
          references: '',
          threadKey: 'thread-101',
          subject: 'Action Required: Verify PayPal Account',
          fromName: 'PayPal Support',
          fromEmail: 'notice@fake-paypal-check.com',
          toList: ['chris@stacksjs.com'],
          ccList: [],
          date: new Date(now - 60_000).toISOString(),
          dateMs: now - 60_000,
          snippet: 'Please confirm your account immediately.',
          text: 'Please confirm your account immediately. '.repeat(35),
          html: '',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
          attachments: [],
          links: [],
          size: 4096,
          rawHeaders: 'From: PayPal Support <notice@fake-paypal-check.com>',
        })
        agent.store.saveFullMessage('work', 'INBOX', 'inbox', {
          uid: 102,
          messageId: '<msg-102@github.com>',
          inReplyTo: '',
          references: '',
          threadKey: 'thread-102',
          subject: 'PR #42 merged',
          fromName: 'GitHub',
          fromEmail: 'notifications@github.com',
          toList: ['chris@stacksjs.com'],
          ccList: [],
          date: new Date(now - 120_000).toISOString(),
          dateMs: now - 120_000,
          snippet: 'Your pull request was merged.',
          text: 'Your pull request was merged.',
          html: '',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
          attachments: [],
          links: [],
          size: 1024,
          rawHeaders: 'From: GitHub <notifications@github.com>',
        })
        agent.store.saveFullMessage('work', 'INBOX', 'inbox', {
          uid: 103,
          messageId: '<msg-103@github.com>',
          inReplyTo: '',
          references: '',
          threadKey: 'thread-103',
          subject: 'PR #43 commented',
          fromName: 'GitHub',
          fromEmail: 'notifications@github.com',
          toList: ['chris@stacksjs.com'],
          ccList: [],
          date: new Date(now - 180_000).toISOString(),
          dateMs: now - 180_000,
          snippet: 'New review comment.',
          text: 'New review comment.',
          html: '',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
          attachments: [],
          links: [],
          size: 1024,
          rawHeaders: 'From: GitHub <notifications@github.com>',
        })
        agent.store.saveSnippet({ name: 'Quick Thanks', shortcut: 'thx', body: 'Thanks {first_name}!' })
        agent.store.saveSearch('GitHub Unread', 'from:github.com is:unread')
        const sched = agent.store.queueScheduled({
          accountId: 'work',
          toText: 'team@stacksjs.com',
          ccText: '',
          bccText: '',
          subject: 'Weekly Update',
          body: 'Here is our weekly update.',
          sendAtMs: Date.now() + 3_600_000,
        })

        // 1. Message detail includes phishing alert + reading time
        const detailRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages/work/101?folder=INBOX'))
        expect(detailRes.status).toBe(200)
        const detailJson = await detailRes.json() as Record<string, any>
        expect(detailJson.phishing.suspicious).toBe(true)
        expect(detailJson.readingTimeMin).toBeGreaterThanOrEqual(1)

        // 2. Compose guardrails checks external domains + large reply-all
        const guardRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/compose/guardrails', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountId: 'work',
            to: 'a@external.org, b@external.org, c@external.org, d@external.org, e@external.org, f@external.org',
            subject: 'Check',
            text: 'See attached file.',
            attachmentCount: 0,
          }),
        }))
        const guardJson = await guardRes.json() as Record<string, any>
        expect(guardJson.forgottenAttachment).toBe(true)
        expect(guardJson.externalDomains).toContain('external.org')
        expect(guardJson.largeReplyAll).toBe(true)
        expect(guardJson.totalRecipients).toBe(6)

        // 3. Sweep all messages from GitHub
        const sweepRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages/sweep-sender', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ senderEmail: 'notifications@github.com', targetRole: 'archive' }),
        }))
        const sweepJson = await sweepRes.json() as Record<string, any>
        expect(sweepJson.ok).toBe(true)
        expect(sweepJson.swept).toBe(2)

        // 4. Scheduled retry + convert to editable draft
        const retryRes = await agent.handler(new Request(`http://127.0.0.1:47911/api/desktop/scheduled/${sched.id}/retry`, {
          method: 'POST',
        }))
        expect(retryRes.status).toBe(200)

        const toDraftRes = await agent.handler(new Request(`http://127.0.0.1:47911/api/desktop/scheduled/${sched.id}/to-draft`, {
          method: 'POST',
        }))
        const toDraftJson = await toDraftRes.json() as Record<string, any>
        expect(toDraftJson.ok).toBe(true)
        expect(toDraftJson.draft.subject).toBe('Weekly Update')
        expect(toDraftJson.scheduledCount).toBe(0)

        // 5. Portable setup export & import
        const exportRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/backup/export'))
        const exportJson = await exportRes.json() as Record<string, any>
        expect(exportJson.ok).toBe(true)
        expect(exportJson.backup.version).toBe(1)
        expect(exportJson.backup.snippets.length).toBeGreaterThanOrEqual(1)
        expect(exportJson.backup.savedSearches.length).toBeGreaterThanOrEqual(1)

        const importRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/backup/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ backup: exportJson.backup }),
        }))
        const importJson = await importRes.json() as Record<string, any>
        expect(importJson.ok).toBe(true)
        expect(importJson.importedSnippets).toBeGreaterThanOrEqual(1)

        // 6. Deep links: mailto: and mailos://
        const mailtoRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/deep-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'mailto:hello@stacksjs.com?subject=Hi&body=Test%20body' }),
        }))
        const mailtoJson = await mailtoRes.json() as Record<string, any>
        expect(mailtoJson.kind).toBe('compose')
        expect(mailtoJson.to).toBe('hello@stacksjs.com')
        expect(mailtoJson.subject).toBe('Hi')
        expect(mailtoJson.body).toBe('Test body')

        const threadRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/deep-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'mailos://thread/work/INBOX/101' }),
        }))
        const threadJson = await threadRes.json() as Record<string, any>
        expect(threadJson.kind).toBe('message')
        expect(threadJson.message.uid).toBe(101)

        // 7. Catch-Up Digest
        const catchUpRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/ai/catch-up'))
        const catchUpJson = await catchUpRes.json() as Record<string, any>
        expect(catchUpJson.ok).toBe(true)
        expect(catchUpJson.digest.headline.length).toBeGreaterThan(0)

        // 8. Local Mail MCP Server (opt-in disabled by default -> 403, enabled -> tools/list)
        const mcpOff = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        }))
        expect(mcpOff.status).toBe(403)

        const mcpOn = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/mcp/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        }))
        expect((await mcpOn.json() as any).enabled).toBe(true)

        const mcpList = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        }))
        expect(mcpList.status).toBe(200)
        const mcpListJson = await mcpList.json() as Record<string, any>
        const toolNames = (mcpListJson.result?.tools ?? []).map((t: any) => t.name)
        expect(toolNames).toContain('search_emails')
        expect(toolNames).toContain('create_draft')
        expect(toolNames).toContain('mail_home_briefing')
      }
      finally {
        agent.close()
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Wave 2: Client Helpers (Date Sections, Sender Bundles & Shortcuts V / Cmd+P)', () => {
  test('groups messages by Pinned / Today / Yesterday / This Week / Earlier and bundles by sender', () => {
    const now = Date.now()
    expect(dateGroupLabel(now - 999_999_999, true)).toBe('Pinned')
    expect(dateGroupLabel(now - 60_000, false)).toBe('Today')
    expect(dateGroupLabel(now - 86_400_000, false)).toBe('Yesterday')
    expect(dateGroupLabel(now - 3 * 86_400_000, false)).toBe('This Week')
    expect(dateGroupLabel(now - 20 * 86_400_000, false)).toBe('Earlier')

    const makeMsg = (uid: number, fromEmail: string, fromName: string, isRead: boolean): DesktopMailMessage => ({
      accountId: 'acc1',
      accountLabel: 'Work',
      accountEmail: 'me@work.test',
      accountColor: '#2563eb',
      folder: 'INBOX',
      role: 'inbox',
      uid,
      messageId: `<${uid}@test>`,
      inReplyTo: '',
      references: '',
      threadKey: `t-${uid}`,
      threadCount: 1,
      threadParticipants: [fromName],
      subject: `Msg ${uid}`,
      customTitle: null,
      threadNote: null,
      fromName,
      fromEmail,
      toList: ['me@work.test'],
      ccList: [],
      dateMs: now - uid * 1000,
      snippet: 'hi',
      bodyText: 'hi',
      bodyHtml: null,
      quotedText: '',
      blocks: [],
      isRead,
      isStarred: false,
      isPinned: false,
      isSetAside: false,
      isMuted: false,
      isVip: false,
      snoozedUntilMs: null,
      category: 'notification',
      hasAttachments: false,
      attachments: [],
      links: [],
      unsubscribe: null,
      otpCode: null,
      tracking: null,
      calendarInvite: null,
      trackersBlocked: [],
      safeImages: [],
      authStatus: null,
      rawHeaders: null,
    })

    const bundles = bundleMessagesBySender([
      makeMsg(1, 'notifications@github.com', 'GitHub', false),
      makeMsg(2, 'notifications@github.com', 'GitHub', true),
      makeMsg(3, 'billing@stripe.com', 'Stripe', false),
    ])
    expect(bundles).toHaveLength(2)
    expect(bundles[0]!.senderName).toBe('GitHub')
    expect(bundles[0]!.count).toBe(2)
    expect(bundles[0]!.unreadCount).toBe(1)

    const router = createShortcutRouter()
    expect(router.resolve({ key: 'v' }, { editingText: false, composeOpen: false, overlayOpen: false })).toBe('move-folder')
    expect(router.resolve({ key: 'p', metaKey: true }, { editingText: false, composeOpen: false, overlayOpen: false })).toBe('print-thread')
  })
})
