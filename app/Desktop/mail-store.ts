import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { FolderRole, ImapFolder, ImapFullMessage, ImapMessageSummary } from './imap-client'
import type { ParsedLink } from './mime'
import { computeThreadKey } from './mime'

export interface CachedFolder {
  accountId: string
  name: string
  role: FolderRole
  delimiter: string
}

export interface CachedMessage {
  accountId: string
  folder: string
  role: FolderRole
  uid: number
  subject: string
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
  isRead: boolean
  isStarred: boolean
  hasAttachments: boolean
  size: number
  snippet: string
  rawHeaders: string | null
  bodyText: string | null
  links: ParsedLink[]
  attachments: Array<{ filename: string, contentType: string, size: number }>
}

export interface LocalDraft {
  id: string
  accountId: string
  toText: string
  ccText: string
  subject: string
  body: string
  inReplyTo: string
  references: string
  updatedAt: string
}

export interface AccountSyncStatus {
  accountId: string
  ok: boolean
  lastSyncedAt: string | null
  error: string | null
}

export interface ParsedSearchFilter {
  from?: string
  to?: string
  subject?: string
  account?: string
  isUnread?: boolean
  isRead?: boolean
  isStarred?: boolean
  hasAttachment?: boolean
  terms: string[]
}

export function parseSearchQuery(raw: string): ParsedSearchFilter {
  const filter: ParsedSearchFilter = { terms: [] }
  if (!raw || !raw.trim())
    return filter

  const tokenRe = /([a-z]+):(?:"([^"]+)"|(\S+))|"([^"]+)"|(\S+)/gi
  let match: RegExpExecArray | null = tokenRe.exec(raw)
  while (match !== null) {
    if (match[1]) {
      const key = match[1].toLowerCase()
      const val = (match[2] ?? match[3] ?? '').trim().toLowerCase()
      if (key === 'from' && val)
        filter.from = val
      else if (key === 'to' && val)
        filter.to = val
      else if (key === 'subject' && val)
        filter.subject = val
      else if (key === 'account' && val)
        filter.account = val
      else if (key === 'is') {
        if (val === 'unread')
          filter.isUnread = true
        else if (val === 'read')
          filter.isRead = true
        else if (val === 'starred')
          filter.isStarred = true
      }
      else if (key === 'has' && (val === 'attachment' || val === 'attachments')) {
        filter.hasAttachment = true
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

function parseJsonArray<T>(raw: string | null): T[] {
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

export class MailCacheStore {
  private db: Database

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
        has_attachments INTEGER NOT NULL DEFAULT 0,
        size INTEGER NOT NULL DEFAULT 0,
        snippet TEXT NOT NULL DEFAULT '',
        raw_headers TEXT,
        body_text TEXT,
        links_json TEXT NOT NULL DEFAULT '[]',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (account_id, folder, uid)
      );

      CREATE TABLE IF NOT EXISTS drafts (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL DEFAULT '',
        to_text TEXT NOT NULL DEFAULT '',
        cc_text TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        in_reply_to TEXT NOT NULL DEFAULT '',
        references_hdr TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_status (
        account_id TEXT PRIMARY KEY,
        ok INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        error TEXT
      );
    `)

    // Smoothly upgrade pre-existing local mail-cache.db files on Chris's machine.
    this.ensureColumn('messages', 'thread_key', `TEXT NOT NULL DEFAULT ''`)
    this.ensureColumn('messages', 'raw_headers', 'TEXT')
    this.ensureColumn('messages', 'links_json', `TEXT NOT NULL DEFAULT '[]'`)

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_role_date ON messages (role, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_account_role_date ON messages (account_id, role, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_starred ON messages (is_starred, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (account_id, thread_key, date_ms ASC);
    `)
  }

  saveFolders(accountId: string, folders: ImapFolder[]): void {
    const clear = this.db.prepare('DELETE FROM folders WHERE account_id = ?')
    const insert = this.db.prepare('INSERT OR REPLACE INTO folders (account_id, name, role, delimiter) VALUES (?, ?, ?, ?)')
    const tx = this.db.transaction(() => {
      clear.run(accountId)
      for (const folder of folders)
        insert.run(accountId, folder.name, folder.role, folder.delimiter)
    })
    tx()
  }

  getFolders(accountId: string): CachedFolder[] {
    const rows = this.db.prepare(
      'SELECT account_id, name, role, delimiter FROM folders WHERE account_id = ? ORDER BY name ASC',
    ).all(accountId) as Array<{ account_id: string, name: string, role: FolderRole, delimiter: string }>
    return rows.map(row => ({
      accountId: row.account_id,
      name: row.name,
      role: row.role,
      delimiter: row.delimiter,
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

  upsertSummaries(accountId: string, folder: string, role: FolderRole, items: ImapMessageSummary[]): ImapMessageSummary[] {
    const existingRows = this.db.prepare(
      'SELECT uid FROM messages WHERE account_id = ? AND folder = ?',
    ).all(accountId, folder) as Array<{ uid: number }>
    const existingUids = new Set(existingRows.map(row => Number(row.uid)))
    const newlyArrivedUnread: ImapMessageSummary[] = []

    const stmt = this.db.prepare(`
      INSERT INTO messages (
        account_id, folder, role, uid, subject, from_name, from_email,
        to_json, cc_json, date_iso, date_ms, message_id, in_reply_to, references_hdr, thread_key,
        is_read, is_starred, has_attachments, size, snippet
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        if (!existingUids.has(item.uid) && !item.isRead && role === 'inbox')
          newlyArrivedUnread.push(item)
        const threadKey = item.threadKey || computeThreadKey({
          subject: item.subject,
          messageId: item.messageId,
          inReplyTo: item.inReplyTo,
          references: item.references,
        })
        stmt.run(
          accountId,
          folder,
          role,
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
          item.isRead ? 1 : 0,
          item.isStarred ? 1 : 0,
          item.hasAttachments ? 1 : 0,
          item.size,
          item.snippet || '',
        )
      }
      if (uids.length > 0) {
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
    this.db.prepare(`
      INSERT INTO messages (
        account_id, folder, role, uid, subject, from_name, from_email,
        to_json, cc_json, date_iso, date_ms, message_id, in_reply_to, references_hdr, thread_key,
        is_read, is_starred, has_attachments, size, snippet, raw_headers, body_text, links_json, attachments_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, folder, uid) DO UPDATE SET
        thread_key = excluded.thread_key,
        is_read = excluded.is_read,
        is_starred = excluded.is_starred,
        has_attachments = excluded.has_attachments,
        snippet = excluded.snippet,
        raw_headers = excluded.raw_headers,
        body_text = excluded.body_text,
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
      msg.attachments.length > 0 ? 1 : 0,
      msg.size,
      msg.snippet,
      msg.rawHeaders || '',
      msg.text,
      JSON.stringify(msg.links ?? []),
      JSON.stringify(msg.attachments),
    )
  }

  private mapRow(row: Record<string, any>): CachedMessage {
    const subject = String(row.subject || '(No subject)')
    const threadKey = String(row.thread_key || '') || computeThreadKey({
      subject,
      messageId: String(row.message_id || ''),
      inReplyTo: String(row.in_reply_to || ''),
      references: String(row.references_hdr || ''),
    })
    return {
      accountId: String(row.account_id),
      folder: String(row.folder),
      role: row.role as FolderRole,
      uid: Number(row.uid),
      subject,
      fromName: String(row.from_name || row.from_email || 'Unknown'),
      fromEmail: String(row.from_email || ''),
      toList: parseJsonArray<string>(row.to_json),
      ccList: parseJsonArray<string>(row.cc_json),
      date: String(row.date_iso || ''),
      dateMs: Number(row.date_ms || 0),
      messageId: String(row.message_id || ''),
      inReplyTo: String(row.in_reply_to || ''),
      references: String(row.references_hdr || ''),
      threadKey,
      threadCount: Number(row.thread_count || 1),
      isRead: Number(row.is_read) === 1,
      isStarred: Number(row.is_starred) === 1,
      hasAttachments: Number(row.has_attachments) === 1,
      size: Number(row.size || 0),
      snippet: String(row.snippet || ''),
      rawHeaders: row.raw_headers === null || row.raw_headers === undefined ? null : String(row.raw_headers),
      bodyText: row.body_text === null || row.body_text === undefined ? null : String(row.body_text),
      links: parseJsonArray<ParsedLink>(row.links_json),
      attachments: parseJsonArray<{ filename: string, contentType: string, size: number }>(row.attachments_json),
    }
  }

  listMessages(query: {
    accountId?: string
    role?: FolderRole | 'all'
    search?: string
    unreadOnly?: boolean
    starredOnly?: boolean
    limit?: number
  } = {}): CachedMessage[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    const parsedSearch = parseSearchQuery(query.search || '')

    if (query.accountId && query.accountId !== 'all') {
      clauses.push('m.account_id = ?')
      params.push(query.accountId)
    }
    if (parsedSearch.account) {
      clauses.push('LOWER(m.account_id) LIKE ?')
      params.push(`%${parsedSearch.account}%`)
    }
    if (query.starredOnly || query.role === 'starred' || parsedSearch.isStarred) {
      clauses.push('m.is_starred = 1')
    }
    else if (query.role && query.role !== 'all') {
      clauses.push('m.role = ?')
      params.push(query.role)
    }
    if (query.unreadOnly || parsedSearch.isUnread)
      clauses.push('m.is_read = 0')
    else if (parsedSearch.isRead)
      clauses.push('m.is_read = 1')
    if (parsedSearch.hasAttachment)
      clauses.push('m.has_attachments = 1')
    if (parsedSearch.from) {
      const needle = `%${parsedSearch.from}%`
      clauses.push('(LOWER(m.from_name) LIKE ? OR LOWER(m.from_email) LIKE ?)')
      params.push(needle, needle)
    }
    if (parsedSearch.to) {
      clauses.push('LOWER(m.to_json) LIKE ?')
      params.push(`%${parsedSearch.to}%`)
    }
    if (parsedSearch.subject) {
      clauses.push('LOWER(m.subject) LIKE ?')
      params.push(`%${parsedSearch.subject}%`)
    }
    for (const term of parsedSearch.terms) {
      const needle = `%${term}%`
      clauses.push('(LOWER(m.subject) LIKE ? OR LOWER(m.from_name) LIKE ? OR LOWER(m.from_email) LIKE ? OR LOWER(m.snippet) LIKE ? OR LOWER(COALESCE(m.body_text, \'\')) LIKE ?)')
      params.push(needle, needle, needle, needle, needle)
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 300)
    const rows = this.db.prepare(`
      SELECT
        m.*,
        CASE
          WHEN m.thread_key != '' THEN (
            SELECT COUNT(*) FROM messages t
            WHERE t.account_id = m.account_id AND t.thread_key = m.thread_key
          )
          ELSE 1
        END AS thread_count
      FROM messages m
      ${where}
      ORDER BY m.date_ms DESC
      LIMIT ?
    `).all(...params, limit) as Array<Record<string, any>>
    return rows.map(row => this.mapRow(row))
  }

  getMessage(accountId: string, folder: string, uid: number): CachedMessage | null {
    const row = this.db.prepare(
      'SELECT * FROM messages WHERE account_id = ? AND folder = ? AND uid = ?',
    ).get(accountId, folder, uid) as Record<string, any> | null
    return row ? this.mapRow(row) : null
  }

  getThreadMessages(accountId: string, threadKey: string): CachedMessage[] {
    if (!threadKey)
      return []
    const rows = this.db.prepare(
      'SELECT * FROM messages WHERE account_id = ? AND thread_key = ? ORDER BY date_ms ASC LIMIT 30',
    ).all(accountId, threadKey) as Array<Record<string, any>>
    return rows.map(row => this.mapRow(row))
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
      'UPDATE messages SET folder = ?, role = ? WHERE account_id = ? AND folder = ? AND uid = ?',
    ).run(targetFolder, targetRole, accountId, fromFolder, uid)
  }

  deleteCachedMessage(accountId: string, folder: string, uid: number): void {
    this.db.prepare(
      'DELETE FROM messages WHERE account_id = ? AND folder = ? AND uid = ?',
    ).run(accountId, folder, uid)
  }

  // Local Drafts CRUD
  listDrafts(): LocalDraft[] {
    const rows = this.db.prepare(
      'SELECT * FROM drafts ORDER BY updated_at DESC LIMIT 50',
    ).all() as Array<Record<string, any>>
    return rows.map(row => ({
      id: String(row.id),
      accountId: String(row.account_id || ''),
      toText: String(row.to_text || ''),
      ccText: String(row.cc_text || ''),
      subject: String(row.subject || ''),
      body: String(row.body || ''),
      inReplyTo: String(row.in_reply_to || ''),
      references: String(row.references_hdr || ''),
      updatedAt: String(row.updated_at || ''),
    }))
  }

  saveDraft(input: {
    id?: string
    accountId: string
    toText: string
    ccText?: string
    subject: string
    body: string
    inReplyTo?: string
    references?: string
  }): LocalDraft {
    const id = input.id?.trim() || randomUUID()
    const updatedAt = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO drafts (id, account_id, to_text, cc_text, subject, body, in_reply_to, references_hdr, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        account_id = excluded.account_id,
        to_text = excluded.to_text,
        cc_text = excluded.cc_text,
        subject = excluded.subject,
        body = excluded.body,
        in_reply_to = excluded.in_reply_to,
        references_hdr = excluded.references_hdr,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.accountId,
      input.toText,
      input.ccText || '',
      input.subject,
      input.body,
      input.inReplyTo || '',
      input.references || '',
      updatedAt,
    )
    return {
      id,
      accountId: input.accountId,
      toText: input.toText,
      ccText: input.ccText || '',
      subject: input.subject,
      body: input.body,
      inReplyTo: input.inReplyTo || '',
      references: input.references || '',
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

  countsByAccount(): Record<string, {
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
        SUM(CASE WHEN role = 'inbox' AND is_read = 0 THEN 1 ELSE 0 END) AS inbox_unread,
        SUM(CASE WHEN role = 'inbox' THEN 1 ELSE 0 END) AS inbox_total,
        SUM(CASE WHEN is_starred = 1 THEN 1 ELSE 0 END) AS starred,
        SUM(CASE WHEN role = 'sent' THEN 1 ELSE 0 END) AS sent_total,
        SUM(CASE WHEN role = 'junk' THEN 1 ELSE 0 END) AS junk_total,
        SUM(CASE WHEN role = 'trash' THEN 1 ELSE 0 END) AS trash_total
      FROM messages
      GROUP BY account_id
    `).all() as Array<Record<string, any>>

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

  close(): void {
    this.db.close()
  }
}

export function defaultMailCacheDbPath(dataDir: string): string {
  return join(dataDir, 'mail-cache.db')
}
