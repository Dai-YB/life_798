import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { decrypt, encrypt } from './crypto.js'

const dbPath = resolve(process.env.DATABASE_PATH || './data/life798.db')
mkdirSync(dirname(dbPath), { recursive: true })
export const db = new Database(dbPath)
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')
db.pragma('busy_timeout = 5000')

db.exec(`
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  user_token TEXT NOT NULL DEFAULT '',
  app_token TEXT NOT NULL DEFAULT '',
  uid TEXT NOT NULL DEFAULT '',
  eid TEXT NOT NULL DEFAULT '',
  auth_until INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  auto_tasks INTEGER NOT NULL DEFAULT 1,
  auto_deduct INTEGER NOT NULL DEFAULT 1,
  available_score INTEGER NOT NULL DEFAULT 0,
  wallet_balance REAL NOT NULL DEFAULT 0,
  today_gained INTEGER NOT NULL DEFAULT 0,
  last_score_sync INTEGER,
  last_sign_date TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  official_name TEXT NOT NULL DEFAULT '',
  alias TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(account_id, device_id)
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'user',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_attempts (
  scope TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL,
  blocked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(scope, key_hash)
);
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id TEXT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  amount_yuan REAL NOT NULL DEFAULT 0,
  score_change INTEGER NOT NULL DEFAULT 0,
  water_ml INTEGER,
  occurred_at INTEGER NOT NULL,
  details TEXT NOT NULL DEFAULT '{}',
  UNIQUE(account_id, external_id)
);
CREATE TABLE IF NOT EXISTS task_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  gained INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  log TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS water_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  result TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_ledger_account_time ON ledger(account_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_account_time ON task_runs(account_id, started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_water_per_account
  ON water_sessions(account_id) WHERE status IN ('starting','running');
`)

if (!(db.prepare('PRAGMA table_info(accounts)').all() as Array<{ name: string }>).some(column => column.name === 'auto_deduct')) {
  db.exec('ALTER TABLE accounts ADD COLUMN auto_deduct INTEGER NOT NULL DEFAULT 1')
}

export type AccountRow = {
  id: number; phone: string; name: string; user_token: string; app_token: string; uid: string; eid: string;
  auth_until: number; enabled: number; auto_tasks: number; auto_deduct: number; available_score: number; wallet_balance: number;
  today_gained: number; last_score_sync: number | null; last_sign_date: string | null; created_at: number; updated_at: number;
}

export type AccountSecret = AccountRow & { userToken: string; appToken: string }

export function accountSecret(row: AccountRow): AccountSecret {
  return { ...row, userToken: decrypt(row.user_token), appToken: decrypt(row.app_token) }
}

export function publicAccount(row: AccountRow) {
  return {
    id: row.id, phone: row.phone, name: row.name || maskPhone(row.phone), authUntil: row.auth_until,
    enabled: !!row.enabled, autoTasks: !!row.auto_tasks, autoDeduct: !!row.auto_deduct, availableScore: row.available_score,
    walletBalance: row.wallet_balance, todayGained: row.today_gained, lastScoreSync: row.last_score_sync,
    userLogin: !!row.user_token, appLogin: !!row.app_token
  }
}

export const maskPhone = (phone: string) => phone.replace(/(\d{3})\d{4}(\d{4})/, '$1****$2')
export const getAccountByPhone = (phone: string) => db.prepare('SELECT * FROM accounts WHERE phone=?').get(phone) as AccountRow | undefined
export const getAccountById = (id: number) => db.prepare('SELECT * FROM accounts WHERE id=?').get(id) as AccountRow | undefined
export const allAccounts = () => db.prepare('SELECT * FROM accounts ORDER BY created_at DESC').all() as AccountRow[]

export function upsertAccount(input: { phone: string; name?: string; userToken?: string; appToken?: string; uid?: string; eid?: string; authUntil: number; enabled?: boolean; autoTasks?: boolean }) {
  const now = Date.now()
  const prior = getAccountByPhone(input.phone)
  if (prior) {
    db.prepare(`UPDATE accounts SET name=?, user_token=?, app_token=?, uid=?, eid=?, auth_until=?, enabled=?, auto_tasks=?, updated_at=? WHERE id=?`).run(
      input.name ?? prior.name,
      input.userToken === undefined ? prior.user_token : encrypt(input.userToken),
      input.appToken === undefined ? prior.app_token : encrypt(input.appToken),
      input.uid ?? prior.uid, input.eid ?? prior.eid, input.authUntil,
      input.enabled === undefined ? prior.enabled : Number(input.enabled),
      input.autoTasks === undefined ? prior.auto_tasks : Number(input.autoTasks), now, prior.id
    )
    return getAccountById(prior.id)!
  }
  const result = db.prepare(`INSERT INTO accounts(phone,name,user_token,app_token,uid,eid,auth_until,enabled,auto_tasks,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
    input.phone, input.name || '', encrypt(input.userToken), encrypt(input.appToken), input.uid || '', input.eid || '', input.authUntil,
    Number(input.enabled ?? true), Number(input.autoTasks ?? true), now, now
  )
  return getAccountById(Number(result.lastInsertRowid))!
}

export function seedDemo() {
  if (process.env.DEMO_MODE === 'false' || allAccounts().length) return
  const account = upsertAccount({ phone: '13800000000', name: '长春理工 · 演示账号', authUntil: Date.now() + 31 * 86400000, enabled: true, autoTasks: true })
  db.prepare(`UPDATE accounts SET available_score=2380,wallet_balance=12.6,today_gained=25 WHERE id=?`).run(account.id)
  const now = Date.now()
  const add = db.prepare(`INSERT OR IGNORE INTO ledger(account_id,external_id,kind,title,amount_yuan,score_change,water_ml,occurred_at,details) VALUES(?,?,?,?,?,?,?,?,?)`)
  add.run(account.id, 'demo-water-1', 'water', '热水 · 接水消费', .18, -180, 720, now - 3600000, '{}')
  add.run(account.id, 'demo-score-1', 'score', '每日签到', 0, 5, null, now - 7200000, '{}')
  add.run(account.id, 'demo-score-2', 'score', '浏览积分任务', 0, 20, null, now - 10800000, '{}')
}

seedDemo()
