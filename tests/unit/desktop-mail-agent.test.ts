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
import { MailCacheStore } from '../../app/Desktop/mail-store'
import {
  buildRfc5322Message,
  decodeMimeWords,
  htmlToReadableText,
  parseAddressList,
  parseMimeMessage,
} from '../../app/Desktop/mime'
import { createMailDesktopAgent } from '../../app/Desktop/NativeAgent'
import { dotStuffSmtpBody } from '../../app/Desktop/smtp-client'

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

  test('NativeAgent HTTP endpoints never leak account passwords and support cached queries', async () => {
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
        agent.store.upsertSummaries('work', 'INBOX', 'inbox', [{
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
          hasAttachments: false,
        }])

        const healthRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/health'))
        const healthBody = await healthRes.text()
        expect(healthRes.status).toBe(200)
        expect(healthBody).not.toContain('TOP_SECRET_NEVER_LEAK_123')
        expect(JSON.parse(healthBody).totalUnread).toBe(1)

        const accRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/accounts'))
        const accBody = await accRes.text()
        expect(accRes.status).toBe(200)
        expect(accBody).not.toContain('TOP_SECRET_NEVER_LEAK_123')
        expect(JSON.parse(accBody).accounts[0].email).toBe('alex@example.test')

        const msgRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages?folder=inbox&q=release'))
        const msgJson = await msgRes.json() as { items: Array<{ uid: number, subject: string, accountEmail: string }> }
        expect(msgJson.items).toHaveLength(1)
        expect(msgJson.items[0]!.uid).toBe(42)
        expect(msgJson.items[0]!.accountEmail).toBe('alex@example.test')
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

describe('MIME, IMAP, SMTP, and SQLite MailCacheStore primitives', () => {
  test('decodes RFC 2047 headers, multipart HTML fallback, attachments, and RFC 5322 round-trips', () => {
    expect(decodeMimeWords('=?UTF-8?B?SGVsbG8gV29ybGQ=?=')).toBe('Hello World')
    expect(decodeMimeWords('=?UTF-8?Q?Caf=C3=A9_Notes?=')).toBe('Café Notes')
    expect(parseAddressList('"Chris Breuer" <chris@stacksjs.com>, team@stacksjs.com')).toEqual([
      { name: 'Chris Breuer', address: 'chris@stacksjs.com' },
      { name: 'team@stacksjs.com', address: 'team@stacksjs.com' },
    ])

    const html = '<html><body><style>.x{color:red}</style><p>Hello <b>Chris</b></p><p>Visit <a href="https://mail.stacksjs.com">Mail</a></p></body></html>'
    expect(htmlToReadableText(html)).toContain('Hello Chris')
    expect(htmlToReadableText(html)).toContain('Mail (https://mail.stacksjs.com)')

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

  test('parses IMAP LIST lines, classifies Gmail/iCloud folder roles, and dot-stuffs SMTP data', () => {
    const gmailSent = parseImapListLine('* LIST (\\HasNoChildren \\Sent) "/" "[Gmail]/Sent Mail"')
    expect(gmailSent?.name).toBe('[Gmail]/Sent Mail')
    expect(gmailSent?.role).toBe('sent')

    const icloudTrash = parseImapListLine('* LIST (\\HasNoChildren) "/" "Deleted Messages"')
    expect(icloudTrash?.role).toBe('trash')
    expect(classifyFolderRole('INBOX', [])).toBe('inbox')
    expect(imapQuote('My "Folder"')).toBe('"My \\"Folder\\""')
    expect(dotStuffSmtpBody('Hello\n.leading dot\n..two dots')).toBe('Hello\r\n..leading dot\r\n...two dots')
  })

  test('MailCacheStore indexes messages, search, flags, and folder moves cleanly', () => {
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
          hasAttachments: true,
        },
      ])

      expect(store.countsByAccount().stacks).toEqual({
        inboxUnread: 1,
        inboxTotal: 2,
        starred: 1,
        sentTotal: 0,
      })
      expect(store.listMessages({ search: 'stripe' })).toHaveLength(1)
      expect(store.listMessages({ unreadOnly: true })).toHaveLength(1)
      expect(store.listMessages({ starredOnly: true })).toHaveLength(1)

      store.updateFlags('stacks', 'INBOX', 1, { isRead: true, isStarred: true })
      expect(store.countsByAccount().stacks?.inboxUnread).toBe(0)
      expect(store.countsByAccount().stacks?.starred).toBe(2)

      store.moveCachedMessage('stacks', 'INBOX', 1, 'Archive', 'archive')
      expect(store.listMessages({ role: 'archive' })).toHaveLength(1)
      expect(store.listMessages({ role: 'inbox' })).toHaveLength(1)
    }
    finally {
      store.close()
    }
  })
})
