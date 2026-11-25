import { Database } from 'bun:sqlite'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

interface Signup {
  id: string
  mailbox: string
  recovery: string
  token_hash: string
  expires_at: number
  last_sent_at: number
  state: 'pending' | 'provisioning' | 'active'
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export class SignupStore {
  private readonly db: Database

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true })
    this.db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS free_signups (
        id TEXT PRIMARY KEY,
        mailbox TEXT NOT NULL UNIQUE,
        recovery TEXT NOT NULL UNIQUE COLLATE NOCASE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        last_sent_at INTEGER NOT NULL,
        provisioning_started_at INTEGER,
        state TEXT NOT NULL CHECK (state IN ('pending', 'provisioning', 'active'))
      );
      CREATE TABLE IF NOT EXISTS free_signup_sends (
        recovery_hash TEXT NOT NULL,
        sent_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS free_signup_sends_time ON free_signup_sends(sent_at);
      CREATE TABLE IF NOT EXISTS free_signup_activity (
        signup_id TEXT PRIMARY KEY REFERENCES free_signups(id) ON DELETE CASCADE,
        checked_at INTEGER NOT NULL,
        activated_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS free_signup_activation_time ON free_signup_activity(activated_at);
      CREATE INDEX IF NOT EXISTS free_signup_active ON free_signups(id) WHERE state = 'active';
    `)
    this.db.transaction(() => {
      const columns = this.db.query<{ name: string }, []>('PRAGMA table_info(free_signups)').all()
      if (!columns.some(column => column.name === 'provisioning_started_at'))
        this.db.exec('ALTER TABLE free_signups ADD COLUMN provisioning_started_at INTEGER')
    }).immediate()
  }

  [Symbol.dispose](): void {
    this.db.close()
  }

  reserve(mailbox: string, recovery: string, now: number): string | undefined {
    return this.db.transaction(() => {
      this.db.run('DELETE FROM free_signups WHERE state = ? AND expires_at <= ?', ['pending', now])
      this.db.run('DELETE FROM free_signup_sends WHERE sent_at <= ?', [now - 3600])
      const current = this.db.query<Signup, [string, string]>('SELECT * FROM free_signups WHERE mailbox = ? OR recovery = ? LIMIT 1').get(mailbox, recovery)
      if (current && (current.mailbox !== mailbox || current.recovery !== recovery || current.state === 'active' || current.last_sent_at > now - 60))
        return
      const key = digest(recovery.toLowerCase())
      const recentBudget = this.db.query<{ count: number }, [number]>('SELECT count(*) AS count FROM free_signup_sends WHERE sent_at > ?').get(now - 600)!
      const recipientBudget = this.db.query<{ count: number }, [string]>('SELECT count(*) AS count FROM free_signup_sends WHERE recovery_hash = ?').get(key)!
      if (recentBudget.count >= 30 || recipientBudget.count >= 3)
        return
      const code = randomBytes(32).toString('base64url')
      const hash = digest(code)
      const expires = now + 1800
      if (current)
        this.db.run('UPDATE free_signups SET token_hash = ?, expires_at = ?, last_sent_at = ? WHERE id = ?', [hash, expires, now, current.id])
      else
        this.db.run(`
          INSERT INTO free_signups (id, mailbox, recovery, token_hash, expires_at, last_sent_at, state)
          VALUES (?, ?, ?, ?, ?, ?, 'pending')
        `, [randomUUID(), mailbox, recovery, hash, expires, now])
      this.db.run('INSERT INTO free_signup_sends VALUES (?, ?)', [key, now])
      return code
    }).immediate()
  }

  claim(code: string, now: number): Signup | null {
    return this.db.transaction(() => {
      const signup = this.db.query<Signup, [string, number]>('SELECT * FROM free_signups WHERE token_hash = ? AND expires_at > ?').get(digest(code), now)
      if (signup?.state === 'pending')
        this.db.run("UPDATE free_signups SET state = 'provisioning', provisioning_started_at = ? WHERE id = ?", [now, signup.id])
      return signup
    }).immediate() ?? null
  }

  activate(id: string): boolean {
    return this.db.run("UPDATE free_signups SET state = 'active' WHERE id = ? AND state = 'provisioning'", [id]).changes === 1
  }

  staleProvisioning(before: number): number {
    return this.db.query<{ count: number }, [number]>(`
      SELECT COUNT(*) AS count FROM free_signups
      WHERE state = 'provisioning' AND COALESCE(provisioning_started_at, last_sent_at) <= ?
    `).get(before)!.count
  }

  pendingActivity(through: number, limit: number): Pick<Signup, 'id' | 'mailbox'>[] {
    return this.db.query<Pick<Signup, 'id' | 'mailbox'>, [number, number]>(`
      SELECT s.id, s.mailbox FROM free_signups s LEFT JOIN free_signup_activity a ON a.signup_id = s.id
      WHERE s.state = 'active' AND a.activated_at IS NULL AND (a.checked_at IS NULL OR a.checked_at <= ?)
      ORDER BY a.checked_at, s.id LIMIT ?
    `).all(through, limit)
  }

  recordActivity(id: string, checkedAt: number, activatedAt: number | null): void {
    this.db.run(`
      INSERT INTO free_signup_activity (signup_id, checked_at, activated_at)
      SELECT id, ?, ? FROM free_signups WHERE id = ? AND state = 'active'
      ON CONFLICT(signup_id) DO UPDATE SET checked_at = max(checked_at, excluded.checked_at),
        activated_at = COALESCE(activated_at, excluded.activated_at)
    `, [checkedAt, activatedAt, id])
  }

  releaseUnavailable(id: string): void {
    this.db.run("DELETE FROM free_signups WHERE id = ? AND state = 'provisioning'", [id])
  }
}

let store: SignupStore | undefined
let storePath: string | undefined

export function signupStore(path: string): SignupStore {
  if (!store || path !== storePath) {
    store = new SignupStore(path)
    storePath = path
  }
  return store
}
