import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  loadDiscoveredAccounts,
  parseMailAccountsEnv,
  toPublicAccount,
} from '../../app/Desktop/accounts'
import { classifyFolderRole, imapQuote, parseImapListLine } from '../../app/Desktop/imap-client'
import { MailCacheStore, parseSearchQuery } from '../../app/Desktop/mail-store'
import {
  buildPreviewFromImapBodyChunk,
  buildRfc5322Message,
  computeThreadKey,
  decodeMimeWords,
  extractAttachmentsFromRaw,
  extractSafeLinks,
  guessContentType,
  htmlToReadableText,
  normalizeThreadSubject,
  parseAddressList,
  parseAuthenticationResults,
  parseListUnsubscribe,
  parseMimeMessage,
  sanitizeDownloadFilename,
} from '../../app/Desktop/mime'
import { createMailDesktopAgent } from '../../app/Desktop/NativeAgent'
import { dotStuffSmtpBody } from '../../app/Desktop/smtp-client'
import { publicServiceStatus } from '../../app/Operations/status'

describe('Desktop mail account discovery & security', () => {
  test('parses custom IMAP/SMTP, Gmail/iCloud presets, and send-only identities from mail-accounts.env', () => {
    const sample = `
# Mail accounts fixture
STACKS_EMAIL=chris@stacksjs.com
STACKS_USERNAME=chris
STACKS_PASSWORD=super-secret-stacks-pass
STACKS_NAME="Chris Breuer"
STACKS_IMAP_HOST=mail.stacksjs.com
STACKS_IMAP_PORT=993
STACKS_SMTP_HOST=mail.stacksjs.com
STACKS_SMTP_PORT=465

GOOGLE_EMAIL=chrisbreuer93@gmail.com
GOOGLE_PROVIDER=gmail
GOOGLE_PASSWORD=abcd efgh ijkl mnop

ICLOUD_EMAIL=chrisbreuer93@icloud.com
ICLOUD_PROVIDER=icloud
ICLOUD_PASSWORD=wxyz-1234-abcd-5678

REVEAL_NOREPLY_USERNAME=no-reply@example.org
REVEAL_NOREPLY_PASSWORD=noreply-secret
REVEAL_NOREPLY_SMTP_HOST=mail.example.org
REVEAL_NOREPLY_SMTP_PORT=465
`
    const accounts = parseMailAccountsEnv(sample)
    expect(accounts).toHaveLength(4)

    const stacks = accounts.find(a => a.id === 'stacks')!
    expect(stacks.email).toBe('chris@stacksjs.com')
    expect(stacks.username).toBe('chris')
    expect(stacks.imapHost).toBe('mail.stacksjs.com')
    expect(stacks.smtpPort).toBe(465)
    expect(stacks.sendOnly).toBe(false)

    const gmail = accounts.find(a => a.id === 'google')!
    expect(gmail.provider).toBe('gmail')
    expect(gmail.imapHost).toBe('imap.gmail.com')
    expect(gmail.smtpHost).toBe('smtp.gmail.com')
    expect(gmail.password).toBe('abcdefghijklmnop')

    const icloud = accounts.find(a => a.id === 'icloud')!
    expect(icloud.provider).toBe('icloud')
    expect(icloud.imapHost).toBe('imap.mail.me.com')
    expect(icloud.smtpHost).toBe('smtp.mail.me.com')
    expect(icloud.smtpPort).toBe(587)
    expect(icloud.smtpSecure).toBe(false)

    const noreply = accounts.find(a => a.id === 'reveal-noreply')!
    expect(noreply.sendOnly).toBe(true)
    expect(noreply.imapHost).toBeUndefined()
    expect(noreply.smtpHost).toBe('mail.example.org')

    const sanitized = toPublicAccount(stacks)
    expect('password' in sanitized).toBe(false)
    expect(sanitized.hasPassword).toBe(true)
  })

  test('NativeAgent HTTP endpoints never leak passwords and support drafts, threads, search, and mark-all-read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-agent-test-'))
    try {
      const envPath = join(dir, 'mail-accounts.env')
      writeFileSync(envPath, [
        'WORK_EMAIL=alex@example.test',
        'WORK_USERNAME=alex',
        'WORK_PASSWORD=TOP_SECRET_NEVER_LEAK_123',
        'WORK_IMAP_HOST=imap.example.test',
        'WORK_SMTP_HOST=smtp.example.test',
      ].join('\n'))

      const discovered = loadDiscoveredAccounts({ envPath, dataDir: dir })
      expect(discovered).toHaveLength(1)

      const agent = createMailDesktopAgent({
        dataDir: dir,
        envPath,
        dbPath: join(dir, 'cache.db'),
        autoSyncOnBoot: false,
      })
      try {
        const threadKey = computeThreadKey({ subject: 'Release v0.1.0 is green', messageId: '<msg-42@example.test>' })
        agent.store.upsertSummaries('work', 'INBOX', 'inbox', [
          {
            uid: 42,
            flags: ['\\Flagged'],
            isRead: false,
            isStarred: true,
            size: 1024,
            subject: 'Release v0.1.0 is green',
            fromName: 'Build Bot',
            fromEmail: 'ci@example.test',
            toList: ['alex@example.test'],
            ccList: [],
            date: '2026-12-24T12:00:00.000Z',
            dateMs: Date.parse('2026-12-24T12:00:00.000Z'),
            messageId: '<msg-42@example.test>',
            inReplyTo: '',
            references: '',
            threadKey,
            snippet: 'All 4 CI checks passed.',
            hasAttachments: false,
          },
          {
            uid: 43,
            flags: [],
            isRead: false,
            isStarred: false,
            size: 800,
            subject: 'Re: Release v0.1.0 is green',
            fromName: 'Chris',
            fromEmail: 'chris@example.test',
            toList: ['alex@example.test'],
            ccList: [],
            date: '2026-12-24T12:05:00.000Z',
            dateMs: Date.parse('2026-12-24T12:05:00.000Z'),
            messageId: '<msg-43@example.test>',
            inReplyTo: '<msg-42@example.test>',
            references: '<msg-42@example.test>',
            threadKey,
            snippet: 'Shipping native macOS build next.',
            hasAttachments: true,
          },
        ])

        const healthRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/health'))
        const healthBody = await healthRes.text()
        expect(healthRes.status).toBe(200)
        expect(healthBody).not.toContain('TOP_SECRET_NEVER_LEAK_123')
        expect(JSON.parse(healthBody).totalUnread).toBe(2)

        const accRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/accounts'))
        const accBody = await accRes.text()
        expect(accRes.status).toBe(200)
        expect(accBody).not.toContain('TOP_SECRET_NEVER_LEAK_123')
        expect(JSON.parse(accBody).accounts[0].email).toBe('alex@example.test')

        // Structured search operators
        const attRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages?folder=inbox&q=from:chris%20has:attachment'))
        const attJson = await attRes.json() as { items: Array<{ uid: number, threadCount: number, snippet: string }> }
        expect(attJson.items).toHaveLength(1)
        expect(attJson.items[0]!.uid).toBe(43)
        expect(attJson.items[0]!.threadCount).toBe(2)
        expect(attJson.items[0]!.snippet).toBe('Shipping native macOS build next.')

        // Drafts CRUD
        const draftSave = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/drafts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'work', to: 'team@example.test', subject: 'Roadmap', body: 'Draft notes' }),
        }))
        const savedJson = await draftSave.json() as { ok: boolean, draft: { id: string }, draftCount: number }
        expect(savedJson.ok).toBe(true)
        expect(savedJson.draftCount).toBe(1)

        const draftList = await (await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/drafts'))).json() as { drafts: Array<{ id: string, subject: string }> }
        expect(draftList.drafts).toHaveLength(1)
        expect(draftList.drafts[0]!.subject).toBe('Roadmap')

        const draftDel = await agent.handler(new Request(`http://127.0.0.1:47911/api/desktop/drafts/${savedJson.draft.id}`, { method: 'DELETE' }))
        expect((await draftDel.json() as { draftCount: number }).draftCount).toBe(0)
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

describe('MIME, attachments, snippets, threads, search operators, and public /api/status', () => {
  test('decodes RFC 2047 headers, multipart HTML, safe links, attachments, and RFC 5322 round-trips', () => {
    expect(decodeMimeWords('=?UTF-8?B?SGVsbG8gV29ybGQ=?=')).toBe('Hello World')
    expect(decodeMimeWords('=?UTF-8?Q?Caf=C3=A9_Notes?=')).toBe('Café Notes')
    expect(normalizeThreadSubject('Re: Fwd: [2] Project Update')).toBe('[2] project update')
    expect(normalizeThreadSubject('Re: Re: Project Update')).toBe('project update')
    expect(sanitizeDownloadFilename('../../etc/passwd')).toBe('passwd')

    expect(parseAddressList('"Chris Breuer" <chris@stacksjs.com>, team@stacksjs.com')).toEqual([
      { name: 'Chris Breuer', address: 'chris@stacksjs.com' },
      { name: 'team@stacksjs.com', address: 'team@stacksjs.com' },
    ])

    const html = '<html><body><style>.x{color:red}</style><p>Hello <b>Chris</b></p><p>Visit <a href="https://mail.stacksjs.com">Mail</a> and <a href="javascript:alert(1)">Bad</a></p></body></html>'
    expect(htmlToReadableText(html)).toContain('Hello Chris')
    const links = extractSafeLinks('Check https://mail.stacksjs.com/plans too.', html)
    expect(links.every(l => l.url.startsWith('https://'))).toBe(true)
    expect(links.some(l => l.url.includes('javascript:'))).toBe(false)

    // Multipart message with real base64 attachment
    const rawWithAttachment = [
      'From: Alice <alice@example.test>',
      'To: chris@stacksjs.com',
      'Subject: Quarterly Report',
      'Date: Thu, 24 Dec 2026 12:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="BOUND123"',
      '',
      '--BOUND123',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Please see attached report.',
      '--BOUND123',
      'Content-Type: text/plain; name="report.txt"',
      'Content-Disposition: attachment; filename="report.txt"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('Revenue up 42%', 'utf8').toString('base64'),
      '--BOUND123--',
    ].join('\r\n')

    const parsedAtt = parseMimeMessage(rawWithAttachment)
    expect(parsedAtt.attachments).toHaveLength(1)
    expect(parsedAtt.attachments[0]!.filename).toBe('report.txt')
    expect(parsedAtt.rawHeaders).toContain('Subject: Quarterly Report')

    const extracted = extractAttachmentsFromRaw(rawWithAttachment)
    expect(extracted).toHaveLength(1)
    expect(extracted[0]!.content.toString('utf8')).toBe('Revenue up 42%')

    // Live IMAP snippet cleaner handles multipart & HTML preview chunks
    const preview = buildPreviewFromImapBodyChunk('--abc\r\nContent-Type: text/html\r\n\r\n<p>Hello <b>world</b> from Mail!</p>')
    expect(preview).toBe('Hello world from Mail!')

    const built = buildRfc5322Message({
      fromName: 'Chris Breuer',
      fromEmail: 'chris@stacksjs.com',
      to: ['friend@example.test'],
      cc: ['team@example.test'],
      subject: 'Hello from Craft Mail',
      text: 'Native desktop test message.',
    })
    const parsed = parseMimeMessage(built.raw)
    expect(parsed.subject).toBe('Hello from Craft Mail')
    expect(parsed.from.address).toBe('chris@stacksjs.com')
    expect(parsed.to[0]!.address).toBe('friend@example.test')
    expect(parsed.cc[0]!.address).toBe('team@example.test')
    expect(parsed.text).toBe('Native desktop test message.')
  })

  test('parses structured search operators, IMAP LIST lines, and SMTP dot-stuffing', () => {
    const parsed = parseSearchQuery('from:stripe is:unread has:attachment "monthly invoice" account:stacks')
    expect(parsed.from).toBe('stripe')
    expect(parsed.isUnread).toBe(true)
    expect(parsed.hasAttachment).toBe(true)
    expect(parsed.account).toBe('stacks')
    expect(parsed.terms).toEqual(['monthly invoice'])

    const gmailSent = parseImapListLine('* LIST (\\HasNoChildren \\Sent) "/" "[Gmail]/Sent Mail"')
    expect(gmailSent?.name).toBe('[Gmail]/Sent Mail')
    expect(gmailSent?.role).toBe('sent')

    const icloudTrash = parseImapListLine('* LIST (\\HasNoChildren) "/" "Deleted Messages"')
    expect(icloudTrash?.role).toBe('trash')
    expect(classifyFolderRole('INBOX', [])).toBe('inbox')
    expect(imapQuote('My "Folder"')).toBe('"My \\"Folder\\""')
    expect(dotStuffSmtpBody('Hello\n.leading dot\n..two dots')).toBe('Hello\r\n..leading dot\r\n...two dots')
  })

  test('MailCacheStore indexes threads, search operators, flags, and folder moves cleanly', () => {
    const store = new MailCacheStore(':memory:')
    try {
      store.saveFolders('stacks', [
        { name: 'INBOX', delimiter: '/', flags: [], role: 'inbox' },
        { name: 'Archive', delimiter: '/', flags: ['\\Archive'], role: 'archive' },
      ])
      expect(store.resolveFolderName('stacks', 'archive')).toBe('Archive')

      store.upsertSummaries('stacks', 'INBOX', 'inbox', [
        {
          uid: 1,
          flags: [],
          isRead: false,
          isStarred: false,
          size: 512,
          subject: 'Weekly Standup',
          fromName: 'Alex',
          fromEmail: 'alex@stacksjs.com',
          toList: ['chris@stacksjs.com'],
          ccList: [],
          date: '2026-12-24T10:00:00.000Z',
          dateMs: 1000,
          messageId: '<1@stacksjs.com>',
          inReplyTo: '',
          references: '',
          threadKey: 'sub:weekly standup',
          snippet: 'Notes for Monday standup',
          hasAttachments: false,
        },
        {
          uid: 2,
          flags: ['\\Seen', '\\Flagged'],
          isRead: true,
          isStarred: true,
          size: 768,
          subject: 'Invoice Receipt',
          fromName: 'Stripe',
          fromEmail: 'billing@stripe.com',
          toList: ['chris@stacksjs.com'],
          ccList: [],
          date: '2026-12-24T11:00:00.000Z',
          dateMs: 2000,
          messageId: '<2@stripe.com>',
          inReplyTo: '',
          references: '',
          threadKey: 'sub:invoice receipt',
          snippet: 'Your receipt is attached',
          hasAttachments: true,
        },
      ])

      expect(store.countsByAccount().stacks?.inboxUnread).toBe(1)
      expect(store.listMessages({ search: 'from:stripe has:attachment' })).toHaveLength(1)
      expect(store.listMessages({ search: 'is:unread' })).toHaveLength(1)
      expect(store.listMessages({ starredOnly: true })).toHaveLength(1)

      expect(store.markRoleRead('stacks', 'inbox')).toBe(1)
      expect(store.countsByAccount().stacks?.inboxUnread).toBe(0)

      store.moveCachedMessage('stacks', 'INBOX', 1, 'Archive', 'archive')
      expect(store.listMessages({ role: 'archive' })).toHaveLength(1)
      expect(store.listMessages({ role: 'inbox' })).toHaveLength(1)
    }
    finally {
      store.close()
    }
  })

  test('public /api/status returns safe capability metadata', async () => {
    const res = publicServiceStatus()
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.service).toBe('mail')
    expect(typeof body.version).toBe('string')
  })

  test('parses SPF/DKIM/DMARC auth results, List-Unsubscribe, and builds multipart outgoing attachments', () => {
    const auth = parseAuthenticationResults('mx.google.com; dkim=pass header.i=@stacksjs.com; spf=pass smtp.mailfrom=chris@stacksjs.com; dmarc=fail')
    expect(auth).toEqual({ spf: 'pass', dkim: 'pass', dmarc: 'fail' })

    const unsub = parseListUnsubscribe('<mailto:unsubscribe@news.example?subject=unsubscribe>, <https://news.example/unsub/123>')
    expect(unsub).toEqual({ url: 'https://news.example/unsub/123', mailto: 'unsubscribe@news.example' })
    expect(guessContentType('invoice.pdf')).toBe('application/pdf')

    const built = buildRfc5322Message({
      fromName: 'Chris Breuer',
      fromEmail: 'chris@stacksjs.com',
      to: ['team@stacksjs.com'],
      subject: 'Attached Spec',
      text: 'See attached PDF and notes.',
      attachments: [
        { filename: 'notes.txt', contentType: 'text/plain; charset=utf-8', content: Buffer.from('Hello attachment!', 'utf8') },
      ],
    })
    const parsed = parseMimeMessage(built.raw)
    expect(parsed.text).toBe('See attached PDF and notes.')
    expect(parsed.attachments).toHaveLength(1)
    expect(parsed.attachments[0]!.filename).toBe('notes.txt')
    const extracted = extractAttachmentsFromRaw(built.raw)
    expect(extracted[0]!.content.toString('utf8')).toBe('Hello attachment!')
  })

  test('supports Snooze, Scheduled Send, Signatures, Contacts autocomplete, and Batch updates via NativeAgent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-power-test-'))
    try {
      const envPath = join(dir, 'mail-accounts.env')
      writeFileSync(envPath, [
        'WORK_EMAIL=chris@stacksjs.com',
        'WORK_USERNAME=chris',
        'WORK_PASSWORD=secret-pass',
        'WORK_IMAP_HOST=mail.stacksjs.com',
        'WORK_SMTP_HOST=mail.stacksjs.com',
      ].join('\n'))

      const agent = createMailDesktopAgent({
        dataDir: dir,
        envPath,
        dbPath: join(dir, 'cache.db'),
        autoSyncOnBoot: false,
      })
      try {
        agent.store.upsertSummaries('work', 'INBOX', 'inbox', [
          {
            uid: 10,
            flags: [],
            isRead: false,
            isStarred: false,
            size: 512,
            subject: 'Follow up tomorrow',
            fromName: 'Taylor',
            fromEmail: 'taylor@example.test',
            toList: ['chris@stacksjs.com'],
            ccList: [],
            date: '2026-12-25T10:00:00.000Z',
            dateMs: 10_000,
            messageId: '<10@example.test>',
            inReplyTo: '',
            references: '',
            threadKey: 'sub:follow up tomorrow',
            snippet: 'Ping me tomorrow morning',
            hasAttachments: false,
          },
        ])

        // Contacts autocomplete
        const contactsRes = await (await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/contacts?q=tay'))).json() as { contacts: Array<{ email: string }> }
        expect(contactsRes.contacts).toHaveLength(1)
        expect(contactsRes.contacts[0]!.email).toBe('taylor@example.test')

        // Per-account signature
        const sigRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/account-prefs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'work', signature: 'Chris Breuer — Stacks' }),
        }))
        const sigJson = await sigRes.json() as { accounts: Array<{ signature: string }> }
        expect(sigJson.accounts[0]!.signature).toBe('Chris Breuer — Stacks')

        // Snooze hides from Inbox and shows in Snoozed until due
        const futureMs = Date.now() + 3_600_000
        const snoozeRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages/snooze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'work', folder: 'INBOX', uid: 10, untilMs: futureMs }),
        }))
        expect((await snoozeRes.json() as { snoozedCount: number }).snoozedCount).toBe(1)
        expect(agent.store.listMessages({ role: 'inbox' })).toHaveLength(0)
        expect(agent.store.listMessages({ role: 'snoozed' })).toHaveLength(1)

        // Wake due snoozed
        const woken = agent.store.wakeDueSnoozed(futureMs + 1000)
        expect(woken).toHaveLength(1)
        expect(agent.store.listMessages({ role: 'inbox' })).toHaveLength(1)

        // Scheduled send queue + cancel
        const schedRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/scheduled', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountId: 'work',
            to: 'taylor@example.test',
            subject: 'Scheduled note',
            text: 'Sending later!',
            sendAtMs: Date.now() + 7_200_000,
          }),
        }))
        const schedJson = await schedRes.json() as { ok: boolean, item: { id: string }, scheduledCount: number }
        expect(schedJson.ok).toBe(true)
        expect(schedJson.scheduledCount).toBe(1)

        const delSched = await agent.handler(new Request(`http://127.0.0.1:47911/api/desktop/scheduled/${schedJson.item.id}`, { method: 'DELETE' }))
        expect((await delSched.json() as { scheduledCount: number }).scheduledCount).toBe(0)

        // Batch markRead
        const batchRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'markRead',
            items: [{ accountId: 'work', folder: 'INBOX', uid: 10 }],
          }),
        }))
        expect((await batchRes.json() as { count: number }).count).toBe(1)
        expect(agent.store.getMessage('work', 'INBOX', 10)?.isRead).toBe(true)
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
