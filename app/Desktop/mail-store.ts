import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DesktopAiConfig, ThreadSummaryResult } from './ai-service'
import { defaultAiConfig } from './ai-service'
import type { ParsedCalendarInvite } from './calendar-ics'
import { parseCalendarInvite } from './calendar-ics'
import type { GatekeeperDecision, MailRuleDef, MessageCategory, SenderRule, SplitInboxDef } from './classifier'
import { BUILTIN_SPLITS, classifyMessageCategory, evaluateGatekeeper, extractDomain, matchMailRules, messageMatchesSplit } from './classifier'
import type { NativeContentBlock, PackageTrackingMatch, ReceiptSummary } from './html-blocks'
import { buildRichNativeBody, extractReceiptSummary } from './html-blocks'
import type { FolderRole, ImapFolder, ImapFullMessage, ImapMessageSummary } from './imap-client'
import { decodeImapModifiedUtf7 } from './imap-client'
import type { MessageAuthStatus, ParsedLink, UnsubscribeInfo } from './mime'
import { computeThreadKey } from './mime'

export interface CachedFolder {
  accountId: string
  name: string
  displayName: string
  role: FolderRole
  delimiter: string
  uidValidity: number
}

export interface CachedMessage {
  accountId: string
  folder: string
  role: FolderRole
  uid: number
  subject: string
  customTitle: string | null
  threadNote: string | null
  fromName: string
  fromEmail: string
  toList: string[]
  ccList: string[]
  date: string
  dateMs: number
  messageId: string
  inReplyTo: string
  references: string
  threadKey: string
  threadCount: number
  threadParticipants: string[]
  isRead: boolean
  isStarred: boolean
  isPinned: boolean
  isSetAside: boolean
  isMuted: boolean
  isVip: boolean
  category: MessageCategory
  gatekeeperState: GatekeeperDecision
  hasAttachments: boolean
  size: number
  snippet: string
  rawHeaders: string | null
  authStatus: MessageAuthStatus | null
  unsubscribe: UnsubscribeInfo | null
  snoozedUntilMs: number | null
  bodyText: string | null
  bodyHtml: string | null
  blocks: NativeContentBlock[]
  quotedText: string
  trackersBlocked: string[]
  otpCode: string | null
  tracking: PackageTrackingMatch | null
  calendarInvite: ParsedCalendarInvite | null
  links: ParsedLink[]
  attachments: Array<{ filename: string, contentType: string, size: number }>
  labels: Array<{ id: string, name: string, color: string }>
}

export interface MailLabel {
  id: string
  name: string
  color: string
  count: number
}

export interface InboxAnalytics {
  streakDays: number
  clearedToday: number
  cleared7d: number
  sent7d: number
  received7d: number
  medianReplyMinutes: number | null
  noisySenders: Array<{
    senderEmail: string
    senderName: string
    totalCount: number
    unreadCount: number
  }>
  hourlyBuckets: {
    morning: number
    afternoon: number
    evening: number
  }
}

export interface PaperTrailReceiptItem {
  accountId: string
  folder: string
  uid: number
  date: string
  dateMs: number
  subject: string
  fromEmail: string
  receipt: ReceiptSummary
}

export interface LocalDraft {
  id: string
  accountId: string
  fromAlias: string
  toText: string
  ccText: string
  bccText: string
  subject: string
  body: string
  inReplyTo: string
  references: string
  attachmentPaths: string[]
  updatedAt: string
}

export interface ScheduledEmail {
  id: string
  accountId: string
  fromAlias: string
  toText: string
  ccText: string
  bccText: string
  subject: string
  body: string
  inReplyTo: string
  references: string
  attachmentPaths: string[]
  sendAtMs: number
  status: 'queued' | 'sending' | 'failed'
  retryCount: number
  lastError: string | null
  createdAt: string
}

export interface PendingImapOp {
  id: string
  accountId: string
  opType: 'flags' | 'move' | 'batch_flags' | 'batch_move'
  payloadJson: string
  retryCount: number
  lastError: string | null
  createdAt: string
}

export interface SnippetTemplate {
  id: string
  name: string
  shortcut: string
  subject: string
  body: string
  toDefault: string
  ccDefault: string
  updatedAt: string
}

export interface FollowUpReminder {
  id: string
  accountId: string
  threadKey: string
  subject: string
  recipientEmail: string
  remindAtMs: number
  status: 'pending' | 'due' | 'resolved' | 'dismissed'
  createdAt: string
}

export interface ContactSuggestion {
  name: string
  email: string
  count: number
}

export interface ContactProfile {
  email: string
  name: string
  domain: string
  messageCount: number
  isVip: boolean
  gatekeeper: GatekeeperDecision
  categoryOverride: MessageCategory | null
  autoArchive: boolean
  note: string
  recentMessages: CachedMessage[]
  sharedAttachments: Array<{ accountId: string, folder: string, uid: number, index: number, filename: string, size: number, dateMs: number }>
}

export interface SubscriptionSummary {
  senderEmail: string
  senderName: string
  domain: string
  count: number
  unreadCount: number
  latestDateMs: number
  unsubscribe: UnsubscribeInfo | null
  latestRef: { accountId: string, folder: string, uid: number }
}

export interface HubFileItem {
  accountId: string
  folder: string
  uid: number
  index: number
  filename: string
  contentType: string
  size: number
  subject: string
  fromName: string
  fromEmail: string
  dateMs: number
}

export interface SavedSearch {
  id: string
  name: string
  query: string
  createdAt: string
}

export interface CachedThreadAi {
  threadKey: string
  latestUid: number
  summary: ThreadSummaryResult | null
  instantReplies: string[]
  autoDraft: string | null
  updatedAt: string
}

export interface AccountSyncStatus {
  accountId: string
  ok: boolean
  lastSyncedAt: string | null
  error: string | null
}

export interface AccountPrefRecord {
  signature: string
  workspace: 'work' | 'personal' | 'other'
  displayName: string
  color: string
  aliases: string[]
  quietHoursStart: string
  quietHoursEnd: string
}

export interface ParsedSearchFilter {
  from?: string
  to?: string
  cc?: string
  subject?: string
  account?: string
  folder?: string
  category?: MessageCategory
  beforeMs?: number
  afterMs?: number
  largerBytes?: number
  isUnread?: boolean
  isRead?: boolean
  isStarred?: boolean
  isPinned?: boolean
  isSnoozed?: boolean
  isMuted?: boolean
  hasAttachment?: boolean
  hasPdf?: boolean
  hasImage?: boolean
  hasLink?: boolean
  hasInvite?: boolean
  label?: string
  excludeFrom?: string[]
  terms: string[]
}

function parseSizeBytes(val: string): number | undefined {
  const m = val.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(b|kb|k|mb|m)?$/)
  if (!m)
    return undefined
  const num = Number(m[1])
  if (!Number.isFinite(num) || num <= 0)
    return undefined
  const unit = m[2] || 'b'
  if (unit === 'm' || unit === 'mb')
    return Math.round(num * 1024 * 1024)
  if (unit === 'k' || unit === 'kb')
    return Math.round(num * 1024)
  return Math.round(num)
}

export function parseSearchQuery(raw: string): ParsedSearchFilter {
  const filter: ParsedSearchFilter = { terms: [], excludeFrom: [] }
  if (!raw || !raw.trim())
    return filter

  const tokenRe = /(-?[a-z]+):(?:"([^"]+)"|(\S+))|"([^"]+)"|(\S+)/gi
  let match: RegExpExecArray | null = tokenRe.exec(raw)
  while (match !== null) {
    if (match[1]) {
      const key = match[1].toLowerCase()
      const val = (match[2] ?? match[3] ?? '').trim().toLowerCase()
      if (key === 'from' && val)
        filter.from = val
      else if (key === '-from' && val)
        filter.excludeFrom!.push(val)
      else if (key === 'to' && val)
        filter.to = val
      else if (key === 'cc' && val)
        filter.cc = val
      else if (key === 'subject' && val)
        filter.subject = val
      else if (key === 'account' && val)
        filter.account = val
      else if (key === 'in' && val)
        filter.folder = val
      else if (key === 'label' && val)
        filter.label = val
      else if (key === 'category' && (val === 'people' || val === 'notification' || val === 'newsletter' || val === 'receipt' || val === 'calendar'))
        filter.category = val
      else if (key === 'before' && val) {
        const ms = Date.parse(val)
        if (Number.isFinite(ms))
          filter.beforeMs = ms
      }
      else if (key === 'after' && val) {
        const ms = Date.parse(val)
        if (Number.isFinite(ms))
          filter.afterMs = ms
      }
      else if (key === 'larger' && val) {
        filter.largerBytes = parseSizeBytes(val)
      }
      else if (key === 'is') {
        if (val === 'unread')
          filter.isUnread = true
        else if (val === 'read')
          filter.isRead = true
        else if (val === 'starred')
          filter.isStarred = true
        else if (val === 'pinned')
          filter.isPinned = true
        else if (val === 'snoozed')
          filter.isSnoozed = true
        else if (val === 'muted')
          filter.isMuted = true
      }
      else if (key === 'has') {
        if (val === 'attachment' || val === 'attachments')
          filter.hasAttachment = true
        else if (val === 'pdf')
          filter.hasPdf = true
        else if (val === 'image' || val === 'img')
          filter.hasImage = true
        else if (val === 'link' || val === 'links')
          filter.hasLink = true
        else if (val === 'invite' || val === 'calendar')
          filter.hasInvite = true
      }
      else if (val) {
        filter.terms.push(`${key}:${val}`)
      }
    }
    else {
      const term = (match[4] ?? match[5] ?? '').trim().toLowerCase()
      if (term)
        filter.terms.push(term)
    }
    match = tokenRe.exec(raw)
  }
  return filter
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw)
    return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed as T[] : []
  }
  catch {
    return []
  }
}

function parseJsonObject<T>(raw: string | null | undefined): T | null {
  if (!raw)
    return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as T : null
  }
  catch {
    return null
  }
}

function toFtsMatchQuery(terms: string[]): string {
  return terms
    .map(t => t.replace(/["*^():]/g, ' ').trim())
    .filter(Boolean)
    .map(t => `"${t}"*`)
    .join(' AND ')
}

export class MailCacheStore {
  private db: Database
  private ftsAvailable = false
  private isClosed = false

  constructor(dbPath: string) {
    if (dbPath !== ':memory:')
      mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new Database(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA synchronous = NORMAL;')
    this.initSchema()
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    if (!cols.some(col => col.name === column))
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS folders (
        account_id TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        delimiter TEXT NOT NULL DEFAULT '/',
        uid_validity INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (account_id, name)
      );

      CREATE TABLE IF NOT EXISTS messages (
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'inbox',
        uid INTEGER NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        from_name TEXT NOT NULL DEFAULT '',
        from_email TEXT NOT NULL DEFAULT '',
        to_json TEXT NOT NULL DEFAULT '[]',
        cc_json TEXT NOT NULL DEFAULT '[]',
        date_iso TEXT NOT NULL DEFAULT '',
        date_ms INTEGER NOT NULL DEFAULT 0,
        message_id TEXT NOT NULL DEFAULT '',
        in_reply_to TEXT NOT NULL DEFAULT '',
        references_hdr TEXT NOT NULL DEFAULT '',
        thread_key TEXT NOT NULL DEFAULT '',
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        is_set_aside INTEGER NOT NULL DEFAULT 0,
        is_muted INTEGER NOT NULL DEFAULT 0,
        category TEXT NOT NULL DEFAULT 'people',
        gatekeeper_state TEXT NOT NULL DEFAULT 'approved',
        has_attachments INTEGER NOT NULL DEFAULT 0,
        size INTEGER NOT NULL DEFAULT 0,
        snippet TEXT NOT NULL DEFAULT '',
        raw_headers TEXT,
        auth_json TEXT,
        unsubscribe_json TEXT,
        snoozed_until_ms INTEGER,
        body_text TEXT,
        body_html TEXT,
        blocks_json TEXT,
        quoted_text TEXT,
        trackers_json TEXT NOT NULL DEFAULT '[]',
        otp_code TEXT,
        tracking_json TEXT,
        calendar_json TEXT,
        links_json TEXT NOT NULL DEFAULT '[]',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (account_id, folder, uid)
      );

      CREATE TABLE IF NOT EXISTS drafts (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL DEFAULT '',
        to_text TEXT NOT NULL DEFAULT '',
        cc_text TEXT NOT NULL DEFAULT '',
        bcc_text TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        in_reply_to TEXT NOT NULL DEFAULT '',
        references_hdr TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scheduled_sends (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        to_text TEXT NOT NULL,
        cc_text TEXT NOT NULL DEFAULT '',
        bcc_text TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        in_reply_to TEXT NOT NULL DEFAULT '',
        references_hdr TEXT NOT NULL DEFAULT '',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        send_at_ms INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_ops (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        op_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS account_prefs (
        account_id TEXT PRIMARY KEY,
        signature TEXT NOT NULL DEFAULT '',
        workspace TEXT NOT NULL DEFAULT 'work',
        display_name TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '',
        aliases_json TEXT NOT NULL DEFAULT '[]',
        quiet_hours_start TEXT NOT NULL DEFAULT '',
        quiet_hours_end TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_status (
        account_id TEXT PRIMARY KEY,
        ok INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        error TEXT
      );

      CREATE TABLE IF NOT EXISTS sender_rules (
        sender_key TEXT PRIMARY KEY,
        gatekeeper TEXT NOT NULL DEFAULT 'approved',
        category_override TEXT,
        is_vip INTEGER NOT NULL DEFAULT 0,
        auto_archive INTEGER NOT NULL DEFAULT 0,
        custom_split_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS split_inboxes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT 'tray.fill',
        kind TEXT NOT NULL DEFAULT 'custom',
        config_json TEXT NOT NULL DEFAULT '{}',
        position INTEGER NOT NULL DEFAULT 10
      );

      CREATE TABLE IF NOT EXISTS mail_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS thread_meta (
        account_id TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        custom_title TEXT,
        note TEXT,
        is_muted INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, thread_key)
      );

      CREATE TABLE IF NOT EXISTS snippets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        shortcut TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        to_default TEXT NOT NULL DEFAULT '',
        cc_default TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS follow_up_reminders (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        recipient_email TEXT NOT NULL DEFAULT '',
        remind_at_ms INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS contact_notes (
        email TEXT PRIMARY KEY,
        note TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS saved_searches (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        query TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ai_cache (
        thread_key TEXT PRIMARY KEY,
        latest_uid INTEGER NOT NULL DEFAULT 0,
        summary_json TEXT,
        instant_replies_json TEXT NOT NULL DEFAULT '[]',
        auto_draft TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS labels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '#2563eb',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS message_labels (
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        label_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (account_id, folder, uid, label_id)
      );

      CREATE INDEX IF NOT EXISTS idx_message_labels_label ON message_labels(label_id);

      CREATE TABLE IF NOT EXISTS triage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        created_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_triage_events_ms ON triage_events(created_ms DESC);
    `)

    // Seed clean default labels on first launch
    const labelCountRow = this.db.prepare('SELECT COUNT(*) AS c FROM labels').get() as { c?: number } | null
    if (Number(labelCountRow?.c || 0) === 0) {
      const nowIso = new Date().toISOString()
      const seedLabel = this.db.prepare('INSERT OR IGNORE INTO labels (id, name, color, created_at) VALUES (?, ?, ?, ?)')
      seedLabel.run('lbl-urgent', 'Urgent', '#e11d48', nowIso)
      seedLabel.run('lbl-waiting', 'Waiting', '#d97706', nowIso)
      seedLabel.run('lbl-finance', 'Finance', '#059669', nowIso)
      seedLabel.run('lbl-travel', 'Travel', '#0284c7', nowIso)
      seedLabel.run('lbl-personal', 'Personal', '#7c3aed', nowIso)
    }

    // Non-destructive column migrations for existing caches
    this.ensureColumn('folders', 'uid_validity', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('messages', 'thread_key', `TEXT NOT NULL DEFAULT ''`)
    this.ensureColumn('messages', 'raw_headers', 'TEXT')
    this.ensureColumn('messages', 'auth_json', 'TEXT')
    this.ensureColumn('messages', 'unsubscribe_json', 'TEXT')
    this.ensureColumn('messages', 'snoozed_until_ms', 'INTEGER')
    this.ensureColumn('messages', 'links_json', `TEXT NOT NULL DEFAULT '[]'`)
    this.ensureColumn('messages', 'is_pinned', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('messages', 'is_set_aside', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('messages', 'is_muted', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('messages', 'category', `TEXT NOT NULL DEFAULT 'people'`)
    this.ensureColumn('messages', 'gatekeeper_state', `TEXT NOT NULL DEFAULT 'approved'`)
    this.ensureColumn('messages', 'body_html', 'TEXT')
    this.ensureColumn('messages', 'blocks_json', 'TEXT')
    this.ensureColumn('messages', 'quoted_text', 'TEXT')
    this.ensureColumn('messages', 'trackers_json', `TEXT NOT NULL DEFAULT '[]'`)
    this.ensureColumn('messages', 'otp_code', 'TEXT')
    this.ensureColumn('messages', 'tracking_json', 'TEXT')
    this.ensureColumn('messages', 'calendar_json', 'TEXT')
    this.ensureColumn('drafts', 'bcc_text', `TEXT NOT NULL DEFAULT ''`)
    this.ensureColumn('drafts', 'from_alias', `TEXT NOT NULL DEFAULT ''`)
    this.ensureColumn('drafts', 'attachments_json', `TEXT NOT NULL DEFAULT '[]'`)
    this.ensureColumn('scheduled_sends', 'bcc_text', `TEXT NOT NULL DEFAULT ''`)
    this.ensureColumn('scheduled_sends', 'from_alias', `TEXT NOT NULL DEFAULT ''`)
    this.ensureColumn('scheduled_sends', 'status', `TEXT NOT NULL DEFAULT 'queued'`)
    this.ensureColumn('scheduled_sends', 'retry_count', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('scheduled_sends', 'last_error', 'TEXT')
    this.ensureColumn('account_prefs', 'workspace', `TEXT NOT NULL DEFAULT 'work'`)
    this.ensureColumn('account_prefs', 'display_name', `TEXT NOT NULL DEFAULT ''`)
    this.ensureColumn('account_prefs', 'color', `TEXT NOT NULL DEFAULT ''`)
    this.ensureColumn('account_prefs', 'aliases_json', `TEXT NOT NULL DEFAULT '[]'`)
    this.ensureColumn('account_prefs', 'quiet_hours_start', `TEXT NOT NULL DEFAULT ''`)
    this.ensureColumn('account_prefs', 'quiet_hours_end', `TEXT NOT NULL DEFAULT ''`)

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_role_date ON messages (role, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_account_role_date ON messages (account_id, role, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_starred ON messages (is_starred, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_pinned ON messages (is_pinned, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_set_aside ON messages (is_set_aside, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_category ON messages (category, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_gatekeeper ON messages (gatekeeper_state, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (account_id, thread_key, date_ms ASC);
      CREATE INDEX IF NOT EXISTS idx_messages_snoozed ON messages (snoozed_until_ms);
      CREATE INDEX IF NOT EXISTS idx_scheduled_due ON scheduled_sends (status, send_at_ms ASC);
      CREATE INDEX IF NOT EXISTS idx_reminders_due ON follow_up_reminders (status, remind_at_ms ASC);
    `)

    this.initFts5()
    this.seedDefaultSnippetsIfEmpty()
  }

  private initFts5(): void {
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          subject,
          from_name,
          from_email,
          snippet,
          body_text,
          content='messages',
          content_rowid='rowid',
          tokenize='unicode61 remove_diacritics 2'
        );

        CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, subject, from_name, from_email, snippet, body_text)
          VALUES (new.rowid, new.subject, new.from_name, new.from_email, new.snippet, COALESCE(new.body_text, ''));
        END;

        CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, subject, from_name, from_email, snippet, body_text)
          VALUES ('delete', old.rowid, old.subject, old.from_name, old.from_email, old.snippet, COALESCE(old.body_text, ''));
        END;

        CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, subject, from_name, from_email, snippet, body_text)
          VALUES ('delete', old.rowid, old.subject, old.from_name, old.from_email, old.snippet, COALESCE(old.body_text, ''));
          INSERT INTO messages_fts(rowid, subject, from_name, from_email, snippet, body_text)
          VALUES (new.rowid, new.subject, new.from_name, new.from_email, new.snippet, COALESCE(new.body_text, ''));
        END;
      `)
      this.ftsAvailable = true
    }
    catch {
      this.ftsAvailable = false
    }
  }

  private seedDefaultSnippetsIfEmpty(): void {
    const count = (this.db.prepare('SELECT COUNT(*) AS c FROM snippets').get() as { c?: number } | null)?.c ?? 0
    if (count > 0)
      return
    const now = new Date().toISOString()
    const defaults = [
      {
        id: 'snip-intro',
        name: 'Warm Intro (Move to Bcc)',
        shortcut: 'intro',
        subject: '',
        body: 'Thanks for the intro, {first_name}! Moving you to Bcc to save your inbox.\n\nGreat to meet you - would love to connect this week.',
      },
      {
        id: 'snip-schedule',
        name: 'Quick Scheduling',
        shortcut: 'cal',
        subject: '',
        body: 'Hi {first_name},\n\nWould love to chat. Do any of these times work for you?\n- Tomorrow morning\n- Thursday afternoon\n\nBest,\n{my_name}',
      },
      {
        id: 'snip-followup',
        name: 'Gentle Follow-Up',
        shortcut: 'bump',
        subject: '',
        body: 'Hi {first_name},\n\nJust floating this back to the top of your inbox in case it got buried. Let me know what you think!\n\nBest,\n{my_name}',
      },
    ]
    const ins = this.db.prepare('INSERT INTO snippets (id, name, shortcut, subject, body, to_default, cc_default, updated_at) VALUES (?, ?, ?, ?, ?, \'\', \'\', ?)')
    for (const s of defaults)
      ins.run(s.id, s.name, s.shortcut, s.subject, s.body, now)
  }

  // App Settings KV
  getSetting<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(key) as { value_json?: string } | null
    if (!row?.value_json)
      return fallback
    try {
      return JSON.parse(row.value_json) as T
    }
    catch {
      return fallback
    }
  }

  setSetting(key: string, value: unknown): void {
    this.db.prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(key, JSON.stringify(value), new Date().toISOString())
  }

  getAiConfig(): DesktopAiConfig {
    return { ...defaultAiConfig(), ...this.getSetting<Partial<DesktopAiConfig>>('ai_config', {}) }
  }

  saveAiConfig(patch: Partial<DesktopAiConfig>): DesktopAiConfig {
    const next = { ...this.getAiConfig(), ...patch }
    this.setSetting('ai_config', next)
    return next
  }

  isGatekeeperEnabled(): boolean {
    return this.getSetting<boolean>('gatekeeper_enabled', false)
  }

  setGatekeeperEnabled(enabled: boolean): boolean {
    this.setSetting('gatekeeper_enabled', Boolean(enabled))
    return Boolean(enabled)
  }

  saveFolders(accountId: string, folders: ImapFolder[]): void {
    const existingValidity = new Map<string, number>()
    for (const row of this.db.prepare('SELECT name, uid_validity FROM folders WHERE account_id = ?').all(accountId) as Array<{ name: string, uid_validity: number }>)
      existingValidity.set(row.name, Number(row.uid_validity || 0))

    const clear = this.db.prepare('DELETE FROM folders WHERE account_id = ?')
    const insert = this.db.prepare('INSERT OR REPLACE INTO folders (account_id, name, role, delimiter, uid_validity) VALUES (?, ?, ?, ?, ?)')
    const tx = this.db.transaction(() => {
      clear.run(accountId)
      for (const folder of folders)
        insert.run(accountId, folder.name, folder.role, folder.delimiter, existingValidity.get(folder.name) ?? 0)
    })
    tx()
  }

  updateFolderUidValidity(accountId: string, folderName: string, uidValidity: number): boolean {
    if (!uidValidity)
      return false
    const prev = (this.db.prepare('SELECT uid_validity FROM folders WHERE account_id = ? AND name = ?').get(accountId, folderName) as { uid_validity?: number } | null)?.uid_validity ?? 0
    this.db.prepare('UPDATE folders SET uid_validity = ? WHERE account_id = ? AND name = ?').run(uidValidity, accountId, folderName)
    if (prev > 0 && prev !== uidValidity) {
      // UIDVALIDITY changed: purge stale cached UIDs in this folder so they never collide.
      this.db.prepare('DELETE FROM messages WHERE account_id = ? AND folder = ?').run(accountId, folderName)
      return true
    }
    return false
  }

  getFolders(accountId: string): CachedFolder[] {
    const rows = this.db.prepare(
      'SELECT account_id, name, role, delimiter, uid_validity FROM folders WHERE account_id = ? ORDER BY name ASC',
    ).all(accountId) as Array<{ account_id: string, name: string, role: FolderRole, delimiter: string, uid_validity: number }>
    return rows.map(row => ({
      accountId: row.account_id,
      name: row.name,
      displayName: decodeImapModifiedUtf7(row.name),
      role: row.role,
      delimiter: row.delimiter,
      uidValidity: Number(row.uid_validity || 0),
    }))
  }

  listCustomFolders(accountId?: string): CachedFolder[] {
    const rows = accountId && accountId !== 'all'
      ? this.db.prepare(`SELECT account_id, name, role, delimiter, uid_validity FROM folders WHERE account_id = ? AND role = 'other' ORDER BY name ASC`).all(accountId)
      : this.db.prepare(`SELECT account_id, name, role, delimiter, uid_validity FROM folders WHERE role = 'other' ORDER BY name ASC`).all()
    return (rows as Array<Record<string, any>>).map(row => ({
      accountId: String(row.account_id),
      name: String(row.name),
      displayName: decodeImapModifiedUtf7(String(row.name)),
      role: row.role as FolderRole,
      delimiter: String(row.delimiter || '/'),
      uidValidity: Number(row.uid_validity || 0),
    }))
  }

  resolveFolderName(accountId: string, role: FolderRole): string | null {
    if (role === 'inbox')
      return 'INBOX'
    const row = this.db.prepare(
      'SELECT name FROM folders WHERE account_id = ? AND role = ? LIMIT 1',
    ).get(accountId, role) as { name?: string } | null
    return row?.name ?? null
  }

  maxUid(accountId: string, folder: string): number {
    const row = this.db.prepare('SELECT MAX(uid) AS m FROM messages WHERE account_id = ? AND folder = ?').get(accountId, folder) as { m?: number } | null
    return Number(row?.m || 0)
  }

  minUid(accountId: string, folder: string): number {
    const row = this.db.prepare('SELECT MIN(uid) AS m FROM messages WHERE account_id = ? AND folder = ?').get(accountId, folder) as { m?: number } | null
    return Number(row?.m || 0)
  }

  getKnownContactEmails(): Set<string> {
    const set = new Set<string>()
    const rows = this.db.prepare(`SELECT DISTINCT LOWER(from_email) AS e FROM messages WHERE role = 'sent' OR is_read = 1 LIMIT 2000`).all() as Array<{ e?: string }>
    for (const r of rows) {
      if (r.e)
        set.add(r.e)
    }
    const sentTo = this.db.prepare(`SELECT to_json FROM messages WHERE role = 'sent' LIMIT 500`).all() as Array<{ to_json?: string }>
    for (const r of sentTo) {
      for (const addr of parseJsonArray<string>(r.to_json)) {
        const clean = addr.trim().toLowerCase()
        if (clean)
          set.add(clean)
      }
    }
    return set
  }

  getSenderRuleMap(): Map<string, SenderRule> {
    const map = new Map<string, SenderRule>()
    const rows = this.db.prepare('SELECT * FROM sender_rules').all() as Array<Record<string, any>>
    for (const row of rows) {
      map.set(String(row.sender_key).toLowerCase(), {
        senderKey: String(row.sender_key).toLowerCase(),
        gatekeeper: (row.gatekeeper || 'approved') as GatekeeperDecision,
        categoryOverride: row.category_override ? row.category_override as MessageCategory : null,
        isVip: Number(row.is_vip) === 1,
        autoArchive: Number(row.auto_archive) === 1,
        customSplitId: row.custom_split_id ? String(row.custom_split_id) : null,
        updatedAt: String(row.updated_at || ''),
      })
    }
    return map
  }

  upsertSenderRule(input: {
    senderKey: string
    gatekeeper?: GatekeeperDecision
    categoryOverride?: MessageCategory | null
    isVip?: boolean
    autoArchive?: boolean
    customSplitId?: string | null
  }): SenderRule {
    const key = input.senderKey.trim().toLowerCase()
    const existing = this.getSenderRuleMap().get(key)
    const next: SenderRule = {
      senderKey: key,
      gatekeeper: input.gatekeeper ?? existing?.gatekeeper ?? 'approved',
      categoryOverride: input.categoryOverride !== undefined ? input.categoryOverride : (existing?.categoryOverride ?? null),
      isVip: input.isVip !== undefined ? input.isVip : (existing?.isVip ?? false),
      autoArchive: input.autoArchive !== undefined ? input.autoArchive : (existing?.autoArchive ?? false),
      customSplitId: input.customSplitId !== undefined ? input.customSplitId : (existing?.customSplitId ?? null),
      updatedAt: new Date().toISOString(),
    }
    this.db.prepare(`
      INSERT INTO sender_rules (sender_key, gatekeeper, category_override, is_vip, auto_archive, custom_split_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sender_key) DO UPDATE SET
        gatekeeper = excluded.gatekeeper,
        category_override = excluded.category_override,
        is_vip = excluded.is_vip,
        auto_archive = excluded.auto_archive,
        custom_split_id = excluded.custom_split_id,
        updated_at = excluded.updated_at
    `).run(
      next.senderKey,
      next.gatekeeper,
      next.categoryOverride ?? null,
      next.isVip ? 1 : 0,
      next.autoArchive ? 1 : 0,
      next.customSplitId ?? null,
      next.updatedAt,
    )

    // Immediately retro-apply gatekeeper & category updates to cached messages from this sender/domain
    if (key.startsWith('@')) {
      const domainPattern = `%${key}`
      this.db.prepare('UPDATE messages SET gatekeeper_state = ? WHERE LOWER(from_email) LIKE ?').run(next.gatekeeper, domainPattern)
      if (next.categoryOverride)
        this.db.prepare('UPDATE messages SET category = ? WHERE LOWER(from_email) LIKE ?').run(next.categoryOverride, domainPattern)
    }
    else {
      this.db.prepare('UPDATE messages SET gatekeeper_state = ? WHERE LOWER(from_email) = ?').run(next.gatekeeper, key)
      if (next.categoryOverride)
        this.db.prepare('UPDATE messages SET category = ? WHERE LOWER(from_email) = ?').run(next.categoryOverride, key)
    }
    return next
  }

  upsertSummaries(
    accountId: string,
    folder: string,
    role: FolderRole,
    items: ImapMessageSummary[],
    options: { ownAccountEmails?: Set<string>, pruneMissing?: boolean } = {},
  ): ImapMessageSummary[] {
    const existingRows = this.db.prepare(
      'SELECT uid FROM messages WHERE account_id = ? AND folder = ?',
    ).all(accountId, folder) as Array<{ uid: number }>
    const existingUids = new Set(existingRows.map(row => Number(row.uid)))
    const newlyArrivedUnread: ImapMessageSummary[] = []

    const senderRules = this.getSenderRuleMap()
    const mailRules = this.listMailRules()
    const knownContacts = this.getKnownContactEmails()
    const ownEmails = options.ownAccountEmails ?? new Set<string>()
    const gatekeeperEnabled = this.isGatekeeperEnabled()

    const mutedThreads = new Set<string>(
      (this.db.prepare('SELECT thread_key FROM thread_meta WHERE account_id = ? AND is_muted = 1').all(accountId) as Array<{ thread_key: string }>)
        .map(r => r.thread_key),
    )

    const stmt = this.db.prepare(`
      INSERT INTO messages (
        account_id, folder, role, uid, subject, from_name, from_email,
        to_json, cc_json, date_iso, date_ms, message_id, in_reply_to, references_hdr, thread_key,
        is_read, is_starred, is_pinned, is_muted, category, gatekeeper_state, has_attachments, size, snippet
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, folder, uid) DO UPDATE SET
        role = excluded.role,
        subject = excluded.subject,
        from_name = excluded.from_name,
        from_email = excluded.from_email,
        to_json = excluded.to_json,
        cc_json = excluded.cc_json,
        date_iso = excluded.date_iso,
        date_ms = excluded.date_ms,
        message_id = excluded.message_id,
        in_reply_to = excluded.in_reply_to,
        references_hdr = excluded.references_hdr,
        thread_key = excluded.thread_key,
        is_read = excluded.is_read,
        is_starred = excluded.is_starred,
        has_attachments = CASE WHEN messages.attachments_json != '[]' THEN 1 ELSE excluded.has_attachments END,
        size = excluded.size,
        snippet = CASE
          WHEN messages.body_text IS NOT NULL AND messages.snippet != '' THEN messages.snippet
          WHEN excluded.snippet != '' THEN excluded.snippet
          ELSE messages.snippet
        END
    `)

    const uids = items.map(item => item.uid)
    const tx = this.db.transaction(() => {
      for (const item of items) {
        const emailLower = (item.fromEmail || '').trim().toLowerCase()
        const domain = extractDomain(emailLower)
        const sRule = senderRules.get(emailLower)
        const dRule = domain ? senderRules.get(`@${domain}`) : undefined
        const effectiveRule = sRule ?? dRule
        const matchedRule = matchMailRules({ fromEmail: item.fromEmail, subject: item.subject }, mailRules)

        let category = classifyMessageCategory({
          fromEmail: item.fromEmail,
          fromName: item.fromName,
          subject: item.subject,
          snippet: item.snippet,
        }, effectiveRule)
        if (matchedRule?.actionCategory)
          category = matchedRule.actionCategory

        const gatekeeperState = role === 'inbox'
          ? evaluateGatekeeper({
              fromEmail: item.fromEmail,
              category,
              senderRule: sRule,
              domainRule: dRule,
              knownContactEmails: knownContacts,
              ownAccountEmails: ownEmails,
              gatekeeperEnabled,
            })
          : 'approved'

        const threadKey = item.threadKey || computeThreadKey({
          subject: item.subject,
          messageId: item.messageId,
          inReplyTo: item.inReplyTo,
          references: item.references,
        })

        const isMuted = mutedThreads.has(threadKey) || matchedRule?.actionMute === true
        const effectiveRole: FolderRole = (role === 'inbox' && (effectiveRule?.autoArchive || matchedRule?.actionArchive || isMuted || gatekeeperState === 'blocked'))
          ? (gatekeeperState === 'blocked' ? 'trash' : 'archive')
          : role
        const isRead = item.isRead || isMuted || matchedRule?.actionMarkRead === true
        const isPinned = matchedRule?.actionPin === true

        if (!existingUids.has(item.uid) && !isRead && effectiveRole === 'inbox' && gatekeeperState === 'approved')
          newlyArrivedUnread.push(item)

        stmt.run(
          accountId,
          folder,
          effectiveRole,
          item.uid,
          item.subject,
          item.fromName,
          item.fromEmail,
          JSON.stringify(item.toList),
          JSON.stringify(item.ccList),
          item.date,
          item.dateMs,
          item.messageId,
          item.inReplyTo,
          item.references,
          threadKey,
          isRead ? 1 : 0,
          item.isStarred ? 1 : 0,
          isPinned ? 1 : 0,
          isMuted ? 1 : 0,
          category,
          gatekeeperState,
          item.hasAttachments ? 1 : 0,
          item.size,
          item.snippet || '',
        )

        // Auto-resolve any pending follow-up reminder when an incoming reply arrives in this thread
        if (role === 'inbox' && !ownEmails.has(emailLower))
          this.resolveFollowUpByThread(accountId, threadKey)
      }
      if (options.pruneMissing !== false && uids.length > 0) {
        const minUid = Math.min(...uids)
        const placeholders = uids.map(() => '?').join(', ')
        this.db.prepare(
          `DELETE FROM messages WHERE account_id = ? AND folder = ? AND uid >= ? AND uid NOT IN (${placeholders})`,
        ).run(accountId, folder, minUid, ...uids)
      }
    })
    tx()
    return existingUids.size > 0 ? newlyArrivedUnread : []
  }

  saveFullMessage(accountId: string, folder: string, role: FolderRole, msg: ImapFullMessage): void {
    const threadKey = msg.threadKey || computeThreadKey({
      subject: msg.subject,
      messageId: msg.messageId,
      inReplyTo: msg.inReplyTo,
      references: msg.references,
    })

    const rich = buildRichNativeBody({ subject: msg.subject, text: msg.text, html: msg.html })
    const calendarInvite = msg.calendarIcs ? parseCalendarInvite(msg.calendarIcs) : null
    const senderRule = this.getSenderRuleMap().get((msg.fromEmail || '').trim().toLowerCase())
    const category = classifyMessageCategory({
      fromEmail: msg.fromEmail,
      fromName: msg.fromName,
      subject: msg.subject,
      snippet: msg.snippet,
      rawHeaders: msg.rawHeaders,
      hasUnsubscribe: Boolean(msg.unsubscribe),
      hasCalendar: Boolean(calendarInvite),
    }, senderRule)

    this.db.prepare(`
      INSERT INTO messages (
        account_id, folder, role, uid, subject, from_name, from_email,
        to_json, cc_json, date_iso, date_ms, message_id, in_reply_to, references_hdr, thread_key,
        is_read, is_starred, category, has_attachments, size, snippet, raw_headers, auth_json, unsubscribe_json,
        body_text, body_html, blocks_json, quoted_text, trackers_json, otp_code, tracking_json, calendar_json,
        links_json, attachments_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, folder, uid) DO UPDATE SET
        thread_key = excluded.thread_key,
        is_read = excluded.is_read,
        is_starred = excluded.is_starred,
        category = CASE WHEN messages.category = 'people' THEN excluded.category ELSE messages.category END,
        has_attachments = excluded.has_attachments,
        snippet = excluded.snippet,
        raw_headers = excluded.raw_headers,
        auth_json = excluded.auth_json,
        unsubscribe_json = excluded.unsubscribe_json,
        body_text = excluded.body_text,
        body_html = excluded.body_html,
        blocks_json = excluded.blocks_json,
        quoted_text = excluded.quoted_text,
        trackers_json = excluded.trackers_json,
        otp_code = excluded.otp_code,
        tracking_json = excluded.tracking_json,
        calendar_json = excluded.calendar_json,
        links_json = excluded.links_json,
        attachments_json = excluded.attachments_json
    `).run(
      accountId,
      folder,
      role,
      msg.uid,
      msg.subject,
      msg.fromName,
      msg.fromEmail,
      JSON.stringify(msg.toList),
      JSON.stringify(msg.ccList),
      msg.date,
      msg.dateMs,
      msg.messageId,
      msg.inReplyTo,
      msg.references,
      threadKey,
      msg.isRead ? 1 : 0,
      msg.isStarred ? 1 : 0,
      category,
      msg.attachments.length > 0 ? 1 : 0,
      msg.size,
      msg.snippet,
      msg.rawHeaders || '',
      JSON.stringify(msg.authStatus ?? null),
      JSON.stringify(msg.unsubscribe ?? null),
      msg.text,
      msg.html || '',
      JSON.stringify(rich.blocks),
      rich.quotedText,
      JSON.stringify(rich.trackersBlocked),
      rich.otpCode,
      JSON.stringify(rich.tracking),
      JSON.stringify(calendarInvite),
      JSON.stringify(msg.links ?? []),
      JSON.stringify(msg.attachments),
    )
  }

  private mapRow(row: Record<string, any>, senderRules?: Map<string, SenderRule>): CachedMessage {
    const subject = String(row.subject || '(No subject)')
    const threadKey = String(row.thread_key || '') || computeThreadKey({
      subject,
      messageId: String(row.message_id || ''),
      inReplyTo: String(row.in_reply_to || ''),
      references: String(row.references_hdr || ''),
    })
    const fromEmail = String(row.from_email || '')
    const lowerEmail = fromEmail.trim().toLowerCase()
    const domain = extractDomain(lowerEmail)
    const rule = senderRules?.get(lowerEmail) ?? (domain ? senderRules?.get(`@${domain}`) : undefined)
    const bodyText = row.body_text === null || row.body_text === undefined ? null : String(row.body_text)
    const bodyHtml = row.body_html === null || row.body_html === undefined ? null : String(row.body_html)
    let blocks = parseJsonArray<NativeContentBlock>(row.blocks_json)
    let quotedText = String(row.quoted_text || '')
    let trackersBlocked = parseJsonArray<string>(row.trackers_json)
    let otpCode = row.otp_code ? String(row.otp_code) : null
    let tracking = parseJsonObject<PackageTrackingMatch>(row.tracking_json)
    if (blocks.length === 0 && (bodyText || bodyHtml)) {
      const rich = buildRichNativeBody({ subject, text: bodyText || '', html: bodyHtml || '' })
      blocks = rich.blocks
      quotedText = rich.quotedText
      trackersBlocked = rich.trackersBlocked
      otpCode = rich.otpCode
      tracking = rich.tracking
    }

    return {
      accountId: String(row.account_id),
      folder: String(row.folder),
      role: row.role as FolderRole,
      uid: Number(row.uid),
      subject,
      customTitle: row.custom_title ? String(row.custom_title) : null,
      threadNote: row.thread_note ? String(row.thread_note) : null,
      fromName: String(row.from_name || fromEmail || 'Unknown'),
      fromEmail,
      toList: parseJsonArray<string>(row.to_json),
      ccList: parseJsonArray<string>(row.cc_json),
      date: String(row.date_iso || ''),
      dateMs: Number(row.date_ms || 0),
      messageId: String(row.message_id || ''),
      inReplyTo: String(row.in_reply_to || ''),
      references: String(row.references_hdr || ''),
      threadKey,
      threadCount: Number(row.thread_count || 1),
      threadParticipants: row.thread_participants
        ? String(row.thread_participants).split('||').filter(Boolean)
        : [String(row.from_name || fromEmail || 'Unknown')],
      isRead: Number(row.is_read) === 1,
      isStarred: Number(row.is_starred) === 1,
      isPinned: Number(row.is_pinned) === 1,
      isSetAside: Number(row.is_set_aside) === 1,
      isMuted: Number(row.is_muted) === 1,
      isVip: Boolean(rule?.isVip),
      category: (row.category || 'people') as MessageCategory,
      gatekeeperState: (row.gatekeeper_state || 'approved') as GatekeeperDecision,
      hasAttachments: Number(row.has_attachments) === 1,
      size: Number(row.size || 0),
      snippet: String(row.snippet || ''),
      rawHeaders: row.raw_headers === null || row.raw_headers === undefined ? null : String(row.raw_headers),
      authStatus: parseJsonObject<MessageAuthStatus>(row.auth_json),
      unsubscribe: parseJsonObject<UnsubscribeInfo>(row.unsubscribe_json),
      snoozedUntilMs: row.snoozed_until_ms === null || row.snoozed_until_ms === undefined ? null : Number(row.snoozed_until_ms),
      bodyText,
      bodyHtml,
      blocks,
      quotedText,
      trackersBlocked,
      otpCode,
      tracking,
      calendarInvite: parseJsonObject<ParsedCalendarInvite>(row.calendar_json),
      links: parseJsonArray<ParsedLink>(row.links_json),
      attachments: parseJsonArray<{ filename: string, contentType: string, size: number }>(row.attachments_json),
      labels: [],
    }
  }

  private attachLabelsToMessages(list: CachedMessage[]): void {
    if (list.length === 0)
      return
    const rows = this.db.prepare(`
      SELECT ml.account_id, ml.folder, ml.uid, l.id, l.name, l.color
      FROM message_labels ml
      INNER JOIN labels l ON l.id = ml.label_id
    `).all() as Array<{ account_id: string, folder: string, uid: number, id: string, name: string, color: string }>
    if (rows.length === 0)
      return
    const byKey = new Map<string, Array<{ id: string, name: string, color: string }>>()
    for (const r of rows) {
      const k = `${r.account_id}:${r.folder}:${r.uid}`
      const arr = byKey.get(k) ?? []
      arr.push({ id: String(r.id), name: String(r.name), color: String(r.color) })
      byKey.set(k, arr)
    }
    for (const msg of list) {
      const found = byKey.get(`${msg.accountId}:${msg.folder}:${msg.uid}`)
      if (found)
        msg.labels = found
    }
  }

  listMessages(query: {
    accountId?: string
    accountIds?: string[]
    role?: FolderRole | 'snoozed' | 'set-aside' | 'feed' | 'paper-trail' | 'all'
    folderName?: string
    splitId?: string
    labelId?: string
    search?: string
    unreadOnly?: boolean
    starredOnly?: boolean
    flat?: boolean
    limit?: number
  } = {}): CachedMessage[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    const parsedSearch = parseSearchQuery(query.search || '')
    const now = Date.now()
    const senderRules = this.getSenderRuleMap()

    if (query.accountIds && query.accountIds.length > 0) {
      clauses.push(`m.account_id IN (${query.accountIds.map(() => '?').join(', ')})`)
      params.push(...query.accountIds)
    }
    else if (query.accountId && query.accountId !== 'all') {
      clauses.push('m.account_id = ?')
      params.push(query.accountId)
    }
    if (parsedSearch.account) {
      clauses.push('LOWER(m.account_id) LIKE ?')
      params.push(`%${parsedSearch.account}%`)
    }
    if (query.folderName) {
      clauses.push('m.folder = ?')
      params.push(query.folderName)
    }
    else if (parsedSearch.folder) {
      clauses.push('(LOWER(m.folder) LIKE ? OR LOWER(m.role) = ?)')
      params.push(`%${parsedSearch.folder}%`, parsedSearch.folder)
    }
    else if (query.role === 'snoozed' || parsedSearch.isSnoozed) {
      clauses.push('m.snoozed_until_ms IS NOT NULL AND m.snoozed_until_ms > ?')
      params.push(now)
    }
    else if (query.role === 'set-aside') {
      clauses.push('m.is_set_aside = 1')
    }
    else if (query.role === 'feed') {
      clauses.push(`m.category = 'newsletter' AND m.role IN ('inbox', 'archive')`)
    }
    else if (query.role === 'paper-trail') {
      clauses.push(`m.category = 'receipt' AND m.role != 'trash'`)
    }
    else if (query.starredOnly || query.role === 'starred' || parsedSearch.isStarred) {
      clauses.push('(m.is_starred = 1 OR m.is_pinned = 1)')
    }
    else if (query.role && query.role !== 'all') {
      clauses.push('m.role = ?')
      params.push(query.role)
      if (query.role === 'inbox') {
        clauses.push('(m.snoozed_until_ms IS NULL OR m.snoozed_until_ms <= ?)')
        params.push(now)
        clauses.push(`m.gatekeeper_state = 'approved'`)
      }
    }

    if (query.unreadOnly || parsedSearch.isUnread)
      clauses.push('m.is_read = 0')
    else if (parsedSearch.isRead)
      clauses.push('m.is_read = 1')
    if (parsedSearch.isPinned)
      clauses.push('m.is_pinned = 1')
    if (parsedSearch.isMuted)
      clauses.push('m.is_muted = 1')
    if (parsedSearch.category) {
      clauses.push('m.category = ?')
      params.push(parsedSearch.category)
    }
    if (query.labelId) {
      clauses.push(`EXISTS (SELECT 1 FROM message_labels ml WHERE ml.account_id = m.account_id AND ml.folder = m.folder AND ml.uid = m.uid AND ml.label_id = ?)`)
      params.push(query.labelId)
    }
    else if (parsedSearch.label) {
      clauses.push(`EXISTS (SELECT 1 FROM message_labels ml INNER JOIN labels l ON l.id = ml.label_id WHERE ml.account_id = m.account_id AND ml.folder = m.folder AND ml.uid = m.uid AND LOWER(l.name) LIKE ?)`)
      params.push(`%${parsedSearch.label}%`)
    }
    if (parsedSearch.hasAttachment)
      clauses.push('m.has_attachments = 1')
    if (parsedSearch.hasPdf)
      clauses.push(`LOWER(m.attachments_json) LIKE '%.pdf%'`)
    if (parsedSearch.hasImage)
      clauses.push(`(LOWER(m.attachments_json) LIKE '%image/%' OR LOWER(m.attachments_json) LIKE '%.png%' OR LOWER(m.attachments_json) LIKE '%.jpg%')`)
    if (parsedSearch.hasLink)
      clauses.push(`m.links_json != '[]'`)
    if (parsedSearch.hasInvite)
      clauses.push(`(m.calendar_json IS NOT NULL AND m.calendar_json != 'null' OR m.category = 'calendar')`)
    if (parsedSearch.beforeMs) {
      clauses.push('m.date_ms <= ?')
      params.push(parsedSearch.beforeMs)
    }
    if (parsedSearch.afterMs) {
      clauses.push('m.date_ms >= ?')
      params.push(parsedSearch.afterMs)
    }
    if (parsedSearch.largerBytes) {
      clauses.push('m.size >= ?')
      params.push(parsedSearch.largerBytes)
    }
    if (parsedSearch.from) {
      const needle = `%${parsedSearch.from}%`
      clauses.push('(LOWER(m.from_name) LIKE ? OR LOWER(m.from_email) LIKE ?)')
      params.push(needle, needle)
    }
    for (const ex of parsedSearch.excludeFrom ?? []) {
      const needle = `%${ex}%`
      clauses.push('(LOWER(m.from_name) NOT LIKE ? AND LOWER(m.from_email) NOT LIKE ?)')
      params.push(needle, needle)
    }
    if (parsedSearch.to) {
      clauses.push('LOWER(m.to_json) LIKE ?')
      params.push(`%${parsedSearch.to}%`)
    }
    if (parsedSearch.cc) {
      clauses.push('LOWER(m.cc_json) LIKE ?')
      params.push(`%${parsedSearch.cc}%`)
    }
    if (parsedSearch.subject) {
      clauses.push('LOWER(m.subject) LIKE ?')
      params.push(`%${parsedSearch.subject}%`)
    }

    if (parsedSearch.terms.length > 0) {
      const ftsQuery = this.ftsAvailable ? toFtsMatchQuery(parsedSearch.terms) : ''
      if (ftsQuery) {
        clauses.push('m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)')
        params.push(ftsQuery)
      }
      else {
        for (const term of parsedSearch.terms) {
          const needle = `%${term}%`
          clauses.push('(LOWER(m.subject) LIKE ? OR LOWER(m.from_name) LIKE ? OR LOWER(m.from_email) LIKE ? OR LOWER(m.snippet) LIKE ? OR LOWER(COALESCE(m.body_text, \'\')) LIKE ?)')
          params.push(needle, needle, needle, needle, needle)
        }
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.min(Math.max(query.limit ?? 120, 1), 300)
    const orderBy = query.role === 'snoozed'
      ? 'ORDER BY m.snoozed_until_ms ASC'
      : 'ORDER BY m.is_pinned DESC, m.date_ms DESC'

    const fetchLimit = query.splitId && query.splitId !== 'all' ? Math.min(limit * 3, 600) : Math.min(limit * 2, 500)
    const rows = this.db.prepare(`
      SELECT
        m.*,
        tm.custom_title AS custom_title,
        tm.note AS thread_note,
        CASE
          WHEN m.thread_key != '' THEN (
            SELECT COUNT(*) FROM messages t
            WHERE t.account_id = m.account_id AND t.thread_key = m.thread_key
          )
          ELSE 1
        END AS thread_count
      FROM messages m
      LEFT JOIN thread_meta tm ON tm.account_id = m.account_id AND tm.thread_key = m.thread_key
      ${where}
      ${orderBy}
      LIMIT ?
    `).all(...params, fetchLimit) as Array<Record<string, any>>

    let mapped = rows.map(row => this.mapRow(row, senderRules))
    this.attachLabelsToMessages(mapped)

    // Apply Split Inbox filtering when active on Inbox
    if (query.splitId && query.splitId !== 'all' && query.role === 'inbox') {
      const split = this.listSplits().find(s => s.id === query.splitId)
      if (split) {
        mapped = mapped.filter((msg) => {
          const rule = senderRules.get(msg.fromEmail.toLowerCase())
          return messageMatchesSplit({
            category: msg.category,
            fromEmail: msg.fromEmail,
            subject: msg.subject,
            isVip: msg.isVip,
            customSplitId: rule?.customSplitId ?? null,
          }, split)
        })
      }
    }

    // Deduplicate conversation threads (1 clean row per thread with aggregated unread/star/participants)
    if (!query.flat && query.role !== 'snoozed') {
      const seenThreads = new Map<string, CachedMessage>()
      const deduped: CachedMessage[] = []
      for (const msg of mapped) {
        const key = msg.threadKey ? `${msg.accountId}::${msg.threadKey}` : `${msg.accountId}:${msg.folder}:${msg.uid}`
        const existing = seenThreads.get(key)
        if (!existing) {
          seenThreads.set(key, msg)
          deduped.push(msg)
        }
        else {
          if (!msg.isRead)
            existing.isRead = false
          if (msg.isStarred)
            existing.isStarred = true
          if (msg.isPinned)
            existing.isPinned = true
          if (msg.hasAttachments)
            existing.hasAttachments = true
          const name = msg.fromName || msg.fromEmail
          if (name && !existing.threadParticipants.includes(name) && existing.threadParticipants.length < 4)
            existing.threadParticipants.push(name)
        }
      }
      return deduped.slice(0, limit)
    }

    return mapped.slice(0, limit)
  }

  getMessage(accountId: string, folder: string, uid: number): CachedMessage | null {
    const row = this.db.prepare(`
      SELECT m.*, tm.custom_title AS custom_title, tm.note AS thread_note
      FROM messages m
      LEFT JOIN thread_meta tm ON tm.account_id = m.account_id AND tm.thread_key = m.thread_key
      WHERE m.account_id = ? AND m.folder = ? AND m.uid = ?
    `).get(accountId, folder, uid) as Record<string, any> | null
    const mapped = row ? this.mapRow(row, this.getSenderRuleMap()) : null
    if (mapped)
      this.attachLabelsToMessages([mapped])
    return mapped
  }

  getThreadMessages(accountId: string, threadKey: string): CachedMessage[] {
    if (!threadKey)
      return []
    const senderRules = this.getSenderRuleMap()
    const rows = this.db.prepare(`
      SELECT m.*, tm.custom_title AS custom_title, tm.note AS thread_note
      FROM messages m
      LEFT JOIN thread_meta tm ON tm.account_id = m.account_id AND tm.thread_key = m.thread_key
      WHERE m.account_id = ? AND m.thread_key = ?
      ORDER BY m.date_ms ASC
      LIMIT 40
    `).all(accountId, threadKey) as Array<Record<string, any>>
    return rows.map(row => this.mapRow(row, senderRules))
  }

  findMessageByMessageId(messageId: string): CachedMessage | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE message_id = ? LIMIT 1').get(messageId) as Record<string, any> | null
    const mapped = row ? this.mapRow(row, this.getSenderRuleMap()) : null
    if (mapped)
      this.attachLabelsToMessages([mapped])
    return mapped
  }

  // Gatekeeper pending queue
  listGatekeeperPending(accountId = 'all'): CachedMessage[] {
    const clauses = [`gatekeeper_state = 'pending'`, `role = 'inbox'`]
    const params: string[] = []
    if (accountId && accountId !== 'all') {
      clauses.push('account_id = ?')
      params.push(accountId)
    }
    const rows = this.db.prepare(`
      SELECT * FROM messages WHERE ${clauses.join(' AND ')}
      GROUP BY LOWER(from_email)
      ORDER BY date_ms DESC
      LIMIT 25
    `).all(...params) as Array<Record<string, any>>
    return rows.map(r => this.mapRow(r, this.getSenderRuleMap()))
  }

  // Pin / Set Aside / Mute / Thread Rename / Sticky Notes
  setPinned(accountId: string, folder: string, uid: number, pinned: boolean): void {
    this.db.prepare('UPDATE messages SET is_pinned = ? WHERE account_id = ? AND folder = ? AND uid = ?').run(pinned ? 1 : 0, accountId, folder, uid)
  }

  setAside(accountId: string, folder: string, uid: number, aside: boolean): void {
    this.db.prepare('UPDATE messages SET is_set_aside = ? WHERE account_id = ? AND folder = ? AND uid = ?').run(aside ? 1 : 0, accountId, folder, uid)
  }

  setAsideCount(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE is_set_aside = 1').get() as { c?: number } | null)?.c || 0)
  }

  setThreadMeta(accountId: string, threadKey: string, patch: { customTitle?: string | null, note?: string | null, isMuted?: boolean }): void {
    const existing = this.db.prepare('SELECT * FROM thread_meta WHERE account_id = ? AND thread_key = ?').get(accountId, threadKey) as Record<string, any> | null
    const customTitle = patch.customTitle !== undefined ? patch.customTitle : (existing?.custom_title ?? null)
    const note = patch.note !== undefined ? patch.note : (existing?.note ?? null)
    const isMuted = patch.isMuted !== undefined ? (patch.isMuted ? 1 : 0) : Number(existing?.is_muted ?? 0)
    this.db.prepare(`
      INSERT INTO thread_meta (account_id, thread_key, custom_title, note, is_muted, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, thread_key) DO UPDATE SET
        custom_title = excluded.custom_title,
        note = excluded.note,
        is_muted = excluded.is_muted,
        updated_at = excluded.updated_at
    `).run(accountId, threadKey, customTitle, note, isMuted, new Date().toISOString())
    if (patch.isMuted !== undefined)
      this.db.prepare('UPDATE messages SET is_muted = ? WHERE account_id = ? AND thread_key = ?').run(isMuted, accountId, threadKey)
  }

  // Splits CRUD
  listSplits(): SplitInboxDef[] {
    const rows = this.db.prepare('SELECT * FROM split_inboxes ORDER BY position ASC').all() as Array<Record<string, any>>
    const custom = rows.map((row) => {
      const cfg = parseJsonObject<Partial<SplitInboxDef>>(row.config_json) ?? {}
      return {
        id: String(row.id),
        name: String(row.name),
        icon: String(row.icon || 'tray.fill'),
        kind: (row.kind === 'builtin' ? 'builtin' : 'custom') as 'builtin' | 'custom',
        categories: cfg.categories,
        senders: cfg.senders,
        domains: cfg.domains,
        keywords: cfg.keywords,
        onlyVip: cfg.onlyVip,
        autoArchive: cfg.autoArchive,
        position: Number(row.position || 10),
      }
    })
    return [...BUILTIN_SPLITS, ...custom]
  }

  saveCustomSplit(input: Omit<SplitInboxDef, 'kind' | 'position'> & { position?: number }): SplitInboxDef {
    const id = input.id?.trim() || `split-${randomUUID().slice(0, 8)}`
    const def: SplitInboxDef = {
      id,
      name: input.name.trim(),
      icon: input.icon || 'sparkles',
      kind: 'custom',
      categories: input.categories,
      senders: input.senders,
      domains: input.domains,
      keywords: input.keywords,
      onlyVip: input.onlyVip,
      autoArchive: input.autoArchive,
      position: input.position ?? 10,
    }
    this.db.prepare(`
      INSERT INTO split_inboxes (id, name, icon, kind, config_json, position)
      VALUES (?, ?, ?, 'custom', ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        icon = excluded.icon,
        config_json = excluded.config_json,
        position = excluded.position
    `).run(def.id, def.name, def.icon, JSON.stringify(def), def.position)
    return def
  }

  deleteCustomSplit(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM split_inboxes WHERE id = ? AND kind = 'custom'`).run(id)
    return Number(res.changes || 0) > 0
  }

  splitUnreadCounts(accountId = 'all'): Record<string, number> {
    const inboxMsgs = this.listMessages({ accountId, role: 'inbox', unreadOnly: true, limit: 300 })
    const senderRules = this.getSenderRuleMap()
    const out: Record<string, number> = {}
    for (const split of this.listSplits()) {
      out[split.id] = inboxMsgs.filter(m =>
        messageMatchesSplit({
          category: m.category,
          fromEmail: m.fromEmail,
          subject: m.subject,
          isVip: m.isVip,
          customSplitId: senderRules.get(m.fromEmail.toLowerCase())?.customSplitId ?? null,
        }, split),
      ).length
    }
    return out
  }

  // Rules CRUD
  listMailRules(): MailRuleDef[] {
    const rows = this.db.prepare('SELECT * FROM mail_rules ORDER BY created_at DESC').all() as Array<Record<string, any>>
    return rows.map((row) => {
      const cfg = parseJsonObject<Partial<MailRuleDef>>(row.config_json) ?? {}
      return {
        id: String(row.id),
        name: String(row.name),
        enabled: Number(row.enabled) === 1,
        matchFrom: cfg.matchFrom,
        matchDomain: cfg.matchDomain,
        matchSubject: cfg.matchSubject,
        actionCategory: cfg.actionCategory,
        actionSplitId: cfg.actionSplitId,
        actionArchive: cfg.actionArchive,
        actionPin: cfg.actionPin,
        actionMarkRead: cfg.actionMarkRead,
        actionMute: cfg.actionMute,
        createdAt: String(row.created_at || ''),
      }
    })
  }

  saveMailRule(input: Omit<MailRuleDef, 'id' | 'createdAt'> & { id?: string }): MailRuleDef {
    const id = input.id?.trim() || randomUUID()
    const createdAt = new Date().toISOString()
    const rule: MailRuleDef = { ...input, id, createdAt }
    this.db.prepare(`
      INSERT INTO mail_rules (id, name, enabled, config_json, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled, config_json = excluded.config_json
    `).run(rule.id, rule.name, rule.enabled ? 1 : 0, JSON.stringify(rule), createdAt)
    return rule
  }

  deleteMailRule(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM mail_rules WHERE id = ?').run(id).changes || 0) > 0
  }

  // Snippets CRUD
  listSnippets(): SnippetTemplate[] {
    const rows = this.db.prepare('SELECT * FROM snippets ORDER BY name ASC').all() as Array<Record<string, any>>
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      shortcut: String(r.shortcut || ''),
      subject: String(r.subject || ''),
      body: String(r.body || ''),
      toDefault: String(r.to_default || ''),
      ccDefault: String(r.cc_default || ''),
      updatedAt: String(r.updated_at || ''),
    }))
  }

  saveSnippet(input: {
    id?: string
    name: string
    shortcut?: string
    subject?: string
    body: string
    toDefault?: string
    ccDefault?: string
  }): SnippetTemplate {
    const id = input.id?.trim() || randomUUID()
    const updatedAt = new Date().toISOString()
    const shortcut = input.shortcut ?? ''
    const subject = input.subject ?? ''
    const toDefault = input.toDefault ?? ''
    const ccDefault = input.ccDefault ?? ''
    this.db.prepare(`
      INSERT INTO snippets (id, name, shortcut, subject, body, to_default, cc_default, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, shortcut = excluded.shortcut, subject = excluded.subject,
        body = excluded.body, to_default = excluded.to_default, cc_default = excluded.cc_default,
        updated_at = excluded.updated_at
    `).run(id, input.name, shortcut, subject, input.body, toDefault, ccDefault, updatedAt)
    return { id, name: input.name, shortcut, subject, body: input.body, toDefault, ccDefault, updatedAt }
  }

  deleteSnippet(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM snippets WHERE id = ?').run(id).changes || 0) > 0
  }

  // Follow-up Reminders ("Remind me if no reply")
  listFollowUps(): FollowUpReminder[] {
    const rows = this.db.prepare(`SELECT * FROM follow_up_reminders WHERE status IN ('pending', 'due') ORDER BY remind_at_ms ASC`).all() as Array<Record<string, any>>
    return rows.map(r => ({
      id: String(r.id),
      accountId: String(r.account_id),
      threadKey: String(r.thread_key),
      subject: String(r.subject || ''),
      recipientEmail: String(r.recipient_email || ''),
      remindAtMs: Number(r.remind_at_ms),
      status: r.status as FollowUpReminder['status'],
      createdAt: String(r.created_at || ''),
    }))
  }

  createFollowUp(input: { accountId: string, threadKey: string, subject: string, recipientEmail: string, remindAtMs: number }): FollowUpReminder {
    const id = randomUUID()
    const createdAt = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO follow_up_reminders (id, account_id, thread_key, subject, recipient_email, remind_at_ms, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, input.accountId, input.threadKey, input.subject, input.recipientEmail, input.remindAtMs, createdAt)
    return { id, ...input, status: 'pending', createdAt }
  }

  resolveFollowUpByThread(accountId: string, threadKey: string): number {
    return Number(
      this.db.prepare(`UPDATE follow_up_reminders SET status = 'resolved' WHERE account_id = ? AND thread_key = ? AND status IN ('pending', 'due')`).run(accountId, threadKey).changes || 0,
    )
  }

  dismissFollowUp(id: string): boolean {
    return Number(this.db.prepare(`UPDATE follow_up_reminders SET status = 'dismissed' WHERE id = ?`).run(id).changes || 0) > 0
  }

  wakeDueFollowUps(now = Date.now()): FollowUpReminder[] {
    const rows = this.db.prepare(`SELECT * FROM follow_up_reminders WHERE status = 'pending' AND remind_at_ms <= ?`).all(now) as Array<Record<string, any>>
    if (rows.length === 0)
      return []
    this.db.prepare(`UPDATE follow_up_reminders SET status = 'due' WHERE status = 'pending' AND remind_at_ms <= ?`).run(now)
    return rows.map(r => ({
      id: String(r.id),
      accountId: String(r.account_id),
      threadKey: String(r.thread_key),
      subject: String(r.subject || ''),
      recipientEmail: String(r.recipient_email || ''),
      remindAtMs: Number(r.remind_at_ms),
      status: 'due',
      createdAt: String(r.created_at || ''),
    }))
  }

  // Contact Insights Profile + Private Notes
  getContactProfile(email: string): ContactProfile {
    const clean = email.trim().toLowerCase()
    const domain = extractDomain(clean)
    const rules = this.getSenderRuleMap()
    const rule = rules.get(clean) ?? (domain ? rules.get(`@${domain}`) : undefined)
    const noteRow = this.db.prepare('SELECT note FROM contact_notes WHERE email = ?').get(clean) as { note?: string } | null
    const recentRows = this.db.prepare(`
      SELECT m.*, tm.custom_title AS custom_title, tm.note AS thread_note
      FROM messages m
      LEFT JOIN thread_meta tm ON tm.account_id = m.account_id AND tm.thread_key = m.thread_key
      WHERE LOWER(m.from_email) = ? OR LOWER(m.to_json) LIKE ?
      ORDER BY m.date_ms DESC
      LIMIT 12
    `).all(clean, `%${clean}%`) as Array<Record<string, any>>
    const recentMessages = recentRows.map(r => this.mapRow(r, rules))
    const sharedAttachments: ContactProfile['sharedAttachments'] = []
    for (const msg of recentMessages) {
      msg.attachments.forEach((att, index) => {
        if (sharedAttachments.length < 10) {
          sharedAttachments.push({
            accountId: msg.accountId,
            folder: msg.folder,
            uid: msg.uid,
            index,
            filename: att.filename,
            size: att.size,
            dateMs: msg.dateMs,
          })
        }
      })
    }
    const countRow = this.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE LOWER(from_email) = ?').get(clean) as { c?: number } | null
    return {
      email: clean,
      name: recentMessages.find(m => m.fromEmail.toLowerCase() === clean)?.fromName || clean,
      domain,
      messageCount: Number(countRow?.c || recentMessages.length),
      isVip: Boolean(rule?.isVip),
      gatekeeper: rule?.gatekeeper ?? 'approved',
      categoryOverride: rule?.categoryOverride ?? null,
      autoArchive: Boolean(rule?.autoArchive),
      note: String(noteRow?.note || ''),
      recentMessages: recentMessages.slice(0, 6),
      sharedAttachments,
    }
  }

  saveContactNote(email: string, note: string): void {
    const clean = email.trim().toLowerCase()
    this.db.prepare(`
      INSERT INTO contact_notes (email, note, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(email) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at
    `).run(clean, note, new Date().toISOString())
  }

  // Subscriptions & Newsletters Hub
  listSubscriptions(accountId = 'all'): SubscriptionSummary[] {
    const clause = accountId && accountId !== 'all' ? 'AND account_id = ?' : ''
    const params = accountId && accountId !== 'all' ? [accountId] : []
    const rows = this.db.prepare(`
      SELECT account_id, folder, uid, from_name, from_email, date_ms, is_read, unsubscribe_json
      FROM messages
      WHERE (category = 'newsletter' OR (unsubscribe_json IS NOT NULL AND unsubscribe_json != 'null'))
        AND role != 'trash'
        ${clause}
      ORDER BY date_ms DESC
      LIMIT 600
    `).all(...params) as Array<Record<string, any>>

    const bySender = new Map<string, SubscriptionSummary>()
    for (const r of rows) {
      const email = String(r.from_email || '').trim().toLowerCase()
      if (!email)
        continue
      const existing = bySender.get(email)
      const unsub = parseJsonObject<UnsubscribeInfo>(r.unsubscribe_json)
      if (!existing) {
        bySender.set(email, {
          senderEmail: email,
          senderName: String(r.from_name || email),
          domain: extractDomain(email),
          count: 1,
          unreadCount: Number(r.is_read) === 0 ? 1 : 0,
          latestDateMs: Number(r.date_ms || 0),
          unsubscribe: unsub,
          latestRef: { accountId: String(r.account_id), folder: String(r.folder), uid: Number(r.uid) },
        })
      }
      else {
        existing.count++
        if (Number(r.is_read) === 0)
          existing.unreadCount++
        if (!existing.unsubscribe && unsub)
          existing.unsubscribe = unsub
      }
    }
    return [...bySender.values()].sort((a, b) => b.count - a.count).slice(0, 60)
  }

  // Files & Attachments Hub
  listFilesHub(accountId = 'all', q = ''): HubFileItem[] {
    const clause = accountId && accountId !== 'all' ? 'AND account_id = ?' : ''
    const params = accountId && accountId !== 'all' ? [accountId] : []
    const rows = this.db.prepare(`
      SELECT account_id, folder, uid, subject, from_name, from_email, date_ms, attachments_json
      FROM messages
      WHERE has_attachments = 1 AND attachments_json != '[]' AND role != 'trash' ${clause}
      ORDER BY date_ms DESC
      LIMIT 200
    `).all(...params) as Array<Record<string, any>>
    const needle = q.trim().toLowerCase()
    const items: HubFileItem[] = []
    for (const r of rows) {
      const atts = parseJsonArray<{ filename: string, contentType: string, size: number }>(r.attachments_json)
      atts.forEach((att, index) => {
        if (needle && !att.filename.toLowerCase().includes(needle) && !String(r.subject || '').toLowerCase().includes(needle) && !String(r.from_name || '').toLowerCase().includes(needle))
          return
        items.push({
          accountId: String(r.account_id),
          folder: String(r.folder),
          uid: Number(r.uid),
          index,
          filename: att.filename,
          contentType: att.contentType,
          size: att.size,
          subject: String(r.subject || ''),
          fromName: String(r.from_name || ''),
          fromEmail: String(r.from_email || ''),
          dateMs: Number(r.date_ms || 0),
        })
      })
    }
    return items.slice(0, 120)
  }

  // Calendar events extracted from synced messages
  listCalendarInvites(daysAhead = 14): ParsedCalendarInvite[] {
    const now = Date.now() - 86_400_000
    const cutoff = Date.now() + daysAhead * 86_400_000
    const rows = this.db.prepare(`
      SELECT calendar_json FROM messages
      WHERE calendar_json IS NOT NULL AND calendar_json != 'null'
      ORDER BY date_ms DESC
      LIMIT 100
    `).all() as Array<{ calendar_json: string }>
    const byUid = new Map<string, ParsedCalendarInvite>()
    for (const r of rows) {
      const inv = parseJsonObject<ParsedCalendarInvite>(r.calendar_json)
      if (!inv)
        continue
      if (inv.endMs < now || inv.startMs > cutoff)
        continue
      if (!byUid.has(inv.uid))
        byUid.set(inv.uid, inv)
    }
    return [...byUid.values()].sort((a, b) => a.startMs - b.startMs)
  }

  // AI Cache
  getThreadAiCache(threadKey: string, latestUid?: number): CachedThreadAi | null {
    const row = this.db.prepare('SELECT * FROM ai_cache WHERE thread_key = ?').get(threadKey) as Record<string, any> | null
    if (!row)
      return null
    if (latestUid !== undefined && Number(row.latest_uid) !== latestUid)
      return null
    return {
      threadKey: String(row.thread_key),
      latestUid: Number(row.latest_uid),
      summary: parseJsonObject<ThreadSummaryResult>(row.summary_json),
      instantReplies: parseJsonArray<string>(row.instant_replies_json),
      autoDraft: row.auto_draft ? String(row.auto_draft) : null,
      updatedAt: String(row.updated_at || ''),
    }
  }

  saveThreadAiCache(entry: {
    threadKey: string
    latestUid: number
    summary?: ThreadSummaryResult | null
    instantReplies?: string[]
    autoDraft?: string | null
  }): void {
    const existing = this.getThreadAiCache(entry.threadKey)
    this.db.prepare(`
      INSERT INTO ai_cache (thread_key, latest_uid, summary_json, instant_replies_json, auto_draft, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_key) DO UPDATE SET
        latest_uid = excluded.latest_uid,
        summary_json = excluded.summary_json,
        instant_replies_json = excluded.instant_replies_json,
        auto_draft = excluded.auto_draft,
        updated_at = excluded.updated_at
    `).run(
      entry.threadKey,
      entry.latestUid,
      JSON.stringify(entry.summary !== undefined ? entry.summary : (existing?.summary ?? null)),
      JSON.stringify(entry.instantReplies !== undefined ? entry.instantReplies : (existing?.instantReplies ?? [])),
      entry.autoDraft !== undefined ? entry.autoDraft : (existing?.autoDraft ?? null),
      new Date().toISOString(),
    )
  }

  getSentBodySamples(limit = 12): string[] {
    const rows = this.db.prepare(`SELECT COALESCE(body_text, snippet) AS txt FROM messages WHERE role = 'sent' AND COALESCE(body_text, snippet) != '' ORDER BY date_ms DESC LIMIT ?`).all(limit) as Array<{ txt?: string }>
    return rows.map(r => String(r.txt || '').trim()).filter(Boolean)
  }

  // Offline Pending IMAP Operations Queue
  enqueuePendingOp(accountId: string, opType: PendingImapOp['opType'], payload: unknown): PendingImapOp | null {
    if (this.isClosed)
      return null
    const id = randomUUID()
    const createdAt = new Date().toISOString()
    const payloadJson = JSON.stringify(payload)
    this.db.prepare(`
      INSERT INTO pending_ops (id, account_id, op_type, payload_json, retry_count, created_at)
      VALUES (?, ?, ?, ?, 0, ?)
    `).run(id, accountId, opType, payloadJson, createdAt)
    return { id, accountId, opType, payloadJson, retryCount: 0, lastError: null, createdAt }
  }

  listPendingOps(limit = 50): PendingImapOp[] {
    const rows = this.db.prepare('SELECT * FROM pending_ops ORDER BY created_at ASC LIMIT ?').all(limit) as Array<Record<string, any>>
    return rows.map(r => ({
      id: String(r.id),
      accountId: String(r.account_id),
      opType: r.op_type as PendingImapOp['opType'],
      payloadJson: String(r.payload_json),
      retryCount: Number(r.retry_count || 0),
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: String(r.created_at || ''),
    }))
  }

  markPendingOpDone(id: string): void {
    this.db.prepare('DELETE FROM pending_ops WHERE id = ?').run(id)
  }

  markPendingOpFailed(id: string, error: string): void {
    this.db.prepare('UPDATE pending_ops SET retry_count = retry_count + 1, last_error = ? WHERE id = ?').run(error, id)
  }

  pendingOpsCount(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS c FROM pending_ops').get() as { c?: number } | null)?.c || 0)
  }

  // Saved Searches
  listSavedSearches(): SavedSearch[] {
    const rows = this.db.prepare('SELECT * FROM saved_searches ORDER BY created_at DESC LIMIT 20').all() as Array<Record<string, any>>
    return rows.map(r => ({ id: String(r.id), name: String(r.name), query: String(r.query), createdAt: String(r.created_at) }))
  }

  saveSearch(name: string, query: string): SavedSearch {
    const id = randomUUID()
    const createdAt = new Date().toISOString()
    this.db.prepare('INSERT INTO saved_searches (id, name, query, created_at) VALUES (?, ?, ?, ?)').run(id, name.trim(), query.trim(), createdAt)
    return { id, name: name.trim(), query: query.trim(), createdAt }
  }

  deleteSavedSearch(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM saved_searches WHERE id = ?').run(id).changes || 0) > 0
  }

  setSnooze(accountId: string, folder: string, uid: number, untilMs: number | null): void {
    this.db.prepare(
      'UPDATE messages SET snoozed_until_ms = ? WHERE account_id = ? AND folder = ? AND uid = ?',
    ).run(untilMs, accountId, folder, uid)
  }

  wakeDueSnoozed(now = Date.now()): CachedMessage[] {
    const dueRows = this.db.prepare(
      'SELECT * FROM messages WHERE snoozed_until_ms IS NOT NULL AND snoozed_until_ms <= ?',
    ).all(now) as Array<Record<string, any>>
    if (dueRows.length === 0)
      return []
    this.db.prepare(
      'UPDATE messages SET snoozed_until_ms = NULL, is_read = 0 WHERE snoozed_until_ms IS NOT NULL AND snoozed_until_ms <= ?',
    ).run(now)
    return dueRows.map(row => this.mapRow({ ...row, snoozed_until_ms: null, is_read: 0 }))
  }

  snoozedCount(now = Date.now()): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) AS c FROM messages WHERE snoozed_until_ms IS NOT NULL AND snoozed_until_ms > ?',
    ).get(now) as { c?: number } | null
    return Number(row?.c || 0)
  }

  getUnreadMessagesByAccount(accountId: string, role: FolderRole = 'inbox'): Array<{ folder: string, uid: number }> {
    const rows = this.db.prepare(
      'SELECT folder, uid FROM messages WHERE account_id = ? AND role = ? AND is_read = 0',
    ).all(accountId, role) as Array<{ folder: string, uid: number }>
    return rows.map(row => ({ folder: String(row.folder), uid: Number(row.uid) }))
  }

  markRoleRead(accountId: string, role: FolderRole = 'inbox'): number {
    const res = this.db.prepare(
      'UPDATE messages SET is_read = 1 WHERE account_id = ? AND role = ? AND is_read = 0',
    ).run(accountId, role)
    return Number(res.changes || 0)
  }

  clearRole(accountId: string, role: FolderRole): number {
    const res = this.db.prepare(
      'DELETE FROM messages WHERE account_id = ? AND role = ?',
    ).run(accountId, role)
    return Number(res.changes || 0)
  }

  updateFlags(accountId: string, folder: string, uid: number, patch: { isRead?: boolean, isStarred?: boolean }): void {
    const sets: string[] = []
    const params: Array<string | number> = []
    if (typeof patch.isRead === 'boolean') {
      sets.push('is_read = ?')
      params.push(patch.isRead ? 1 : 0)
    }
    if (typeof patch.isStarred === 'boolean') {
      sets.push('is_starred = ?')
      params.push(patch.isStarred ? 1 : 0)
    }
    if (sets.length === 0)
      return
    this.db.prepare(
      `UPDATE messages SET ${sets.join(', ')} WHERE account_id = ? AND folder = ? AND uid = ?`,
    ).run(...params, accountId, folder, uid)
  }

  moveCachedMessage(accountId: string, fromFolder: string, uid: number, targetFolder: string, targetRole: FolderRole): void {
    this.db.prepare(
      'UPDATE messages SET folder = ?, role = ?, snoozed_until_ms = NULL WHERE account_id = ? AND folder = ? AND uid = ?',
    ).run(targetFolder, targetRole, accountId, fromFolder, uid)
  }

  deleteCachedMessage(accountId: string, folder: string, uid: number): void {
    this.db.prepare(
      'DELETE FROM messages WHERE account_id = ? AND folder = ? AND uid = ?',
    ).run(accountId, folder, uid)
  }

  searchContacts(query = '', limit = 12): ContactSuggestion[] {
    const q = query.trim().toLowerCase()
    const rows = this.db.prepare(`
      SELECT from_name, from_email, COUNT(*) AS freq
      FROM messages
      WHERE from_email != ''
      GROUP BY LOWER(from_email)
      ORDER BY freq DESC
      LIMIT 300
    `).all() as Array<{ from_name: string, from_email: string, freq: number }>

    const seen = new Map<string, ContactSuggestion>()
    for (const row of rows) {
      const email = String(row.from_email || '').trim()
      if (!email || !email.includes('@'))
        continue
      const key = email.toLowerCase()
      const name = String(row.from_name || email).trim()
      if (q && !key.includes(q) && !name.toLowerCase().includes(q))
        continue
      seen.set(key, { name, email, count: Number(row.freq || 1) })
    }
    return [...seen.values()].slice(0, limit)
  }

  getAccountPrefs(): Record<string, AccountPrefRecord> {
    const rows = this.db.prepare('SELECT * FROM account_prefs').all() as Array<Record<string, any>>
    const out: Record<string, AccountPrefRecord> = {}
    for (const row of rows) {
      out[String(row.account_id)] = {
        signature: String(row.signature || ''),
        workspace: (row.workspace === 'personal' || row.workspace === 'other' ? row.workspace : 'work'),
        displayName: String(row.display_name || ''),
        color: String(row.color || ''),
        aliases: parseJsonArray<string>(row.aliases_json),
        quietHoursStart: String(row.quiet_hours_start || ''),
        quietHoursEnd: String(row.quiet_hours_end || ''),
      }
    }
    return out
  }

  saveAccountSignature(accountId: string, signature: string): void {
    this.saveAccountPrefs(accountId, { signature })
  }

  saveAccountPrefs(accountId: string, patch: Partial<AccountPrefRecord>): void {
    const existing = this.getAccountPrefs()[accountId] ?? {
      signature: '',
      workspace: 'work' as const,
      displayName: '',
      color: '',
      aliases: [],
      quietHoursStart: '',
      quietHoursEnd: '',
    }
    const next = { ...existing, ...patch }
    this.db.prepare(`
      INSERT INTO account_prefs (account_id, signature, workspace, display_name, color, aliases_json, quiet_hours_start, quiet_hours_end, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id) DO UPDATE SET
        signature = excluded.signature,
        workspace = excluded.workspace,
        display_name = excluded.display_name,
        color = excluded.color,
        aliases_json = excluded.aliases_json,
        quiet_hours_start = excluded.quiet_hours_start,
        quiet_hours_end = excluded.quiet_hours_end,
        updated_at = excluded.updated_at
    `).run(
      accountId,
      next.signature,
      next.workspace,
      next.displayName,
      next.color,
      JSON.stringify(next.aliases),
      next.quietHoursStart,
      next.quietHoursEnd,
      new Date().toISOString(),
    )
  }

  // Durable Scheduled & Outbox Queue (never drops emails on transient SMTP failure!)
  listScheduled(): ScheduledEmail[] {
    const rows = this.db.prepare(
      'SELECT * FROM scheduled_sends ORDER BY send_at_ms ASC LIMIT 80',
    ).all() as Array<Record<string, any>>
    return rows.map(row => ({
      id: String(row.id),
      accountId: String(row.account_id),
      fromAlias: String(row.from_alias || ''),
      toText: String(row.to_text),
      ccText: String(row.cc_text || ''),
      bccText: String(row.bcc_text || ''),
      subject: String(row.subject || ''),
      body: String(row.body || ''),
      inReplyTo: String(row.in_reply_to || ''),
      references: String(row.references_hdr || ''),
      attachmentPaths: parseJsonArray<string>(row.attachments_json),
      sendAtMs: Number(row.send_at_ms),
      status: (row.status === 'sending' || row.status === 'failed' ? row.status : 'queued'),
      retryCount: Number(row.retry_count || 0),
      lastError: row.last_error ? String(row.last_error) : null,
      createdAt: String(row.created_at),
    }))
  }

  queueScheduled(input: {
    accountId: string
    fromAlias?: string
    toText: string
    ccText?: string
    bccText?: string
    subject: string
    body: string
    inReplyTo?: string
    references?: string
    attachmentPaths?: string[]
    sendAtMs: number
  }): ScheduledEmail {
    const id = randomUUID()
    const createdAt = new Date().toISOString()
    const fromAlias = (input.fromAlias || '').trim()
    const attachmentPaths = input.attachmentPaths ?? []
    this.db.prepare(`
      INSERT INTO scheduled_sends (
        id, account_id, from_alias, to_text, cc_text, bcc_text, subject, body, in_reply_to, references_hdr,
        attachments_json, send_at_ms, status, retry_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?)
    `).run(
      id,
      input.accountId,
      fromAlias,
      input.toText,
      input.ccText || '',
      input.bccText || '',
      input.subject,
      input.body,
      input.inReplyTo || '',
      input.references || '',
      JSON.stringify(attachmentPaths),
      input.sendAtMs,
      createdAt,
    )
    return {
      id,
      accountId: input.accountId,
      fromAlias,
      toText: input.toText,
      ccText: input.ccText || '',
      bccText: input.bccText || '',
      subject: input.subject,
      body: input.body,
      inReplyTo: input.inReplyTo || '',
      references: input.references || '',
      attachmentPaths,
      sendAtMs: input.sendAtMs,
      status: 'queued',
      retryCount: 0,
      lastError: null,
      createdAt,
    }
  }

  /** Claim due scheduled items without deleting them until delivery succeeds. */
  claimDueScheduled(now = Date.now()): ScheduledEmail[] {
    const due = this.listScheduled().filter(item =>
      item.sendAtMs <= now && (item.status === 'queued' || (item.status === 'failed' && item.retryCount < 5)),
    )
    for (const item of due)
      this.db.prepare(`UPDATE scheduled_sends SET status = 'sending' WHERE id = ?`).run(item.id)
    return due
  }

  markScheduledSent(id: string): void {
    this.db.prepare('DELETE FROM scheduled_sends WHERE id = ?').run(id)
  }

  markScheduledFailed(id: string, error: string): void {
    this.db.prepare(`UPDATE scheduled_sends SET status = 'failed', retry_count = retry_count + 1, last_error = ? WHERE id = ?`).run(error, id)
  }

  resetScheduledForRetry(id: string): ScheduledEmail | null {
    const item = this.listScheduled().find(s => s.id === id)
    if (!item)
      return null
    this.db.prepare(`UPDATE scheduled_sends SET status = 'queued', retry_count = 0, last_error = NULL, send_at_ms = ? WHERE id = ?`).run(Date.now(), id)
    return { ...item, status: 'queued', retryCount: 0, lastError: null, sendAtMs: Date.now() }
  }

  /** Sweep all messages from a sender email into archive or trash locally and return affected refs. */
  sweepSenderMessages(senderEmail: string, targetRole: 'archive' | 'trash'): Array<{ accountId: string, folder: string, uid: number, targetFolder: string }> {
    const clean = senderEmail.trim().toLowerCase()
    if (!clean)
      return []
    const rows = this.db.prepare(`SELECT account_id, folder, uid FROM messages WHERE LOWER(from_email) = ? AND role != ?`).all(clean, targetRole) as Array<{ account_id: string, folder: string, uid: number }>
    const moved: Array<{ accountId: string, folder: string, uid: number, targetFolder: string }> = []
    for (const r of rows) {
      const targetFolder = this.resolveFolderName(r.account_id, targetRole) || (targetRole === 'archive' ? 'Archive' : 'Trash')
      this.moveCachedMessage(r.account_id, r.folder, Number(r.uid), targetFolder, targetRole)
      this.updateFlags(r.account_id, targetFolder, Number(r.uid), { isRead: true })
      moved.push({ accountId: r.account_id, folder: r.folder, uid: Number(r.uid), targetFolder })
    }
    return moved
  }

  /** Export non-secret workspace configuration (Splits, Snippets, Rules, Gatekeeper, Saved Searches). */
  exportPortableBackup(): Record<string, unknown> {
    const senderRules = [...this.getSenderRuleMap().values()]
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      gatekeeperEnabled: this.isGatekeeperEnabled(),
      customSplits: this.listSplits().filter(s => s.kind === 'custom'),
      snippets: this.listSnippets(),
      rules: this.listMailRules(),
      senderRules,
      savedSearches: this.listSavedSearches(),
      labels: this.listLabels().map(l => ({ id: l.id, name: l.name, color: l.color })),
      aiConfig: { ...this.getAiConfig(), hasApiKey: false },
    }
  }

  /** Import a portable JSON backup without overwriting any credentials or secrets. */
  importPortableBackup(raw: Record<string, unknown>): { importedSplits: number, importedSnippets: number, importedRules: number, importedSenders: number, importedLabels: number } {
    let importedSplits = 0
    let importedSnippets = 0
    let importedRules = 0
    let importedSenders = 0

    if (typeof raw.gatekeeperEnabled === 'boolean')
      this.setGatekeeperEnabled(raw.gatekeeperEnabled)

    if (Array.isArray(raw.customSplits)) {
      for (const s of raw.customSplits as Array<Record<string, any>>) {
        if (s?.name) {
          this.saveCustomSplit({
            id: s.id ? String(s.id) : '',
            name: String(s.name),
            icon: s.icon ? String(s.icon) : 'sparkles',
            categories: Array.isArray(s.categories) ? s.categories : undefined,
            senders: Array.isArray(s.senders) ? s.senders.map(String) : undefined,
            domains: Array.isArray(s.domains) ? s.domains.map(String) : undefined,
            keywords: Array.isArray(s.keywords) ? s.keywords.map(String) : undefined,
            onlyVip: Boolean(s.onlyVip),
            autoArchive: Boolean(s.autoArchive),
          })
          importedSplits++
        }
      }
    }
    if (Array.isArray(raw.snippets)) {
      for (const sn of raw.snippets as Array<Record<string, any>>) {
        if (sn?.name && sn?.body) {
          this.saveSnippet({
            id: sn.id ? String(sn.id) : undefined,
            name: String(sn.name),
            shortcut: String(sn.shortcut || ''),
            subject: String(sn.subject || ''),
            body: String(sn.body),
            toDefault: String(sn.toDefault || ''),
            ccDefault: String(sn.ccDefault || ''),
          })
          importedSnippets++
        }
      }
    }
    if (Array.isArray(raw.rules)) {
      for (const rl of raw.rules as Array<Record<string, any>>) {
        if (rl?.name) {
          this.saveMailRule({
            id: rl.id ? String(rl.id) : undefined,
            name: String(rl.name),
            enabled: rl.enabled !== false,
            matchFrom: rl.matchFrom ? String(rl.matchFrom) : undefined,
            matchDomain: rl.matchDomain ? String(rl.matchDomain) : undefined,
            matchSubject: rl.matchSubject ? String(rl.matchSubject) : undefined,
            actionCategory: rl.actionCategory,
            actionSplitId: rl.actionSplitId,
            actionArchive: Boolean(rl.actionArchive),
            actionPin: Boolean(rl.actionPin),
            actionMarkRead: Boolean(rl.actionMarkRead),
            actionMute: Boolean(rl.actionMute),
          })
          importedRules++
        }
      }
    }
    if (Array.isArray(raw.senderRules)) {
      for (const sr of raw.senderRules as Array<Record<string, any>>) {
        if (sr?.senderKey) {
          this.upsertSenderRule({
            senderKey: String(sr.senderKey),
            gatekeeper: sr.gatekeeper === 'blocked' || sr.gatekeeper === 'pending' ? sr.gatekeeper : 'approved',
            categoryOverride: sr.categoryOverride ?? null,
            isVip: Boolean(sr.isVip),
            autoArchive: Boolean(sr.autoArchive),
            customSplitId: sr.customSplitId ?? null,
          })
          importedSenders++
        }
      }
    }
    let importedLabels = 0
    if (Array.isArray(raw.labels)) {
      for (const lb of raw.labels as Array<Record<string, any>>) {
        if (lb?.name) {
          this.saveLabel({
            id: lb.id ? String(lb.id) : undefined,
            name: String(lb.name),
            color: lb.color ? String(lb.color) : '#2563eb',
          })
          importedLabels++
        }
      }
    }
    return { importedSplits, importedSnippets, importedRules, importedSenders, importedLabels }
  }

  /** Kept for backward compatibility with existing callers/tests. */
  takeDueScheduled(now = Date.now()): ScheduledEmail[] {
    const due = this.claimDueScheduled(now)
    for (const item of due)
      this.markScheduledSent(item.id)
    return due
  }

  deleteScheduled(id: string): boolean {
    const res = this.db.prepare('DELETE FROM scheduled_sends WHERE id = ?').run(id)
    return Number(res.changes || 0) > 0
  }

  scheduledCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM scheduled_sends').get() as { c?: number } | null
    return Number(row?.c || 0)
  }

  listDrafts(): LocalDraft[] {
    const rows = this.db.prepare(
      'SELECT * FROM drafts ORDER BY updated_at DESC LIMIT 50',
    ).all() as Array<Record<string, any>>
    return rows.map(row => ({
      id: String(row.id),
      accountId: String(row.account_id || ''),
      fromAlias: String(row.from_alias || ''),
      toText: String(row.to_text || ''),
      ccText: String(row.cc_text || ''),
      bccText: String(row.bcc_text || ''),
      subject: String(row.subject || ''),
      body: String(row.body || ''),
      inReplyTo: String(row.in_reply_to || ''),
      references: String(row.references_hdr || ''),
      attachmentPaths: parseJsonArray<string>(row.attachments_json),
      updatedAt: String(row.updated_at || ''),
    }))
  }

  saveDraft(input: {
    id?: string
    accountId: string
    fromAlias?: string
    toText: string
    ccText?: string
    bccText?: string
    subject: string
    body: string
    inReplyTo?: string
    references?: string
    attachmentPaths?: string[]
  }): LocalDraft {
    const id = input.id?.trim() || randomUUID()
    const updatedAt = new Date().toISOString()
    const fromAlias = (input.fromAlias || '').trim()
    const attachmentPaths = Array.isArray(input.attachmentPaths) ? input.attachmentPaths.filter(Boolean) : []
    this.db.prepare(`
      INSERT INTO drafts (id, account_id, from_alias, to_text, cc_text, bcc_text, subject, body, in_reply_to, references_hdr, attachments_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        account_id = excluded.account_id,
        from_alias = excluded.from_alias,
        to_text = excluded.to_text,
        cc_text = excluded.cc_text,
        bcc_text = excluded.bcc_text,
        subject = excluded.subject,
        body = excluded.body,
        in_reply_to = excluded.in_reply_to,
        references_hdr = excluded.references_hdr,
        attachments_json = excluded.attachments_json,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.accountId,
      fromAlias,
      input.toText,
      input.ccText || '',
      input.bccText || '',
      input.subject,
      input.body,
      input.inReplyTo || '',
      input.references || '',
      JSON.stringify(attachmentPaths),
      updatedAt,
    )
    return {
      id,
      accountId: input.accountId,
      fromAlias,
      toText: input.toText,
      ccText: input.ccText || '',
      bccText: input.bccText || '',
      subject: input.subject,
      body: input.body,
      inReplyTo: input.inReplyTo || '',
      references: input.references || '',
      attachmentPaths,
      updatedAt,
    }
  }

  deleteDraft(id: string): boolean {
    const res = this.db.prepare('DELETE FROM drafts WHERE id = ?').run(id)
    return Number(res.changes || 0) > 0
  }

  draftCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM drafts').get() as { c?: number } | null
    return Number(row?.c || 0)
  }

  countsByAccount(now = Date.now()): Record<string, {
    inboxUnread: number
    inboxTotal: number
    starred: number
    sentTotal: number
    junkTotal: number
    trashTotal: number
  }> {
    const rows = this.db.prepare(`
      SELECT
        account_id,
        SUM(CASE WHEN role = 'inbox' AND gatekeeper_state = 'approved' AND is_read = 0 AND (snoozed_until_ms IS NULL OR snoozed_until_ms <= ?) THEN 1 ELSE 0 END) AS inbox_unread,
        SUM(CASE WHEN role = 'inbox' AND gatekeeper_state = 'approved' AND (snoozed_until_ms IS NULL OR snoozed_until_ms <= ?) THEN 1 ELSE 0 END) AS inbox_total,
        SUM(CASE WHEN is_starred = 1 OR is_pinned = 1 THEN 1 ELSE 0 END) AS starred,
        SUM(CASE WHEN role = 'sent' THEN 1 ELSE 0 END) AS sent_total,
        SUM(CASE WHEN role = 'junk' THEN 1 ELSE 0 END) AS junk_total,
        SUM(CASE WHEN role = 'trash' THEN 1 ELSE 0 END) AS trash_total
      FROM messages
      GROUP BY account_id
    `).all(now, now) as Array<Record<string, any>>

    const out: Record<string, {
      inboxUnread: number
      inboxTotal: number
      starred: number
      sentTotal: number
      junkTotal: number
      trashTotal: number
    }> = {}
    for (const row of rows) {
      out[String(row.account_id)] = {
        inboxUnread: Number(row.inbox_unread || 0),
        inboxTotal: Number(row.inbox_total || 0),
        starred: Number(row.starred || 0),
        sentTotal: Number(row.sent_total || 0),
        junkTotal: Number(row.junk_total || 0),
        trashTotal: Number(row.trash_total || 0),
      }
    }
    return out
  }

  diagnostics(): {
    totalMessages: number
    ftsEnabled: boolean
    pendingOps: number
    scheduledQueued: number
    scheduledFailed: number
    followUpsPending: number
    snippetsCount: number
    splitsCount: number
    rulesCount: number
  } {
    const totalMessages = Number((this.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c?: number } | null)?.c || 0)
    const scheduledFailed = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM scheduled_sends WHERE status = 'failed'`).get() as { c?: number } | null)?.c || 0)
    return {
      totalMessages,
      ftsEnabled: this.ftsAvailable,
      pendingOps: this.pendingOpsCount(),
      scheduledQueued: this.scheduledCount(),
      scheduledFailed,
      followUpsPending: this.listFollowUps().length,
      snippetsCount: this.listSnippets().length,
      splitsCount: this.listSplits().length,
      rulesCount: this.listMailRules().length,
    }
  }

  setSyncStatus(accountId: string, ok: boolean, error: string | null): void {
    this.db.prepare(`
      INSERT INTO sync_status (account_id, ok, last_synced_at, error)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id) DO UPDATE SET
        ok = excluded.ok,
        last_synced_at = excluded.last_synced_at,
        error = excluded.error
    `).run(accountId, ok ? 1 : 0, new Date().toISOString(), error)
  }

  getSyncStatuses(): Record<string, AccountSyncStatus> {
    const rows = this.db.prepare('SELECT account_id, ok, last_synced_at, error FROM sync_status').all() as Array<Record<string, any>>
    const out: Record<string, AccountSyncStatus> = {}
    for (const row of rows) {
      out[String(row.account_id)] = {
        accountId: String(row.account_id),
        ok: Number(row.ok) === 1,
        lastSyncedAt: row.last_synced_at ? String(row.last_synced_at) : null,
        error: row.error ? String(row.error) : null,
      }
    }
    return out
  }

  listLabels(): MailLabel[] {
    const rows = this.db.prepare(`
      SELECT l.id, l.name, l.color, COUNT(ml.uid) AS cnt
      FROM labels l
      LEFT JOIN message_labels ml ON ml.label_id = l.id
      GROUP BY l.id
      ORDER BY l.name ASC
    `).all() as Array<Record<string, any>>
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      color: String(r.color || '#2563eb'),
      count: Number(r.cnt || 0),
    }))
  }

  saveLabel(input: { id?: string, name: string, color?: string }): MailLabel {
    const name = input.name.trim()
    const color = (input.color || '#2563eb').trim()
    const existingByName = this.db.prepare('SELECT id FROM labels WHERE LOWER(name) = LOWER(?)').get(name) as { id?: string } | null
    const id = input.id?.trim() || existingByName?.id || `lbl-${randomUUID().slice(0, 8)}`
    this.db.prepare(`
      INSERT INTO labels (id, name, color, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, color = excluded.color
    `).run(id, name, color, new Date().toISOString())
    return this.listLabels().find(l => l.id === id) ?? { id, name, color, count: 0 }
  }

  deleteLabel(id: string): boolean {
    this.db.prepare('DELETE FROM message_labels WHERE label_id = ?').run(id)
    return Number(this.db.prepare('DELETE FROM labels WHERE id = ?').run(id).changes || 0) > 0
  }

  toggleMessageLabel(accountId: string, folder: string, uid: number, labelId: string): { assigned: boolean, labels: Array<{ id: string, name: string, color: string }> } {
    const exists = this.db.prepare(
      'SELECT 1 AS ok FROM message_labels WHERE account_id = ? AND folder = ? AND uid = ? AND label_id = ?',
    ).get(accountId, folder, uid, labelId) as { ok?: number } | null
    if (exists) {
      this.db.prepare(
        'DELETE FROM message_labels WHERE account_id = ? AND folder = ? AND uid = ? AND label_id = ?',
      ).run(accountId, folder, uid, labelId)
    }
    else {
      this.db.prepare(
        'INSERT OR IGNORE INTO message_labels (account_id, folder, uid, label_id, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(accountId, folder, uid, labelId, new Date().toISOString())
    }
    const rows = this.db.prepare(`
      SELECT l.id, l.name, l.color
      FROM message_labels ml
      INNER JOIN labels l ON l.id = ml.label_id
      WHERE ml.account_id = ? AND ml.folder = ? AND ml.uid = ?
      ORDER BY l.name ASC
    `).all(accountId, folder, uid) as Array<{ id: string, name: string, color: string }>
    return {
      assigned: !exists,
      labels: rows.map(r => ({ id: String(r.id), name: String(r.name), color: String(r.color) })),
    }
  }

  recordTriageEvent(action: string, count = 1): void {
    if (this.isClosed)
      return
    try {
      this.db.prepare('INSERT INTO triage_events (action, count, created_ms) VALUES (?, ?, ?)').run(action, Math.max(1, count), Date.now())
    }
    catch {}
  }

  getInboxAnalytics(now = Date.now()): InboxAnalytics {
    const startOfToday = new Date(now)
    startOfToday.setHours(0, 0, 0, 0)
    const todayMs = startOfToday.getTime()
    const sevenDaysAgo = now - 7 * 86_400_000
    const thirtyDaysAgo = now - 30 * 86_400_000

    const clearedToday = Number((this.db.prepare(
      `SELECT COALESCE(SUM(count), 0) AS c FROM triage_events WHERE action IN ('archive', 'trash', 'sweep', 'split-done') AND created_ms >= ?`,
    ).get(todayMs) as { c?: number } | null)?.c || 0)

    const cleared7d = Number((this.db.prepare(
      `SELECT COALESCE(SUM(count), 0) AS c FROM triage_events WHERE action IN ('archive', 'trash', 'sweep', 'split-done') AND created_ms >= ?`,
    ).get(sevenDaysAgo) as { c?: number } | null)?.c || 0)

    // Compute consecutive-day triage streak
    const recentEvRows = this.db.prepare(
      `SELECT created_ms FROM triage_events WHERE created_ms >= ? ORDER BY created_ms DESC`,
    ).all(thirtyDaysAgo) as Array<{ created_ms: number }>
    const activeDays = new Set<string>()
    for (const r of recentEvRows)
      activeDays.add(new Date(Number(r.created_ms)).toDateString())
    let streakDays = 0
    for (let i = 0; i < 30; i++) {
      const d = new Date(now - i * 86_400_000).toDateString()
      if (activeDays.has(d))
        streakDays++
      else if (i > 0)
        break
    }

    const sent7d = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE role = 'sent' AND date_ms >= ?`).get(sevenDaysAgo) as { c?: number } | null)?.c || 0)
    const received7d = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE role != 'sent' AND date_ms >= ?`).get(sevenDaysAgo) as { c?: number } | null)?.c || 0)

    // Median reply speed across threads that have both received and sent messages
    const replyDeltas: number[] = []
    const sentRows = this.db.prepare(`SELECT account_id, thread_key, date_ms FROM messages WHERE role = 'sent' AND thread_key != '' ORDER BY date_ms DESC LIMIT 80`).all() as Array<{ account_id: string, thread_key: string, date_ms: number }>
    for (const s of sentRows) {
      const prev = this.db.prepare(`
        SELECT MAX(date_ms) AS m FROM messages
        WHERE account_id = ? AND thread_key = ? AND role != 'sent' AND date_ms < ?
      `).get(s.account_id, s.thread_key, s.date_ms) as { m?: number | null } | null
      if (prev?.m) {
        const diffMin = Math.round((Number(s.date_ms) - Number(prev.m)) / 60_000)
        if (diffMin >= 1 && diffMin <= 14 * 24 * 60)
          replyDeltas.push(diffMin)
      }
    }
    replyDeltas.sort((a, b) => a - b)
    const medianReplyMinutes = replyDeltas.length > 0 ? replyDeltas[Math.floor(replyDeltas.length / 2)]! : null

    // Top 5 noisiest senders in last 30 days (excluding sent)
    const noisyRows = this.db.prepare(`
      SELECT LOWER(from_email) AS sender_email, MAX(from_name) AS sender_name,
        COUNT(*) AS total_count,
        SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread_count
      FROM messages
      WHERE role != 'sent' AND from_email != '' AND date_ms >= ?
      GROUP BY LOWER(from_email)
      ORDER BY total_count DESC
      LIMIT 5
    `).all(thirtyDaysAgo) as Array<Record<string, any>>
    const noisySenders = noisyRows.map(r => ({
      senderEmail: String(r.sender_email),
      senderName: String(r.sender_name || r.sender_email),
      totalCount: Number(r.total_count || 0),
      unreadCount: Number(r.unread_count || 0),
    }))

    // Arrival time-of-day histogram
    const arrivalRows = this.db.prepare(`SELECT date_ms FROM messages WHERE role != 'sent' AND date_ms >= ? LIMIT 500`).all(thirtyDaysAgo) as Array<{ date_ms: number }>
    const hourlyBuckets = { morning: 0, afternoon: 0, evening: 0 }
    for (const r of arrivalRows) {
      const h = new Date(Number(r.date_ms)).getHours()
      if (h >= 5 && h < 12)
        hourlyBuckets.morning++
      else if (h >= 12 && h < 18)
        hourlyBuckets.afternoon++
      else
        hourlyBuckets.evening++
    }

    return {
      streakDays,
      clearedToday,
      cleared7d,
      sent7d,
      received7d,
      medianReplyMinutes,
      noisySenders,
      hourlyBuckets,
    }
  }

  getPaperTrailSummary(accountId?: string): {
    items: PaperTrailReceiptItem[]
    totalsByCurrency: Record<string, number>
  } {
    const msgs = this.listMessages({
      accountId: accountId && accountId !== 'all' ? accountId : undefined,
      role: 'paper-trail',
      flat: true,
      limit: 150,
    })
    const items: PaperTrailReceiptItem[] = []
    const totalsByCurrency: Record<string, number> = {}
    for (const m of msgs) {
      const receipt = extractReceiptSummary({
        subject: m.subject,
        fromName: m.fromName,
        fromEmail: m.fromEmail,
        text: m.bodyText || m.snippet || '',
      })
      if (!receipt)
        continue
      items.push({
        accountId: m.accountId,
        folder: m.folder,
        uid: m.uid,
        date: m.date,
        dateMs: m.dateMs,
        subject: m.subject,
        fromEmail: m.fromEmail,
        receipt,
      })
      const delta = receipt.status === 'Refunded' ? -receipt.amount : receipt.amount
      totalsByCurrency[receipt.currency] = Number(((totalsByCurrency[receipt.currency] || 0) + delta).toFixed(2))
    }
    return { items, totalsByCurrency }
  }

  close(): void {
    this.isClosed = true
    this.db.close()
  }
}

export function defaultMailCacheDbPath(dataDir: string): string {
  return join(dataDir, 'mail-cache.db')
}
