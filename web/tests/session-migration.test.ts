import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'

it('旧单账号会话升级后保留登录，多设备与待结算记录可跨重启共存', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'life798-migration-'))
  process.env.DATABASE_PATH = join(directory, 'old.db')
  process.env.MASTER_KEY = 'migration-test-master-key-2026-abcdefgh'
  process.env.DEMO_MODE = 'true'
  const { hashAccessCode, credentialGeneration, encrypt } = await import('../server/crypto.js')
  const now = Date.now(), hash = hashAccessCode('life798')
  const old = new Database(process.env.DATABASE_PATH)
  old.exec(`CREATE TABLE accounts (id INTEGER PRIMARY KEY AUTOINCREMENT,phone TEXT NOT NULL UNIQUE,name TEXT NOT NULL DEFAULT '',access_code_hash TEXT NOT NULL DEFAULT '',must_change_access_code INTEGER NOT NULL DEFAULT 0,user_token TEXT NOT NULL DEFAULT '',app_token TEXT NOT NULL DEFAULT '',uid TEXT NOT NULL DEFAULT '',eid TEXT NOT NULL DEFAULT '',auth_until INTEGER NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,auto_tasks INTEGER NOT NULL DEFAULT 1,auto_deduct INTEGER NOT NULL DEFAULT 1,available_score INTEGER NOT NULL DEFAULT 0,wallet_balance REAL NOT NULL DEFAULT 0,today_gained INTEGER NOT NULL DEFAULT 0,last_score_sync INTEGER,last_sign_date TEXT,user_login_valid INTEGER,app_login_valid INTEGER,last_auth_check INTEGER,last_financial_sync INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
    CREATE TABLE sessions (token TEXT PRIMARY KEY,account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,role TEXT NOT NULL DEFAULT 'user',credential_generation TEXT NOT NULL DEFAULT '',expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL,last_seen_at INTEGER NOT NULL);
    CREATE TABLE water_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT,account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,device_id TEXT NOT NULL,status TEXT NOT NULL,started_at INTEGER NOT NULL,finished_at INTEGER,result TEXT NOT NULL DEFAULT '{}');
    CREATE UNIQUE INDEX idx_one_active_water_per_account ON water_sessions(account_id) WHERE status IN ('starting','running','stopping','reconciling','settlement_pending')`)
  old.prepare('INSERT INTO accounts(phone,name,access_code_hash,auth_until,created_at,updated_at) VALUES(?,?,?,?,?,?)').run('13800000001', '旧账号', hash, now + 86400000, now, now)
  const app = encrypt('existing-app'), points = encrypt('existing-points')
  old.prepare('UPDATE accounts SET app_token=?,user_token=?,app_login_valid=1,user_login_valid=0,last_auth_check=? WHERE id=1').run(app, points, now)
  old.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?)').run('old-hashed-session', 1, 'user', credentialGeneration('user', hash), now + 86400000, now, now)
  old.prepare('INSERT INTO water_sessions(account_id,device_id,status,started_at) VALUES(?,?,?,?)').run(1, 'device-123', 'settlement_pending', now)
  old.close()
  const { db, getAccountById, publicAccount } = await import('../server/db.js')
  try {
    const migrated = getAccountById(1)!
    expect(migrated).toMatchObject({ app_token: app, user_token: points, app_login_valid: 1, user_login_valid: 0, app_score_valid: null, last_auth_check: now })
    expect(publicAccount(migrated)).toMatchObject({ appLoginState: 'valid', userLoginState: 'unknown' })
    expect(db.prepare('SELECT account_id,active_account_id FROM sessions').get()).toEqual({ account_id: null, active_account_id: 1 })
    expect(db.prepare('SELECT account_id,credential_generation FROM session_accounts').get()).toEqual({ account_id: 1, credential_generation: credentialGeneration('user', hash) })
    const insert = db.prepare('INSERT INTO water_sessions(account_id,device_id,status,started_at) VALUES(?,?,?,?)')
    expect(() => insert.run(1, 'device-123', 'running', now + 1)).not.toThrow()
    expect(() => insert.run(1, 'device-456', 'running', now + 1)).not.toThrow()
    expect(() => insert.run(1, 'device-123', 'starting', now + 2)).toThrow()
    const sessions = await import('../server/user-sessions.js')
    expect(sessions.resolveBrowserAccount('old-hashed-session')?.id).toBe(1)
    db.prepare('DELETE FROM accounts WHERE id=1').run()
    expect(db.prepare('SELECT COUNT(*) n FROM sessions').get()).toEqual({ n: 1 })
    expect(sessions.resolveBrowserAccount('old-hashed-session')).toBeNull()
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
