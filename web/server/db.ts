import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { decrypt, encrypt, hashAccessCode } from './crypto.js'
import { nextScoreReminderState } from './score-reminder.js'
import { scoreChannel, scoreLoginState, type LoginChannel } from './login-state.js'

export const INITIAL_ACCESS_CODE = 'life798'

const dbPath = resolve(process.env.DATABASE_PATH || './data/life798.db')
mkdirSync(dirname(dbPath), { recursive: true })
export const db = new Database(dbPath)
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')
db.pragma('busy_timeout = 5000')

db.exec(`
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  access_code_hash TEXT NOT NULL DEFAULT '',
  must_change_access_code INTEGER NOT NULL DEFAULT 0,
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
  user_login_valid INTEGER,
  app_login_valid INTEGER,
  last_auth_check INTEGER,
  last_financial_sync INTEGER,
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
  active_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  role TEXT NOT NULL DEFAULT 'user',
  credential_generation TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS session_accounts (
  session_token TEXT NOT NULL REFERENCES sessions(token) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  credential_generation TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY(session_token, account_id)
);
CREATE INDEX IF NOT EXISTS idx_session_accounts_account ON session_accounts(account_id);
CREATE TABLE IF NOT EXISTS auth_attempts (
  scope TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL,
  blocked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(scope, key_hash)
);
CREATE TABLE IF NOT EXISTS sms_challenges (
  id TEXT PRIMARY KEY,
  admin_session TEXT NOT NULL,
  phone TEXT NOT NULL,
  platform TEXT NOT NULL,
  key_value TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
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
  pause_requested INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
-- Durable intent before dispatch; never store credentials or raw upstream data.
CREATE TABLE IF NOT EXISTS task_score_checks (
  run_id INTEGER PRIMARY KEY REFERENCES task_runs(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  opening_balance INTEGER NOT NULL,
  baseline TEXT NOT NULL,
  claims TEXT NOT NULL,
  partial INTEGER NOT NULL DEFAULT 1,
  confirmed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_unverified_score_day
  ON task_score_checks(account_id,day) WHERE confirmed_at IS NULL;
CREATE TABLE IF NOT EXISTS task_rate_cooldowns (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  retry_after INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  resume_count INTEGER NOT NULL DEFAULT 0,
  resume_day TEXT NOT NULL DEFAULT '',
  auto_resume INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS score_exchanges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  bill_id TEXT NOT NULL UNIQUE,
  request_key TEXT,
  score INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  message TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS score_exchange_reminders (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  eligible INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL DEFAULT 0,
  cycle INTEGER NOT NULL DEFAULT 0,
  last_score INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS token_refresh_locks (
  phone TEXT PRIMARY KEY,
  account_id INTEGER,
  platform TEXT NOT NULL,
  started_at INTEGER NOT NULL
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
CREATE INDEX IF NOT EXISTS idx_score_exchanges_account_time ON score_exchanges(account_id, created_at DESC);
`)

if (!(db.prepare('PRAGMA table_info(accounts)').all() as Array<{ name: string }>).some(column => column.name === 'auto_deduct')) {
  db.exec('ALTER TABLE accounts ADD COLUMN auto_deduct INTEGER NOT NULL DEFAULT 1')
}

const accountColumns = new Set((db.prepare('PRAGMA table_info(accounts)').all() as Array<{ name: string }>).map(column => column.name))
for (const [name, definition] of [
  ['access_code_hash', "TEXT NOT NULL DEFAULT ''"],
  ['must_change_access_code', 'INTEGER NOT NULL DEFAULT 0'],
  ['user_login_valid', 'INTEGER'],
  ['app_login_valid', 'INTEGER'],
  ['app_score_valid', 'INTEGER'],
  ['app_checked_at', 'INTEGER'],
  ['app_score_checked_at', 'INTEGER'],
  ['user_checked_at', 'INTEGER'],
  ['last_auth_check', 'INTEGER'],
  ['last_financial_sync', 'INTEGER']
] as const) {
  if (!accountColumns.has(name)) db.exec(`ALTER TABLE accounts ADD COLUMN ${name} ${definition}`)
}

const scoreExchangeColumns = new Set((db.prepare('PRAGMA table_info(score_exchanges)').all() as Array<{ name: string }>).map(column => column.name))
if (!scoreExchangeColumns.has('request_key')) db.exec('ALTER TABLE score_exchanges ADD COLUMN request_key TEXT')
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_score_exchange_request_key
  ON score_exchanges(account_id,request_key) WHERE request_key IS NOT NULL`)

const taskCooldownColumns = new Set((db.prepare('PRAGMA table_info(task_rate_cooldowns)').all() as Array<{ name: string }>).map(column => column.name))
if (!taskCooldownColumns.has('resume_count')) db.exec('ALTER TABLE task_rate_cooldowns ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0')
if (!taskCooldownColumns.has('resume_day')) db.exec("ALTER TABLE task_rate_cooldowns ADD COLUMN resume_day TEXT NOT NULL DEFAULT ''")
if (!taskCooldownColumns.has('auto_resume')) db.exec('ALTER TABLE task_rate_cooldowns ADD COLUMN auto_resume INTEGER NOT NULL DEFAULT 1')

const taskRunColumns = new Set((db.prepare('PRAGMA table_info(task_runs)').all() as Array<{ name: string }>).map(column => column.name))
if (!taskRunColumns.has('pause_requested')) db.exec('ALTER TABLE task_runs ADD COLUMN pause_requested INTEGER NOT NULL DEFAULT 0')

const scoreReminderColumns = new Set((db.prepare('PRAGMA table_info(score_exchange_reminders)').all() as Array<{ name: string }>).map(column => column.name))
if (!scoreReminderColumns.has('cycle')) db.exec('ALTER TABLE score_exchange_reminders ADD COLUMN cycle INTEGER NOT NULL DEFAULT 0')

// Product policy: every managed account may keep the shared default access
// code. Existing custom credentials are preserved, missing credentials receive
// the default, and old databases are cleared out of the retired forced-change
// flow on every startup.
db.transaction(() => {
  const rows = db.prepare('SELECT id,access_code_hash,must_change_access_code FROM accounts').all() as Array<{ id: number; access_code_hash: string; must_change_access_code: number }>
  const setInitial = db.prepare('UPDATE accounts SET access_code_hash=?,must_change_access_code=0,updated_at=? WHERE id=?')
  const clearForcedChange = db.prepare('UPDATE accounts SET must_change_access_code=0,updated_at=? WHERE id=?')
  for (const row of rows) {
    if (!row.access_code_hash) {
      setInitial.run(hashAccessCode(INITIAL_ACCESS_CODE), Date.now(), row.id)
    } else if (row.must_change_access_code) clearForcedChange.run(Date.now(), row.id)
  }
  db.prepare("INSERT INTO schema_meta(key,value) VALUES('persistent-default-access-code-v2',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(Date.now()))
})()

db.transaction(() => {
  // Product policy: every managed account participates in scheduled tasks and
  // every water start enables points deduction. Keep old databases aligned.
  db.prepare('UPDATE accounts SET auto_tasks=1,auto_deduct=1 WHERE auto_tasks<>1 OR auto_deduct<>1').run()
})()

const sessionColumns = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(column => column.name))
if (!sessionColumns.has('credential_generation')) {
  db.transaction(() => {
    db.exec("ALTER TABLE sessions ADD COLUMN credential_generation TEXT NOT NULL DEFAULT ''")
    db.exec('DELETE FROM sessions')
  })()
}
// Also repairs a database that was interrupted between an older ALTER and its
// cleanup. Current sessions always carry a non-empty credential generation.
db.exec("DELETE FROM sessions WHERE credential_generation='' OR credential_generation IS NULL")

if (!sessionColumns.has('active_account_id')) {
  db.exec('ALTER TABLE sessions ADD COLUMN active_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL')
}
// Preserve existing browser logins while moving account ownership to individual
// memberships. Deleting one account must not delete the other browser logins.
db.transaction(() => {
  db.exec(`INSERT OR IGNORE INTO session_accounts(session_token,account_id,credential_generation,expires_at,created_at,last_seen_at)
    SELECT token,account_id,credential_generation,expires_at,created_at,last_seen_at FROM sessions WHERE role='user' AND account_id IS NOT NULL`)
  db.exec("UPDATE sessions SET active_account_id=account_id,account_id=NULL WHERE role='user' AND account_id IS NOT NULL")
})()

// An account can control several outlets. Only the physical device remains
// exclusive; completed water operations may reconcile their bills independently.
db.exec('DROP INDEX IF EXISTS idx_one_active_water_per_account')
db.exec('CREATE INDEX IF NOT EXISTS idx_water_account_status ON water_sessions(account_id,status,started_at)')

// A public device may be saved by several accounts, but only one account may
// control it at a time. Settlement-only rows no longer hold the physical lock.
db.transaction(() => {
  db.exec('DROP INDEX IF EXISTS idx_one_active_water_per_device')
  const conflicts = db.prepare(`
    SELECT device_id FROM water_sessions
    WHERE status IN ('starting','running','stopping','reconciling')
    GROUP BY device_id HAVING COUNT(*)>1
  `).all() as Array<{ device_id: string }>
  const rows = db.prepare(`
    SELECT id,result FROM water_sessions
    WHERE device_id=? AND status IN ('starting','running','stopping','reconciling')
    ORDER BY started_at DESC,id DESC
  `)
  const retire = db.prepare(`UPDATE water_sessions SET status='manual_review',finished_at=?,result=? WHERE id=?`)
  for (const conflict of conflicts) {
    const values = rows.all(conflict.device_id) as Array<{ id: number; result: string }>
    for (const old of values.slice(1)) {
      let result: Record<string, unknown> = {}
      try { result = JSON.parse(old.result || '{}') } catch { /* Preserve valid JSON metadata. */ }
      retire.run(Date.now(), JSON.stringify({ ...result, message: '数据库升级时发现同一设备存在重复活跃作业，请人工核对账单' }), old.id)
    }
  }
  db.exec(`CREATE UNIQUE INDEX idx_one_active_water_per_device
    ON water_sessions(device_id) WHERE status IN ('starting','running','stopping','reconciling')`)
})()

export type AccountRow = {
  id: number; phone: string; name: string; access_code_hash: string; must_change_access_code: number; user_token: string; app_token: string; uid: string; eid: string;
  auth_until: number; enabled: number; auto_tasks: number; auto_deduct: number; available_score: number; wallet_balance: number;
  today_gained: number; last_score_sync: number | null; last_sign_date: string | null;
  user_login_valid: number | null; app_login_valid: number | null; app_score_valid: number | null;
  user_checked_at: number | null; app_checked_at: number | null; app_score_checked_at: number | null;
  last_auth_check: number | null; last_financial_sync: number | null;
  created_at: number; updated_at: number;
}

export type AccountSecret = AccountRow & { userToken: string; appToken: string }

export function accountSecret(row: AccountRow): AccountSecret {
  return { ...row, userToken: decrypt(row.user_token), appToken: decrypt(row.app_token) }
}

export function publicAccount(row: AccountRow) {
  const loginState = (encryptedToken: string, validity: number | null) => !encryptedToken ? 'missing' : validity === 0 ? 'expired' : validity === 1 ? 'valid' : 'unknown'
  return {
    id: row.id, phone: row.phone, name: row.name || maskPhone(row.phone), authUntil: row.auth_until,
    hasAccessCode: !!row.access_code_hash,
    mustChangeAccessCode: !!row.must_change_access_code,
    enabled: !!row.enabled, autoTasks: !!row.auto_tasks, autoDeduct: !!row.auto_deduct, availableScore: row.available_score,
    walletBalance: row.wallet_balance, todayGained: row.today_gained, lastScoreSync: row.last_score_sync,
    // Old clients use these two booleans to count stored credentials. The
    // state fields instead describe which services are actually available.
    userLogin: !!row.user_token, appLogin: !!row.app_token,
    userLoginState: scoreLoginState(row),
    appLoginState: loginState(row.app_token, row.app_login_valid),
    lastAuthCheck: row.last_auth_check,
    lastFinancialSync: row.last_financial_sync
  }
}

export const maskPhone = (phone: string) => phone.replace(/(\d{3})\d{4}(\d{4})/, '$1****$2')
export const getAccountByPhone = (phone: string) => db.prepare('SELECT * FROM accounts WHERE phone=?').get(phone) as AccountRow | undefined
export const getAccountById = (id: number) => db.prepare('SELECT * FROM accounts WHERE id=?').get(id) as AccountRow | undefined
export const allAccounts = () => db.prepare('SELECT * FROM accounts ORDER BY created_at DESC').all() as AccountRow[]

export const SCORE_EXCHANGE_MINIMUM = 100

export function refreshScoreExchangeReminder(accountId: number, availableScore: number) {
  const prior = db.prepare('SELECT eligible,pending,cycle FROM score_exchange_reminders WHERE account_id=?').get(accountId) as { eligible: number; pending: number; cycle: number } | undefined
  const next = nextScoreReminderState(prior, availableScore, SCORE_EXCHANGE_MINIMUM)
  db.prepare(`INSERT INTO score_exchange_reminders(account_id,eligible,pending,cycle,last_score,updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(account_id) DO UPDATE SET eligible=excluded.eligible,pending=excluded.pending,cycle=excluded.cycle,last_score=excluded.last_score,updated_at=excluded.updated_at`)
    .run(accountId, next.eligible, next.pending, next.cycle, next.score, Date.now())
  return { pending: !!next.pending, cycle: next.cycle, availableScore: next.score, minimumScore: next.minimumScore }
}

export function acknowledgeScoreExchangeReminder(accountId: number) {
  return db.prepare('UPDATE score_exchange_reminders SET pending=0,updated_at=? WHERE account_id=? AND eligible=1').run(Date.now(), accountId).changes > 0
}

export function upsertAccount(input: { phone: string; name?: string; accessCode?: string; mustChangeAccessCode?: boolean; userToken?: string; appToken?: string; awaitServiceChecks?: boolean; uid?: string; eid?: string; authUntil: number; enabled?: boolean; autoTasks?: boolean }) {
  const now = Date.now()
  const prior = getAccountByPhone(input.phone)
  const appValidity = input.appToken && !input.awaitServiceChecks ? 1 : null
  if (prior) {
    db.transaction(() => {
      db.prepare(`UPDATE accounts SET name=?, access_code_hash=?, must_change_access_code=?, user_token=?, app_token=?, uid=?, eid=?, auth_until=?, enabled=?, auto_tasks=?,auto_deduct=1, updated_at=? WHERE id=?`).run(
        input.name ?? prior.name,
        input.accessCode === undefined ? prior.access_code_hash : hashAccessCode(input.accessCode),
        input.mustChangeAccessCode === undefined ? prior.must_change_access_code : Number(input.mustChangeAccessCode),
        input.userToken === undefined ? prior.user_token : encrypt(input.userToken),
        input.appToken === undefined ? prior.app_token : encrypt(input.appToken),
        input.uid ?? prior.uid, input.eid ?? prior.eid, input.authUntil,
        input.enabled === undefined ? prior.enabled : Number(input.enabled),
        input.autoTasks === undefined ? prior.auto_tasks : Number(input.autoTasks), now, prior.id
      )
      if (input.userToken !== undefined) db.prepare('UPDATE accounts SET user_login_valid=?,user_checked_at=?,last_auth_check=? WHERE id=?').run(input.userToken ? 1 : null, now, now, prior.id)
      if (input.appToken !== undefined) db.prepare('UPDATE accounts SET app_login_valid=?,app_score_valid=NULL,app_checked_at=?,app_score_checked_at=NULL,last_auth_check=? WHERE id=?').run(appValidity, now, now, prior.id)
    })()
    return getAccountById(prior.id)!
  }
  const result = db.prepare(`INSERT INTO accounts(phone,name,access_code_hash,must_change_access_code,user_token,app_token,uid,eid,auth_until,enabled,auto_tasks,auto_deduct,user_login_valid,app_login_valid,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    input.phone, input.name || '', input.accessCode ? hashAccessCode(input.accessCode) : '', Number(input.mustChangeAccessCode ?? false), encrypt(input.userToken), encrypt(input.appToken), input.uid || '', input.eid || '', input.authUntil,
    Number(input.enabled ?? true), Number(input.autoTasks ?? true), 1, input.userToken ? 1 : null, appValidity, now, now
  )
  if (input.userToken || input.appToken) db.prepare('UPDATE accounts SET last_auth_check=? WHERE id=?').run(now, result.lastInsertRowid)
  return getAccountById(Number(result.lastInsertRowid))!
}

const loginColumns = {
  app: ['app_login_valid', 'app_checked_at', 'app_token'],
  appScore: ['app_score_valid', 'app_score_checked_at', 'app_token'],
  user: ['user_login_valid', 'user_checked_at', 'user_token']
} as const

// last_auth_check is a summary only. A wallet response cannot supersede a
// points check, and a response for a replaced credential cannot revive it.
export function setLoginValidity(accountId: number, channel: LoginChannel, valid: boolean, checkedAt: number, expectedEncryptedToken: string) {
  const [column, clock, token] = loginColumns[channel]
  db.prepare(`UPDATE accounts SET ${column}=@valid,${clock}=@at,
    last_auth_check=MAX(COALESCE(last_auth_check,0),@at),updated_at=MAX(updated_at,@at)
    WHERE id=@id AND ${token}<>'' AND ${token}=@expected
    AND (${clock} IS NULL OR ${clock}<=@at)`)
    .run({ valid: Number(valid), at: checkedAt, id: accountId, expected: expectedEncryptedToken })
}

export function setScoreLoginValidity(account: AccountSecret, useApp: boolean, valid: boolean, checkedAt: number) {
  setLoginValidity(account.id, scoreChannel(useApp), valid, checkedAt, useApp ? account.app_token : account.user_token)
  // Older imports may have encrypted the same credential twice with different IVs.
  if (useApp && account.appToken && account.appToken === account.userToken) {
    setLoginValidity(account.id, 'user', valid, checkedAt, account.user_token)
  }
}

// 进程内任务锁无法跨重启恢复。把遗留的 running 记录明确标记为中断，
// 以免页面永久显示“运行中”；取水会话则由启动后的账单/状态恢复器接管。
db.prepare(`UPDATE task_runs SET status='pending',gained=0,message='服务重启，已发送的积分请求待核验',finished_at=?
  WHERE status='running' AND id IN (SELECT run_id FROM task_score_checks WHERE confirmed_at IS NULL)`).run(Date.now())
db.prepare(`UPDATE task_runs SET status=CASE WHEN pause_requested=1 THEN 'paused' ELSE 'failed' END,
  message=CASE WHEN pause_requested=1 THEN '服务重启时完成暂停' ELSE '服务重启，任务已中断' END,
  finished_at=? WHERE status='running'`).run(Date.now())
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_one_running_task_per_account
  ON task_runs(account_id) WHERE status='running'`)
db.prepare("UPDATE score_exchanges SET status='failed',message='服务重启，兑换尚未提交上游',finished_at=? WHERE status='preparing'").run(Date.now())
db.exec('DROP INDEX IF EXISTS idx_one_pending_score_exchange_per_account')
db.exec(`CREATE UNIQUE INDEX idx_one_pending_score_exchange_per_account
  ON score_exchanges(account_id) WHERE status IN ('preparing','pending')`)

// A crash during upstream login leaves it unknown whether the previous token
// was invalidated. Fail closed on the affected channel and require a fresh
// verification instead of allowing business operations with a possibly stale
// credential.
db.transaction(() => {
  const interrupted = db.prepare('SELECT phone,platform FROM token_refresh_locks').all() as Array<{ phone: string; platform: string }>
  for (const lock of interrupted) {
    const columns = lock.platform === 'main' ? 'user_login_valid=0' : 'app_login_valid=0,app_score_valid=0'
    db.prepare(`UPDATE accounts SET ${columns},last_auth_check=?,updated_at=? WHERE phone=?`).run(Date.now(), Date.now(), lock.phone)
  }
  db.exec('DELETE FROM token_refresh_locks')
})()

export function seedDemo() {
  if (process.env.DEMO_MODE === 'false') return
  // In a production build, seed the weak documented demo credential only when
  // the operator has explicitly constrained the public origin to this machine.
  // This also keeps a failed public-demo configuration from contaminating the
  // database before the startup security checks reject it.
  if (process.env.NODE_ENV === 'production' && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(process.env.PUBLIC_ORIGIN || '')) return
  const existing = getAccountByPhone('13800000000')
  if (existing) {
    if (!existing.access_code_hash) db.prepare('UPDATE accounts SET access_code_hash=?,must_change_access_code=0,updated_at=? WHERE id=?').run(hashAccessCode(INITIAL_ACCESS_CODE), Date.now(), existing.id)
    else if (existing.must_change_access_code) db.prepare('UPDATE accounts SET must_change_access_code=0,updated_at=? WHERE id=?').run(Date.now(), existing.id)
    return
  }
  if (allAccounts().length) return
  const account = upsertAccount({ phone: '13800000000', name: '长春理工 · 演示账号', accessCode: INITIAL_ACCESS_CODE, mustChangeAccessCode: false, authUntil: Date.now() + 31 * 86400000, enabled: true, autoTasks: true })
  db.prepare(`UPDATE accounts SET available_score=2380,wallet_balance=12.6,today_gained=25 WHERE id=?`).run(account.id)
  const now = Date.now()
  const add = db.prepare(`INSERT OR IGNORE INTO ledger(account_id,external_id,kind,title,amount_yuan,score_change,water_ml,occurred_at,details) VALUES(?,?,?,?,?,?,?,?,?)`)
  add.run(account.id, 'demo-water-1', 'water', '热水 · 接水消费', .18, -180, 720, now - 3600000, '{}')
  add.run(account.id, 'demo-score-1', 'score', '每日签到', 0, 5, null, now - 7200000, '{}')
  add.run(account.id, 'demo-score-2', 'score', '浏览积分任务', 0, 20, null, now - 10800000, '{}')
}
