import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { FolderRole, ImapFolder, ImapFullMessage, ImapMessageSummary } from './imap-client'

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
  isRead: boolean
  isStarred: boolean
  hasAttachments: boolean
  size: number
  snippet: string
  bodyText: string | null
  attachments: Array<{ filename: string, contentType: string, size: number }>
}

export interface AccountSyncStatus {
  accountId: string
  ok: boolean
  lastSyncedAt: string | null
  error: string | null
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
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        has_attachments INTEGER NOT NULL DEFAULT 0,
        size INTEGER NOT NULL DEFAULT 0,
        snippet TEXT NOT NULL DEFAULT '',
        body_text TEXT,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (account_id, folder, uid)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_role_date ON messages (role, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_account_role_date ON messages (account_id, role, date_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_starred ON messages (is_starred, date_ms DESC);

      CREATE TABLE IF NOT EXISTS sync_status (
        account_id TEXT PRIMARY KEY,
        ok INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        error TEXT
      );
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

  upsertSummaries(accountId: string, folder: string, role: FolderRole, items: ImapMessageSummary[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO messages (
        account_id, folder, role, uid, subject, from_name, from_email,
        to_json, cc_json, date_iso, date_ms, message_id, in_reply_to, references_hdr,
        is_read, is_starred, has_attachments, size
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        is_read = excluded.is_read,
        is_starred = excluded.is_starred,
        has_attachments = CASE WHEN messages.attachments_json != '[]' THEN 1 ELSE excluded.has_attachments END,
        size = excluded.size
    `)
    const uids = items.map(item => item.uid)
    const tx = this.db.transaction(() => {
      for (const item of items) {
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
          item.isRead ? 1 : 0,
          item.isStarred ? 1 : 0,
          item.hasAttachments ? 1 : 0,
          item.size,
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
  }

  saveFullMessage(accountId: string, folder: string, role: FolderRole, msg: ImapFullMessage): void {
    this.db.prepare(`
      INSERT INTO messages (
        account_id, folder, role, uid, subject, from_name, from_email,
        to_json, cc_json, date_iso, date_ms, message_id, in_reply_to, references_hdr,
        is_read, is_starred, has_attachments, size, snippet, body_text, attachments_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, folder, uid) DO UPDATE SET
        is_read = excluded.is_read,
        is_starred = excluded.is_starred,
        has_attachments = excluded.has_attachments,
        snippet = excluded.snippet,
        body_text = excluded.body_text,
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
      msg.isRead ? 1 : 0,
      msg.isStarred ? 1 : 0,
      msg.attachments.length > 0 ? 1 : 0,
      msg.size,
      msg.snippet,
      msg.text,
      JSON.stringify(msg.attachments),
    )
  }

  private mapRow(row: Record<string, any>): CachedMessage {
    return {
      accountId: String(row.account_id),
      folder: String(row.folder),
      role: row.role as FolderRole,
      uid: Number(row.uid),
      subject: String(row.subject || '(No subject)'),
      fromName: String(row.from_name || row.from_email || 'Unknown'),
      fromEmail: String(row.from_email || ''),
      toList: parseJsonArray<string>(row.to_json),
      ccList: parseJsonArray<string>(row.cc_json),
      date: String(row.date_iso || ''),
      dateMs: Number(row.date_ms || 0),
      messageId: String(row.message_id || ''),
      inReplyTo: String(row.in_reply_to || ''),
      references: String(row.references_hdr || ''),
      isRead: Number(row.is_read) === 1,
      isStarred: Number(row.is_starred) === 1,
      hasAttachments: Number(row.has_attachments) === 1,
      size: Number(row.size || 0),
      snippet: String(row.snippet || ''),
      bodyText: row.body_text === null || row.body_text === undefined ? null : String(row.body_text),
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

    if (query.accountId && query.accountId !== 'all') {
      clauses.push('account_id = ?')
      params.push(query.accountId)
    }
    if (query.starredOnly || query.role === 'starred') {
      clauses.push('is_starred = 1')
    }
    else if (query.role && query.role !== 'all') {
      clauses.push('role = ?')
      params.push(query.role)
    }
    if (query.unreadOnly)
      clauses.push('is_read = 0')
    if (query.search && query.search.trim()) {
      const needle = `%${query.search.trim().toLowerCase()}%`
      clauses.push('(LOWER(subject) LIKE ? OR LOWER(from_name) LIKE ? OR LOWER(from_email) LIKE ? OR LOWER(snippet) LIKE ? OR LOWER(COALESCE(body_text, \'\')) LIKE ?)')
      params.push(needle, needle, needle, needle, needle)
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 300)
    const rows = this.db.prepare(
      `SELECT * FROM messages ${where} ORDER BY date_ms DESC LIMIT ?`,
    ).all(...params, limit) as Array<Record<string, any>>
    return rows.map(row => this.mapRow(row))
  }

  getMessage(accountId: string, folder: string, uid: number): CachedMessage | null {
    const row = this.db.prepare(
      'SELECT * FROM messages WHERE account_id = ? AND folder = ? AND uid = ?',
    ).get(accountId, folder, uid) as Record<string, any> | null
    return row ? this.mapRow(row) : null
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

  countsByAccount(): Record<string, { inboxUnread: number, inboxTotal: number, starred: number, sentTotal: number }> {
    const rows = this.db.prepare(`
      SELECT
        account_id,
        SUM(CASE WHEN role = 'inbox' AND is_read = 0 THEN 1 ELSE 0 END) AS inbox_unread,
        SUM(CASE WHEN role = 'inbox' THEN 1 ELSE 0 END) AS inbox_total,
        SUM(CASE WHEN is_starred = 1 THEN 1 ELSE 0 END) AS starred,
        SUM(CASE WHEN role = 'sent' THEN 1 ELSE 0 END) AS sent_total
      FROM messages
      GROUP BY account_id
    `).all() as Array<Record<string, any>>

    const out: Record<string, { inboxUnread: number, inboxTotal: number, starred: number, sentTotal: number }> = {}
    for (const row of rows) {
      out[String(row.account_id)] = {
        inboxUnread: Number(row.inbox_unread || 0),
        inboxTotal: Number(row.inbox_total || 0),
        starred: Number(row.starred || 0),
        sentTotal: Number(row.sent_total || 0),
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
