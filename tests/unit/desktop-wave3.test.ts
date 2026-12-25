import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkAttachmentSizeGuard,
  detectPhishingSignals,
  extractActionItems,
  extractReceiptSummary,
  inspectLinkSpoof,
  stripUrlTrackingParams,
  suggestOptimalSendTime,
} from '../../app/Desktop/html-blocks'
import { createMailDesktopAgent } from '../../app/Desktop/NativeAgent'
import { cleanExternalUrl } from '../../resources/native/desktop/mail-client'
import { createShortcutRouter } from '../../resources/native/desktop/shortcuts'

describe('Wave 3: URL Hygiene, Link Spoof Guard, Receipts, Action Items & Send-Time Hints', () => {
  test('strips tracking params and detects spoofed HTML anchor links', () => {
    const cleaned = stripUrlTrackingParams('https://docs.stacksjs.com/mail?id=42&utm_source=weekly&fbclid=xyz&mc_eid=abc')
    expect(cleaned.url).toBe('https://docs.stacksjs.com/mail?id=42')
    expect(cleaned.stripped).toEqual(['utm_source', 'fbclid', 'mc_eid'])
    expect(cleanExternalUrl('https://stripe.com/invoice?utm_campaign=q4&gclid=999')).toBe('https://stripe.com/invoice')

    const spoof = inspectLinkSpoof('https://apple.com/verify', 'https://evil-login.ru/steal')
    expect(spoof.suspicious).toBe(true)

    const phish = detectPhishingSignals({
      fromName: 'Notice',
      fromEmail: 'hello@some-service.com',
      html: '<p>Verify at <a href="https://evil-phish.xyz/login">https://chase.com/account</a></p>',
    })
    expect(phish.suspicious).toBe(true)
    expect(phish.reasons.some(r => r.includes('chase.com') && r.includes('evil-phish.xyz'))).toBe(true)
  })

  test('extracts structured receipts, action items, attachment size limits, and late-night send hints', () => {
    const receipt = extractReceiptSummary({
      subject: 'Your Stripe Receipt - Invoice #INV-2026-441',
      fromName: 'Stripe Billing',
      fromEmail: 'receipts@stripe.com',
      text: 'Thank you for your payment.\nTotal Paid: $149.00\nInvoice #INV-2026-441',
    })
    expect(receipt).not.toBeNull()
    expect(receipt!.merchant).toBe('Stripe')
    expect(receipt!.amount).toBe(149)
    expect(receipt!.currency).toBe('USD')
    expect(receipt!.formattedAmount).toBe('$149.00')
    expect(receipt!.invoiceNumber).toBe('INV-2026-441')
    expect(receipt!.status).toBe('Paid')

    const actions = extractActionItems([
      'Hi Chris,',
      'Please review the Q1 roadmap deck by Friday.',
      '- [ ] Sign the updated MSA before Jan 10',
      '> Please ignore this quoted request.',
    ].join('\n'))
    expect(actions).toHaveLength(2)
    expect(actions[0]).toContain('Q1 roadmap')
    expect(actions[1]).toContain('Sign the updated MSA')

    expect(checkAttachmentSizeGuard(5 * 1024 * 1024).tooLarge).toBe(false)
    expect(checkAttachmentSizeGuard(22 * 1024 * 1024).tooLarge).toBe(true)

    const lateNight = new Date(2026, 11, 23, 22, 15, 0) // Wed 10:15 PM
    expect(suggestOptimalSendTime(lateNight.getTime())?.suggest).toBe(true)
    const midday = new Date(2026, 11, 23, 14, 0, 0) // Wed 2:00 PM
    expect(suggestOptimalSendTime(midday.getTime())).toBeNull()
  })
})

describe('Wave 3: Labels, Local Triage Analytics, Paper Trail Safe CSV, Preferences & L Shortcut', () => {
  test('supports colored multi-labels, label search, velocity analytics, safe CSV export, and /meet prefs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-wave3-test-'))
    const envPath = join(dir, 'mail-accounts.env')
    const dbPath = join(dir, 'cache.db')
    const downloadsDir = join(dir, 'downloads')
    try {
      writeFileSync(envPath, 'WORK_EMAIL=chris@stacksjs.com\nWORK_PASSWORD=secret\nWORK_IMAP_HOST=imap.example.test\nWORK_SMTP_HOST=smtp.example.test\n')
      const agent = createMailDesktopAgent({
        dataDir: dir,
        envPath,
        dbPath,
        downloadsDir,
        autoSyncOnBoot: false,
      })
      try {
        const now = Date.now()
        agent.store.saveFullMessage('work', 'INBOX', 'inbox', {
          uid: 201,
          messageId: '<r-201@stripe.com>',
          inReplyTo: '',
          references: '',
          threadKey: 'thread-201',
          subject: 'Receipt from =SUM(A1:A2) Vendor - Invoice #INV-998',
          fromName: 'Stripe Billing',
          fromEmail: 'receipts@stripe.com',
          toList: ['chris@stacksjs.com'],
          ccList: [],
          date: new Date(now - 3600_000).toISOString(),
          dateMs: now - 3600_000,
          snippet: 'Your payment of $89.50 was received.',
          text: 'Your payment receipt.\nTotal Paid: $89.50\nInvoice #INV-998\nPlease review and forward to accounting.',
          html: '',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
          attachments: [],
          links: [],
          size: 2048,
          rawHeaders: 'From: Stripe Billing <receipts@stripe.com>',
        })
        agent.store.saveFullMessage('work', 'Sent', 'sent', {
          uid: 202,
          messageId: '<r-202@stacksjs.com>',
          inReplyTo: '<r-201@stripe.com>',
          references: '<r-201@stripe.com>',
          threadKey: 'thread-201',
          subject: 'Re: Receipt',
          fromName: 'Chris',
          fromEmail: 'chris@stacksjs.com',
          toList: ['receipts@stripe.com'],
          ccList: [],
          date: new Date(now - 3000_000).toISOString(),
          dateMs: now - 3000_000,
          snippet: 'Sent to accounting.',
          text: 'Sent to accounting.',
          html: '',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
          attachments: [],
          links: [],
          size: 512,
          rawHeaders: 'From: Chris <chris@stacksjs.com>',
        })

        // 1. Labels CRUD + toggle + label: search
        const listRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/labels'))
        const listJson = await listRes.json() as { labels: Array<{ id: string, name: string }> }
        expect(listJson.labels.length).toBeGreaterThanOrEqual(5)

        const createRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/labels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Taxes 2026', color: '#059669' }),
        }))
        const createJson = await createRes.json() as { label: { id: string, name: string } }
        expect(createJson.label.name).toBe('Taxes 2026')

        const toggleRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages/labels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'work', folder: 'INBOX', uid: 201, labelId: createJson.label.id }),
        }))
        const toggleJson = await toggleRes.json() as { assigned: boolean, labels: Array<{ name: string }> }
        expect(toggleJson.assigned).toBe(true)
        expect(toggleJson.labels.map(l => l.name)).toContain('Taxes 2026')

        const searchLabelRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages?folder=all&q=label:taxes'))
        const searchLabelJson = await searchLabelRes.json() as { items: Array<{ uid: number }> }
        expect(searchLabelJson.items.some(m => m.uid === 201)).toBe(true)

        // 2. Detail includes parsed receipt + actionItems
        const detailRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/messages/work/201?folder=INBOX'))
        const detailJson = await detailRes.json() as Record<string, any>
        expect(detailJson.receipt.amount).toBe(89.5)
        expect(detailJson.actionItems.length).toBeGreaterThanOrEqual(1)

        // 3. Paper Trail summary + safe CSV export (with formula neutralization via @stacksjs/security!)
        const ptRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/paper-trail/summary'))
        const ptJson = await ptRes.json() as { items: Array<unknown>, totalsByCurrency: Record<string, number> }
        expect(ptJson.items).toHaveLength(1)
        expect(ptJson.totalsByCurrency.USD).toBe(89.5)

        const csvRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/paper-trail/export-csv', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'all' }),
        }))
        const csvJson = await csvRes.json() as { ok: boolean, count: number, path: string }
        expect(csvJson.ok).toBe(true)
        expect(csvJson.count).toBe(1)
        const csvText = readFileSync(csvJson.path, 'utf8')
        expect(csvText).toContain('Stripe')
        expect(csvText).toContain('89.50')

        // 4. Local Triage Analytics
        agent.store.recordTriageEvent('archive', 3)
        const anRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/analytics'))
        const anJson = await anRes.json() as { analytics: { clearedToday: number, medianReplyMinutes: number | null, streakDays: number } }
        expect(anJson.analytics.clearedToday).toBe(3)
        expect(anJson.analytics.streakDays).toBeGreaterThanOrEqual(1)
        expect(anJson.analytics.medianReplyMinutes).toBe(10)

        // 5. Workspace Preferences (/meet URL) + Attachment Size Guard
        const prefRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/preferences', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ defaultMeetingUrl: 'https://cal.com/chris/30min' }),
        }))
        expect((await prefRes.json() as { defaultMeetingUrl: string }).defaultMeetingUrl).toBe('https://cal.com/chris/30min')

        const guardRes = await agent.handler(new Request('http://127.0.0.1:47911/api/desktop/compose/guardrails', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'work', to: 'a@b.com', subject: 'Big', text: 'Here', attachmentCount: 1, attachmentBytes: 24 * 1024 * 1024 }),
        }))
        const guardJson = await guardRes.json() as { attachmentTooLarge: boolean }
        expect(guardJson.attachmentTooLarge).toBe(true)

        // 6. Shortcut router L -> label-message
        const router = createShortcutRouter()
        expect(router.resolve({ key: 'l' }, { editingText: false, composeOpen: false, overlayOpen: false })).toBe('label-message')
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
