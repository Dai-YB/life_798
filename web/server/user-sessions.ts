import { credentialGeneration } from './crypto.js'
import { db, getAccountById, publicAccount } from './db.js'

export const userSessionLifetime = 7 * 86400000
export const userGeneration = (hash: string) => credentialGeneration('user', hash)

type Membership = { account_id: number; credential_generation: string; expires_at: number; last_seen_at: number }

export function browserAccounts(token: string, now = Date.now()) {
  const memberships = db.prepare('SELECT * FROM session_accounts WHERE session_token=? ORDER BY last_seen_at DESC,account_id').all(token) as Membership[]
  return memberships.flatMap(membership => {
    const account = getAccountById(membership.account_id)
    if (!account?.enabled || membership.expires_at <= now || membership.credential_generation !== userGeneration(account.access_code_hash)) {
      db.prepare('DELETE FROM session_accounts WHERE session_token=? AND account_id=?').run(token, membership.account_id)
      return []
    }
    return [{ ...publicAccount(account), authorizationExpired: account.auth_until <= now,
      activeWaterCount: Number((db.prepare("SELECT COUNT(*) count FROM water_sessions WHERE account_id=? AND status IN ('starting','running','stopping','reconciling')").get(account.id) as { count: number }).count) }]
  })
}

export function resolveBrowserAccount(token: string, requestedAccountId?: number, now = Date.now()) {
  const accounts = browserAccounts(token, now)
  const browser = db.prepare("SELECT active_account_id FROM sessions WHERE token=? AND role='user' AND expires_at>?").get(token, now) as { active_account_id: number | null } | undefined
  if (!browser) return null
  const selected = requestedAccountId === undefined
    ? accounts.find(account => account.id === browser.active_account_id) || accounts[0]
    : accounts.find(account => account.id === requestedAccountId)
  if (!selected) return null
  if (requestedAccountId === undefined && browser.active_account_id !== selected.id) {
    db.prepare('UPDATE sessions SET active_account_id=? WHERE token=?').run(selected.id, token)
  }
  return selected
}

export function attachBrowserAccount(token: string, accountId: number, now = Date.now()) {
  const account = getAccountById(accountId)
  if (!account) throw new Error('账号不存在')
  db.transaction(() => {
    db.prepare(`INSERT INTO session_accounts(session_token,account_id,credential_generation,expires_at,created_at,last_seen_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(session_token,account_id) DO UPDATE SET credential_generation=excluded.credential_generation,expires_at=excluded.expires_at,last_seen_at=excluded.last_seen_at`)
      .run(token, accountId, userGeneration(account.access_code_hash), now + userSessionLifetime, now, now)
    db.prepare('UPDATE sessions SET active_account_id=?,expires_at=?,last_seen_at=? WHERE token=?').run(accountId, now + userSessionLifetime, now, token)
    // Keep the existing maximum of three browser logins per account. Removing an
    // old membership must not sign out unrelated accounts in that browser.
    db.prepare(`DELETE FROM session_accounts WHERE account_id=? AND session_token IN
      (SELECT session_token FROM session_accounts WHERE account_id=? ORDER BY last_seen_at DESC,created_at DESC LIMIT -1 OFFSET 3)`).run(accountId, accountId)
  })()
}

export function detachBrowserAccount(token: string, accountId: number) {
  db.prepare('DELETE FROM session_accounts WHERE session_token=? AND account_id=?').run(token, accountId)
  const account = resolveBrowserAccount(token)
  if (!account) db.prepare("DELETE FROM sessions WHERE token=? AND role='user'").run(token)
  return account
}

export function revokeAccountSessions(accountId: number) {
  db.prepare('DELETE FROM session_accounts WHERE account_id=?').run(accountId)
}
