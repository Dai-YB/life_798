import { createHash } from 'node:crypto'
import type { Request, Response } from 'express'
import { db } from './db.js'

type Scope = 'admin-login' | 'user-login'
type Policy = { maxFailures: number; windowMs: number; cooldownMs: number }
type AttemptRow = { failures: number; window_started_at: number; blocked_until: number }

const policies: Record<Scope, Policy> = {
  'admin-login': { maxFailures: 5, windowMs: 15 * 60_000, cooldownMs: 15 * 60_000 },
  'user-login': { maxFailures: 8, windowMs: 15 * 60_000, cooldownMs: 10 * 60_000 }
}

const fingerprint = (kind: string, value: string) => createHash('sha256')
  .update(`${kind}\0${value.trim().toLowerCase()}\0${process.env.MASTER_KEY || 'development'}`)
  .digest('hex')

function keys(req: Request, principal: string) {
  return [fingerprint('ip', req.ip || req.socket.remoteAddress || 'unknown'), fingerprint('principal', principal)]
}

export function remainingCooldown(scope: Scope, req: Request, principal: string, now = Date.now()) {
  let blockedUntil = 0
  for (const key of keys(req, principal)) {
    const row = db.prepare('SELECT failures,window_started_at,blocked_until FROM auth_attempts WHERE scope=? AND key_hash=?').get(scope, key) as AttemptRow | undefined
    if (row?.blocked_until && row.blocked_until > now) blockedUntil = Math.max(blockedUntil, row.blocked_until)
  }
  return Math.max(0, Math.ceil((blockedUntil - now) / 1000))
}

export function rejectIfCoolingDown(scope: Scope, req: Request, res: Response, principal: string) {
  const seconds = remainingCooldown(scope, req, principal)
  if (!seconds) return false
  res.setHeader('Retry-After', String(seconds))
  res.status(429).json({ error: `登录失败次数过多，请在 ${Math.ceil(seconds / 60)} 分钟后重试`, retryAfter: seconds })
  return true
}

export function recordLoginFailure(scope: Scope, req: Request, principal: string, now = Date.now()) {
  const policy = policies[scope]
  const upsert = db.prepare(`
    INSERT INTO auth_attempts(scope,key_hash,failures,window_started_at,blocked_until,updated_at)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(scope,key_hash) DO UPDATE SET
      failures=excluded.failures,
      window_started_at=excluded.window_started_at,
      blocked_until=excluded.blocked_until,
      updated_at=excluded.updated_at
  `)
  let retryAfter = 0
  db.transaction(() => {
    for (const key of keys(req, principal)) {
      const row = db.prepare('SELECT failures,window_started_at,blocked_until FROM auth_attempts WHERE scope=? AND key_hash=?').get(scope, key) as AttemptRow | undefined
      const withinWindow = !!row && now - row.window_started_at <= policy.windowMs
      const failures = withinWindow ? row.failures + 1 : 1
      const windowStarted = withinWindow ? row!.window_started_at : now
      const blockedUntil = failures >= policy.maxFailures ? now + policy.cooldownMs : 0
      upsert.run(scope, key, failures, windowStarted, blockedUntil, now)
      retryAfter = Math.max(retryAfter, Math.ceil((blockedUntil - now) / 1000))
    }
    db.prepare('DELETE FROM auth_attempts WHERE updated_at<?').run(now - 7 * 86400_000)
  })()
  return retryAfter
}

export function clearLoginFailures(scope: Scope, req: Request, principal: string) {
  const remove = db.prepare('DELETE FROM auth_attempts WHERE scope=? AND key_hash=?')
  db.transaction(() => keys(req, principal).forEach(key => remove.run(scope, key)))()
}

export function isStrongAdminPassword(password: string, username = '') {
  if (password.length < 16 || password.length > 128) return false
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z\d]/].filter(pattern => pattern.test(password)).length
  if (classes < 3) return false
  const lowered = password.toLowerCase()
  if (username.length >= 3 && lowered.includes(username.toLowerCase())) return false
  return !['password', 'admin123', 'change-this', 'change_me', 'changeme', 'example', 'life798', '12345678', 'qwerty'].some(part => lowered.includes(part))
}

export function assertProductionSecurity() {
  if (process.env.DEMO_MODE !== 'false') return
  const username = process.env.ADMIN_USERNAME || ''
  const password = process.env.ADMIN_PASSWORD || ''
  const masterKey = process.env.MASTER_KEY || ''
  if (!/^[A-Za-z0-9_.-]{4,64}$/.test(username) || /^admin$/i.test(username)) {
    throw new Error('生产环境 ADMIN_USERNAME 必须为 4-64 位且不能使用 admin')
  }
  if (!isStrongAdminPassword(password, username)) {
    throw new Error('生产环境 ADMIN_PASSWORD 必须至少 16 位、包含至少三类字符，且不能包含账号或常见弱口令')
  }
  if (masterKey.length < 32 || /replace|development|change-this/i.test(masterKey)) {
    throw new Error('生产环境 MASTER_KEY 必须是至少 32 位的随机密钥')
  }
  if (!process.env.PUBLIC_ORIGIN?.startsWith('https://') || process.env.COOKIE_SECURE === 'false') {
    throw new Error('生产环境必须配置 HTTPS 的 PUBLIC_ORIGIN，并启用安全 Cookie')
  }
}
