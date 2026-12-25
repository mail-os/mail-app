import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveLocalAccount } from '../../app/Desktop/accounts'
import {
  buildCalendarRsvpIcs,
  computeAvailableSlots,
  findInviteConflicts,
  parseCalendarInvite,
  parseNaturalDate,
} from '../../app/Desktop/calendar-ics'
import { classifyMessageCategory } from '../../app/Desktop/classifier'
import {
  buildRichNativeBody,
  checkForgottenAttachment,
  detectTrackingPixels,
  extractOtpCode,
  extractPackageTracking,
  inspectAttachmentSafety,
  scanOutgoingTextForSecrets,
  splitQuotedReply,
} from '../../app/Desktop/html-blocks'
import { parseSearchQuery } from '../../app/Desktop/mail-store'
import { buildRfc5322Message, markdownToEmailHtml, parseMimeMessage } from '../../app/Desktop/mime'
import { createMailDesktopAgent } from '../../app/Desktop/NativeAgent'
import { buildMailPermalink, buildTaskAppUrl, expandSnippetVariables } from '../../resources/native/desktop/mail-client'
import { createShortcutRouter } from '../../resources/native/desktop/shortcuts'
import { createUndoStack } from '../../resources/native/desktop/undo-stack'

describe('Security hardening: loopback CORS, Keychain/sealed storage, secret-leak & magic-byte guards', () => {
  test('blocks cross-origin browser requests and never emits wildcard CORS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-sec-test-'))
    try {
      const agent = createMailDesktopAgent({ dataDir: dir, envPath: join(dir, 'none.env'), dbPath: join(dir, 'c.db'), autoSyncOnBoot: false })
      try {
        const evil = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/accounts', {
          headers: { Origin: 'https://evil.example' },
        }))
        expect(evil.status).toBe(403)
        expect(evil.headers.get('access-control-allow-origin')).toBeNull()

        const ok = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/health', {
          headers: { Origin: 'http://127.0.0.1:47911' },
        }))
        expect(ok.status).toBe(200)
        expect(ok.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:47911')
      }
      finally {
        agent.close()
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('never writes plaintext passwords to accounts.json and detects outbound secret leaks & spoofed attachments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-keychain-test-'))
    const prevDisable = process.env.MAIL_DISABLE_KEYCHAIN
    process.env.MAIL_DISABLE_KEYCHAIN = '1'
    try {
      saveLocalAccount(dir, {
        email: 'secure@example.test',
        password: 'MY_SUPER_SECRET_PASSWORD_999',
        imapHost: 'imap.example.test',
        smtpHost: 'smtp.example.test',
      })
      const rawDisk = readFileSync(join(dir, 'accounts.json'), 'utf8')
      expect(rawDisk).not.toContain('MY_SUPER_SECRET_PASSWORD_999')
      expect(rawDisk).toContain('sealed:v2:')
    }
    finally {
      if (prevDisable === undefined)
        delete process.env.MAIL_DISABLE_KEYCHAIN
      else
        process.env.MAIL_DISABLE_KEYCHAIN = prevDisable
      rmSync(dir, { recursive: true, force: true })
    }

    const leaks = scanOutgoingTextForSecrets('Here is my token ghp_1234567890abcdefghijklmnop and AKIAIOSFODNN7EXAMPLE')
    expect(leaks.length).toBeGreaterThanOrEqual(2)
    expect(checkForgottenAttachment('Please see attached invoice for Q4.', 0)).toBe(true)
    expect(checkForgottenAttachment('Please see attached invoice for Q4.', 1)).toBe(false)
    expect(checkForgottenAttachment('> Please see attached\nThanks!', 0)).toBe(false)

    const fakePng = new TextEncoder().encode('<html><script>alert(1)</script></html>')
    const safety = inspectAttachmentSafety('photo.png', fakePng)
    expect(safety.safe).toBe(false)
    expect(safety.warning).toContain('polyglot')
  })
})

describe('Zero-WebKit Rich HTML-to-Blocks, Tracker Blocker, OTP & Package Tracking', () => {
  test('strips Superhuman/HubSpot tracking pixels, splits quotes, extracts OTP, tracking, and native blocks', () => {
    const html = `
      <div>
        <img src="https://r.superhuman.com/abc/pixel.gif" width="1" height="1" />
        <img src="https://track.hubspot.com/o/123" width="1" height="1" />
        <img src="https://cdn.example.com/banner.png" alt="Hero" width="600" height="200" />
        <a href="https://app.example.com/verify">Verify Email</a>
      </div>
    `
    const { trackers, safeImages } = detectTrackingPixels(html)
    expect(trackers).toContain('Superhuman Read Receipt')
    expect(trackers).toContain('HubSpot Open Tracker')
    expect(safeImages).toHaveLength(1)
    expect(safeImages[0]!.url).toBe('https://cdn.example.com/banner.png')

    expect(extractOtpCode('Your login verification code', 'Enter code: 482910 to sign in.')).toBe('482910')
    expect(extractPackageTracking('Your UPS package 1Z999AA10123456784 is on the way!')?.carrier).toBe('UPS')

    const split = splitQuotedReply('Sounds great!\n\nOn Thu, Dec 24, 2026, Alex wrote:\n> Can we meet Friday?')
    expect(split.mainText).toBe('Sounds great!')
    expect(split.quotedText).toContain('Can we meet Friday?')

    const rich = buildRichNativeBody({
      subject: 'Your receipt',
      text: '# Order Confirmed\n\nOrder: #8842\nTotal: $49.00\n\n- Fast shipping\n- Free returns\n\nOn Wed, Alex wrote:\n> old text',
      html,
    })
    expect(rich.blocks.some(b => b.type === 'heading')).toBe(true)
    expect(rich.blocks.some(b => b.type === 'table')).toBe(true)
    expect(rich.blocks.some(b => b.type === 'list')).toBe(true)
    expect(rich.blocks.some(b => b.type === 'cta' && b.label === 'Verify Email')).toBe(true)
    expect(rich.trackersBlocked.length).toBe(2)
  })

  test('builds multipart/alternative HTML + plain text with RFC 8058 List-Unsubscribe parsing', () => {
    const html = markdownToEmailHtml('# Launch\n\nShipped **v0.2** with `FTS5`.\n\n- Fast\n- Private')
    expect(html).toContain('<strong>v0.2</strong>')
    expect(html).toContain('<ul')

    const built = buildRfc5322Message({
      fromName: 'Chris',
      fromEmail: 'chris@stacksjs.com',
      to: ['alex@example.test'],
      subject: 'Update',
      text: 'Hello **world**',
      html,
    })
    expect(built.raw).toContain('multipart/alternative')
    const parsed = parseMimeMessage(built.raw)
    expect(parsed.text).toBe('Hello **world**')
    expect(parsed.html).toContain('<strong>v0.2</strong>')
  })
})

describe('Smart Classifier, Splits, Gatekeeper, Conversation Dedup, FTS5, Follow-ups, Snippets & Calendar', () => {
  test('classifies people, notifications, newsletters, receipts, and calendar invites deterministically', () => {
    expect(classifyMessageCategory({ fromEmail: 'alex@company.com', fromName: 'Alex', subject: 'Coffee tomorrow?', snippet: 'Free at 3?' })).toBe('people')
    expect(classifyMessageCategory({ fromEmail: 'notifications@github.com', fromName: 'GitHub', subject: '[mail-app] PR #12', snippet: 'Merged' })).toBe('notification')
    expect(classifyMessageCategory({ fromEmail: 'writer@substack.com', fromName: 'Newsletter', subject: 'Weekly Dispatch', snippet: 'Read online', hasUnsubscribe: true })).toBe('newsletter')
    expect(classifyMessageCategory({ fromEmail: 'billing@stripe.com', fromName: 'Stripe', subject: 'Your receipt from Mail OS', snippet: '$29 paid' })).toBe('receipt')
    expect(classifyMessageCategory({ fromEmail: 'cal@example.com', fromName: 'Alex', subject: 'Invitation: Design Sync', snippet: 'Zoom link', hasCalendar: true })).toBe('calendar')
  })

  test('parses natural dates, ICS invites, conflicts, RSVP replies, and free slots', () => {
    const base = new Date(2026, 11, 25, 10, 0, 0, 0)
    expect(parseNaturalDate('in 3 hours', base)!.getHours()).toBe(13)
    expect(parseNaturalDate('tomorrow 9:30am', base)!.getMinutes()).toBe(30)
    expect(parseNaturalDate('next tue 2pm', base)!.getDay()).toBe(2)

    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'METHOD:REQUEST',
      'BEGIN:VEVENT',
      'UID:sync-1@example.com',
      'DTSTART:20261229T170000Z',
      'DTEND:20261229T180000Z',
      'SUMMARY:Product Sync',
      'LOCATION:https://meet.google.com/abc-defg-hij',
      'ORGANIZER;CN="Sam":mailto:sam@example.com',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')
    const invite = parseCalendarInvite(ics)!
    expect(invite.summary).toBe('Product Sync')
    expect(invite.meetingUrl).toBe('https://meet.google.com/abc-defg-hij')

    const rsvp = buildCalendarRsvpIcs(invite, 'chris@stacksjs.com', 'Chris', 'ACCEPTED')
    expect(rsvp).toContain('METHOD:REPLY')
    expect(rsvp).toContain('PARTSTAT=ACCEPTED')

    const overlapping = { ...invite, uid: 'sync-2@example.com', summary: 'Overlapping Call' }
    expect(findInviteConflicts(invite, [overlapping])).toHaveLength(1)
    expect(computeAvailableSlots([invite], new Date(2026, 11, 28, 8, 0, 0), 3).length).toBeGreaterThan(0)
  })

  test('NativeAgent supports Splits, Gatekeeper, conversation deduplication, Pin/Set Aside, Thread Notes, Follow-ups auto-resolve, Contact Profile, and Ask AI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-spark-superhuman-'))
    try {
      const envPath = join(dir, 'mail-accounts.env')
      writeFileSync(envPath, 'WORK_EMAIL=me@example.test\nWORK_PASSWORD=secret\nWORK_IMAP_HOST=imap.example.test\nWORK_SMTP_HOST=smtp.example.test\n')
      const agent = createMailDesktopAgent({ dataDir: dir, envPath, dbPath: join(dir, 'cache.db'), autoSyncOnBoot: false })
      try {
        // Seed 2 messages in one thread + 1 newsletter + 1 receipt
        agent.store.upsertSummaries('work', 'INBOX', 'inbox', [
          {
            uid: 10,
            flags: [],
            isRead: true,
            isStarred: false,
            size: 500,
            subject: 'Q1 Launch Plan',
            fromName: 'Maya',
            fromEmail: 'maya@partner.com',
            toList: ['me@example.test'],
            ccList: [],
            date: '2026-12-24T10:00:00Z',
            dateMs: 1000,
            messageId: '<10@partner.com>',
            inReplyTo: '',
            references: '',
            threadKey: 'sub:q1 launch plan',
            snippet: 'Initial draft attached.',
            hasAttachments: false,
          },
          {
            uid: 11,
            flags: [],
            isRead: false,
            isStarred: false,
            size: 600,
            subject: 'Re: Q1 Launch Plan',
            fromName: 'Devon',
            fromEmail: 'devon@partner.com',
            toList: ['me@example.test'],
            ccList: [],
            date: '2026-12-24T11:00:00Z',
            dateMs: 2000,
            messageId: '<11@partner.com>',
            inReplyTo: '<10@partner.com>',
            references: '<10@partner.com>',
            threadKey: 'sub:q1 launch plan',
            snippet: 'Can we ship Tuesday?',
            hasAttachments: false,
          },
          {
            uid: 12,
            flags: [],
            isRead: false,
            isStarred: false,
            size: 900,
            subject: 'Weekly Tech Digest',
            fromName: 'Substack Weekly',
            fromEmail: 'digest@substack.com',
            toList: ['me@example.test'],
            ccList: [],
            date: '2026-12-24T12:00:00Z',
            dateMs: 3000,
            messageId: '<12@substack.com>',
            inReplyTo: '',
            references: '',
            threadKey: 'sub:weekly tech digest',
            snippet: 'Top 5 stories this week',
            hasAttachments: false,
          },
        ])

        // Conversation deduplication collapses uid 10 & 11 into 1 thread row in Important split!
        const impRes = await (await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages?folder=inbox&split=important'))).json() as { items: Array<{ uid: number, threadCount: number, threadParticipants: string[] }> }
        expect(impRes.items).toHaveLength(1)
        expect(impRes.items[0]!.uid).toBe(11)
        expect(impRes.items[0]!.threadCount).toBe(2)
        expect(impRes.items[0]!.threadParticipants).toContain('Maya')

        // Newsletters split isolates the Substack issue
        const newsRes = await (await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages?folder=inbox&split=newsletters'))).json() as { items: Array<{ uid: number }> }
        expect(newsRes.items).toHaveLength(1)
        expect(newsRes.items[0]!.uid).toBe(12)

        // Pin, Set Aside, Thread Rename + Private Note
        await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages/pin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'work', folder: 'INBOX', uid: 11, pinned: true }),
        }))
        await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages/set-aside', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'work', folder: 'INBOX', uid: 11, aside: true }),
        }))
        await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages/thread-meta', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'work', threadKey: 'sub:q1 launch plan', customTitle: 'Q1 Launch (Final)', note: 'Confirm pricing first' }),
        }))
        const updated = agent.store.getMessage('work', 'INBOX', 11)!
        expect(updated.isPinned).toBe(true)
        expect(updated.isSetAside).toBe(true)
        expect(updated.customTitle).toBe('Q1 Launch (Final)')
        expect(updated.threadNote).toBe('Confirm pricing first')

        // Follow-up reminder auto-resolves when a reply arrives on the same threadKey
        agent.store.createFollowUp({
          accountId: 'work',
          threadKey: 'sub:followup-test',
          subject: 'Proposal',
          recipientEmail: 'client@example.com',
          remindAtMs: Date.now() + 86_400_000,
        })
        expect(agent.store.listFollowUps()).toHaveLength(1)
        agent.store.upsertSummaries('work', 'INBOX', 'inbox', [{
          uid: 99,
          flags: [],
          isRead: false,
          isStarred: false,
          size: 300,
          subject: 'Re: Proposal',
          fromName: 'Client',
          fromEmail: 'client@example.com',
          toList: ['me@example.test'],
          ccList: [],
          date: '2026-12-25T10:00:00Z',
          dateMs: 5000,
          messageId: '<99@example.com>',
          inReplyTo: '',
          references: '',
          threadKey: 'sub:followup-test',
          snippet: 'Approved!',
          hasAttachments: false,
        }], { pruneMissing: false })
        expect(agent.store.listFollowUps()).toHaveLength(0)

        // Contact profile & private notes
        await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/contacts/note', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'maya@partner.com', note: 'Prefers Tuesday mornings' }),
        }))
        const prof = await (await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/contacts/profile?email=maya@partner.com'))).json() as { profile: { note: string, messageCount: number } }
        expect(prof.profile.note).toBe('Prefers Tuesday mornings')
        expect(prof.profile.messageCount).toBe(1)

        // Expanded search operators & FTS5
        const op = parseSearchQuery('from:maya -from:spam has:pdf category:receipt before:2026-12-31 is:pinned')
        expect(op.from).toBe('maya')
        expect(op.excludeFrom).toEqual(['spam'])
        expect(op.hasPdf).toBe(true)
        expect(op.category).toBe('receipt')
        expect(op.isPinned).toBe(true)
        expect(op.beforeMs).toBeGreaterThan(0)

        // Diagnostics & Mail Home Briefing
        const diag = await (await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/diagnostics'))).json() as { store: { ftsEnabled: boolean, totalMessages: number } }
        expect(diag.store.ftsEnabled).toBe(true)
        expect(diag.store.totalMessages).toBeGreaterThanOrEqual(4)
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

describe('Keyboard shortcut router, Global Undo stack, Snippets & Task Permalinks', () => {
  test('routes single-key shortcuts, g-chords, modifier overrides, coaching tips, and LIFO Undo', async () => {
    const router = createShortcutRouter()
    expect(router.resolve({ key: 'e' }, { editingText: false, composeOpen: false, overlayOpen: false })).toBe('archive')
    expect(router.resolve({ key: 'e' }, { editingText: true, composeOpen: false, overlayOpen: false })).toBeNull()
    expect(router.resolve({ key: 'k', metaKey: true }, { editingText: true, composeOpen: false, overlayOpen: false })).toBe('palette')
    expect(router.resolve({ key: 'k', metaKey: true, shiftKey: true }, { editingText: true, composeOpen: false, overlayOpen: false })).toBe('ask-ai')
    expect(router.resolve({ key: 'Enter', metaKey: true, shiftKey: true }, { editingText: true, composeOpen: true, overlayOpen: false })).toBe('send-and-archive')
    expect(router.resolve({ key: 'g' }, { editingText: false, composeOpen: false, overlayOpen: false })).toBeNull()
    expect(router.resolve({ key: 'f' }, { editingText: false, composeOpen: false, overlayOpen: false })).toBe('go-feed')

    expect(router.coachSuffix('E', true)).toBe(' (Tip: press E)')
    expect(router.coachSuffix('E', false)).toBe('')
    expect(router.coachSuffix('E', true)).toBe('') // retired after keyboard use!

    const undo = createUndoStack()
    const log: string[] = []
    undo.push('Archive', () => { log.push('unarchive') })
    undo.push('Pin', () => { log.push('unpin') })
    expect(await undo.popAndRun()).toBe('Pin')
    expect(await undo.popAndRun()).toBe('Archive')
    expect(log).toEqual(['unpin', 'unarchive'])

    const expanded = expandSnippetVariables('Hi {first_name} at {company}, best {my_name}', { firstName: 'Alex', company: 'Stacks', myName: 'Chris' })
    expect(expanded).toBe('Hi Alex at Stacks, best Chris')
    expect(buildMailPermalink({ accountId: 'work', folder: 'INBOX', uid: 7, messageId: '<7@test>' })).toContain('mailos://thread/work/INBOX/')
    expect(buildTaskAppUrl('linear', {
      accountId: 'work',
      folder: 'INBOX',
      uid: 7,
      subject: 'Ship v0.2',
      customTitle: null,
      fromName: 'Alex',
      fromEmail: 'alex@test.com',
      messageId: '<7@test>',
      snippet: 'Ready to launch',
    } as any)).toContain('https://linear.app/new?')
  })
})
