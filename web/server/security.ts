import { createHash } from 'node:crypto'
import type { Request, Response } from 'express'
import { db } from './db.js'

type Scope = 'admin-login' | 'user-login' | 'user-sms'
type Policy = { maxFailures: number; windowMs: number; cooldownMs: number }
type AttemptRow = { failures: number; window_started_at: number; blocked_until: number }

const policies: Record<Scope, Policy> = {
  'admin-login': { maxFailures: 5, windowMs: 15 * 60_000, cooldownMs: 15 * 60_000 },
  'user-login': { maxFailures: 8, windowMs: 15 * 60_000, cooldownMs: 10 * 60_000 },
  // A shared bootstrap code means an attacker can create fresh sessions. Count
  // SMS sends by both source IP and account phone across sessions, and never
  // clear this bucket after a successful verification.
  'user-sms': { maxFailures: 5, windowMs: 60 * 60_000, cooldownMs: 60 * 60_000 }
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

export function rejectIfSmsLimited(req: Request, res: Response, phone: string) {
  const seconds = remainingCooldown('user-sms', req, phone)
  if (!seconds) return false
  res.setHeader('Retry-After', String(seconds))
  res.status(429).json({ error: '安全验证短信发送过多，请稍后重试', retryAfter: seconds })
  return true
}

export function recordSmsSend(req: Request, phone: string, now = Date.now()) {
  return recordLoginFailure('user-sms', req, phone, now)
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
  // Product policy: more than eight characters. Keep the common-password and
  // username checks below so lowering the former 16-character requirement
  // does not turn well-known weak credentials into accepted admin passwords.
  if (password.length < 9 || password.length > 128) return false
  const lowered = password.toLowerCase()
  if (username.length >= 3 && lowered.includes(username.toLowerCase())) return false
  return !['password', 'admin123', 'change-this', 'change_me', 'changeme', 'example', 'life798', '12345678', 'qwerty'].some(part => lowered.includes(part))
}

export function isStrongAccessCode(code: string) {
  if (code.length < 12 || code.length > 128) return false
  if (![/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z\d]/].every(pattern => pattern.test(code))) return false
  const lowered = code.toLowerCase()
  return !['life798', '123456', 'password', 'qwerty', 'change-this', 'changeme', 'example'].some(part => lowered.includes(part))
}

export function assertProductionSecurity() {
  const demo = process.env.DEMO_MODE !== 'false'
  if (demo) {
    const publicOrigin = process.env.PUBLIC_ORIGIN || ''
    if (process.env.NODE_ENV === 'production' && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(publicOrigin)) {
      throw new Error('生产构建的 DEMO_MODE 必须明确配置本机 PUBLIC_ORIGIN；公开部署必须设置 DEMO_MODE=false')
    }
    return
  }
  const username = process.env.ADMIN_USERNAME || ''
  const password = process.env.ADMIN_PASSWORD || ''
  const masterKey = process.env.MASTER_KEY || ''
  if (!/^[A-Za-z0-9_.@+-]{4,128}$/.test(username) || /^admin$/i.test(username)) {
    throw new Error('生产环境 ADMIN_USERNAME 必须为 4-128 位账号或邮箱格式，且不能使用 admin')
  }
  if (!isStrongAdminPassword(password, username)) {
    throw new Error('生产环境 ADMIN_PASSWORD 必须至少 9 位，且不能包含管理员账号或常见弱口令')
  }
  const distinct = new Set(masterKey).size
  if (masterKey.length < 32 || distinct < 12 || /replace|development|change-this|^(.)\1+$/i.test(masterKey)) {
    throw new Error('生产环境 MASTER_KEY 必须是至少 32 位的随机密钥')
  }
  let gateway: URL
  try { gateway = new URL(process.env.API_GATEWAY || '') } catch { throw new Error('生产环境必须配置有效的 API_GATEWAY') }
  if (gateway.protocol !== 'https:') throw new Error('生产环境 API_GATEWAY 必须使用 HTTPS')
  const protocol = process.env.UPSTREAM_PROTOCOL || 'latest'
  if (!['latest', 'legacy-dual'].includes(protocol)) throw new Error('UPSTREAM_PROTOCOL 只能是 latest 或 legacy-dual')
  if (!process.env.API_CID?.trim()) throw new Error('生产环境必须配置 API_CID')
  if (protocol === 'latest') {
    const salt = process.env.SIGN_SALT?.trim() || ''
    if (!salt) throw new Error('latest 协议必须配置 SIGN_SALT')
    if (salt === 'aslkdvcniu34h9tgufh278wv2') {
      throw new Error('SIGN_SALT 是已失效的旧版值；请按 ilife798 v1.3.10 更新后再启动，避免所有签到和积分任务静默失败')
    }
  }
  if (protocol === 'legacy-dual' && (!process.env.APP_SIGN_SALT?.trim() || !process.env.MINI_SIGN_SALT?.trim())) {
    throw new Error('legacy-dual 协议必须分别配置 APP_SIGN_SALT 与 MINI_SIGN_SALT')
  }
  if (!process.env.PUBLIC_ORIGIN?.startsWith('https://') || process.env.COOKIE_SECURE === 'false') {
    throw new Error('生产环境必须配置 HTTPS 的 PUBLIC_ORIGIN，并启用安全 Cookie')
  }
}
