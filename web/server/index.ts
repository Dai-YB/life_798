import 'dotenv/config'
import express, { type NextFunction, type Request, type Response } from 'express'
import cookieParser from 'cookie-parser'
import compression from 'compression'
import helmet from 'helmet'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { acknowledgeScoreExchangeReminder, accountSecret, allAccounts, db, getAccountById, getAccountByPhone, INITIAL_ACCESS_CODE, maskPhone, publicAccount, refreshScoreExchangeReminder, seedDemo, setLoginValidity, setScoreLoginValidity, upsertAccount, type AccountRow } from './db.js'
import { credentialGeneration, hashAccessCode, newToken, safeEqual, sessionTokenHash, verifyAccessCode } from './crypto.js'
import { captchaKey, collectDevices, loginVersion, normalizeDeviceId, normalizeLoginResponse, parseDeviceStatus, upstream, UpstreamLoginError, walletAllowsAlipay, type WaterPayment } from './upstream.js'
import { parseBillDetail, parseBillList, parseDeviceInput, resolveQrPayload } from './upstream-data.js'
import { activeTaskIds, forceStopTask, getTaskSchedule, requestTaskPause, runAllTasks, runTasks, startScheduler, taskRunAccount, updateTaskSchedule } from './tasks.js'
import { pendingCheck, shanghaiDay } from './task-evidence.js'
import { assertProductionSecurity, clearLoginFailures, isStrongAccessCode, recordLoginFailure, recordSmsSend, rejectIfCoolingDown, rejectIfSmsLimited } from './security.js'
import { checkLoginAccess, findSettlementForSession, syncAccountSnapshot } from './sync.js'
import { attachBrowserAccount, browserAccounts, detachBrowserAccount, resolveBrowserAccount, revokeAccountSessions, userSessionLifetime } from './user-sessions.js'
import { confirmScoreExchangeTarget, resolveScoreExchangeTarget, ScoreExchangeTargetError, type ScoreExchangeTarget } from './score-exchange-target.js'

export const app = express()
const webVersion: string = createRequire(import.meta.url)('../package.json').version
const port = Number(process.env.PORT || 3103)
const isProd = process.env.NODE_ENV === 'production'
const origin = process.env.PUBLIC_ORIGIN
const adminUsername = process.env.ADMIN_USERNAME || 'admin'
const backgroundSyncAttemptAt = new Map<number, number>()
const manualSyncAttemptAt = new Map<number, number>()
const loginCheckAttemptAt = new Map<number, number>()
const secureCookie = process.env.COOKIE_SECURE
  ? process.env.COOKIE_SECURE !== 'false'
  : Boolean(origin?.startsWith('https://'))

assertProductionSecurity()
// Seed only after production-safety validation has succeeded. A rejected public
// demo configuration must never leave the known demo credential in its volume.
seedDemo()
app.disable('x-powered-by')
app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : false)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', 'blob:'],
      mediaSrc: ["'self'", 'blob:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'none'"],
      frameAncestors: ["'none'"],
      formAction: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false
}))
app.use(compression())
app.use(express.json({ limit: '1mb' }))
app.use(cookieParser())
app.use((req, res, next) => {
  // Always revalidate the entry page after an upgrade; its JS filenames change.
  res.setHeader('Cache-Control', req.path.startsWith('/api/') ? 'no-store' : req.path.startsWith('/assets/') ? 'public, max-age=3600' : 'no-cache')
  if (origin && req.headers.origin && req.headers.origin !== origin) return res.status(403).json({ error: '来源不受信任' })
  next()
})

type AuthRequest = Request & { auth?: { role: 'user' | 'admin'; accountId: number | null; token: string; authorizationExpired: boolean; mustChangeAccessCode: boolean } }
const adminSessionLifetime = 12 * 60 * 60_000
const adminGeneration = () => credentialGeneration('admin', `${adminUsername}\0${process.env.ADMIN_PASSWORD || ''}`)
const cookieOptions = { httpOnly: true, secure: secureCookie, sameSite: 'lax' as const }
const adminCookie = 'life798_admin_session'
const adminCookieOptions = { ...cookieOptions, path: '/api/admin' }
const userCookieOptions = { ...cookieOptions, path: '/', maxAge: userSessionLifetime }

// Browsers can send both cookies to /api/admin. Never infer the intended role
// from cookie order or fall back to a different role when one session expires.
function admin(req: AuthRequest, res: Response, next: NextFunction) {
  const token = sessionTokenHash(String(req.cookies[adminCookie] || ''))
  const now = Date.now()
  const row = db.prepare("SELECT credential_generation,created_at,expires_at FROM sessions WHERE token=? AND role='admin'").get(token) as
    { credential_generation: string; created_at: number; expires_at: number } | undefined
  if (!row || row.expires_at <= now || now - row.created_at >= adminSessionLifetime || row.credential_generation !== adminGeneration()) {
    if (row) db.prepare("DELETE FROM sessions WHERE token=? AND role='admin'").run(token)
    return res.status(401).json({ error: '请重新登录管理后台' })
  }
  req.auth = { role: 'admin', accountId: null, token, authorizationExpired: false, mustChangeAccessCode: false }
  next()
}

function session(req: AuthRequest, res: Response, next: NextFunction) {
  const rawToken = String(req.cookies.life798_session || '')
  const token = sessionTokenHash(rawToken)
  const now = Date.now()
  const row = db.prepare("SELECT last_seen_at FROM sessions WHERE token=? AND role='user' AND expires_at>?").get(token, now) as { last_seen_at: number } | undefined
  if (!row) return res.status(401).json({ error: '登录已失效，请重新登录' })
  const header = req.get('X-Account-Id')
  if (header !== undefined && (!/^\d+$/.test(header) || !Number.isSafeInteger(Number(header)) || Number(header) <= 0)) return res.status(400).json({ error: '账号标识无效' })
  const account = resolveBrowserAccount(token, header === undefined ? undefined : Number(header), now)
  // Never fall back to a different account for an explicitly scoped request.
  if (!account) return res.status(401).json({ error: '该账号登录已失效，请重新登录', code: 'ACCOUNT_SESSION_EXPIRED' })
  db.prepare('UPDATE session_accounts SET expires_at=?,last_seen_at=? WHERE session_token=? AND account_id=? AND last_seen_at<=?')
    .run(now + userSessionLifetime, now, token, account.id, now - 5 * 60_000)
  if (now - row.last_seen_at >= 5 * 60_000) {
    db.prepare('UPDATE sessions SET expires_at=?,last_seen_at=? WHERE token=?').run(now + userSessionLifetime, now, token)
    res.cookie('life798_session', rawToken, userCookieOptions)
  }
  req.auth = { role: 'user', accountId: account.id, token, authorizationExpired: account.authorizationExpired, mustChangeAccessCode: !!account.mustChangeAccessCode }
  next()
}
const user = (req: AuthRequest, res: Response, next: NextFunction) => session(req, res, () => req.auth?.accountId
  ? req.auth.authorizationExpired ? res.status(403).json({ error: '账号授权已到期：只能停止当前取水，请联系管理员续期' }) : next()
  : res.status(403).json({ error: '需要用户账号' }))
const userAllowExpired = (req: AuthRequest, res: Response, next: NextFunction) => session(req, res, () => req.auth?.accountId
  ? next()
  : res.status(403).json({ error: '需要用户账号' }))
const accountFor = (req: AuthRequest) => accountSecret(getAccountById(req.auth!.accountId!)!)
const activeWaterStatuses = "'starting','running','stopping','reconciling'"
const blockingWaterStatuses = "'starting','running','stopping','reconciling','settlement_pending'"
// The device is already idle in settlement_pending; only the upstream bill is
// late. Bills are keyed by id in the ledger, so the regular sync still imports
// a late bill after the session has been finished locally.
const settlementTimeoutMs = Math.min(600, Math.max(30, Number.parseInt(process.env.WATER_SETTLEMENT_TIMEOUT_SECONDS || '60', 10) || 60)) * 1000

function businessOperationBlocker(accountId: number) {
  if (db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(accountId)) return '取水或账单核验'
  if (activeTaskIds().has(accountId) || db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(accountId)) return '积分任务'
  if (db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(accountId)) return '积分兑换核验'
  return null
}

function tokenRefreshActive(accountId: number) {
  return !!db.prepare('SELECT 1 FROM token_refresh_locks l JOIN accounts a ON a.phone=l.phone WHERE a.id=?').get(accountId)
}

function accountOperationBlocker(accountId: number) {
  return tokenRefreshActive(accountId) ? '登录令牌刷新' : businessOperationBlocker(accountId)
}

function claimTokenRefresh(phone: string, accountId: number | null, platform: 'unified' | 'app') {
  try {
    return db.transaction(() => {
      if (accountId) {
        const blocker = businessOperationBlocker(accountId)
        if (blocker) return blocker
      }
      db.prepare('INSERT INTO token_refresh_locks(phone,account_id,platform,started_at) VALUES(?,?,?,?)').run(phone, accountId, platform, Date.now())
      return null
    })()
  } catch {
    return '另一项登录验证'
  }
}

function releaseTokenRefresh(phone: string) {
  db.prepare('DELETE FROM token_refresh_locks WHERE phone=?').run(phone)
}

const asyncRoute = (fn: (req: AuthRequest, res: Response) => Promise<unknown> | unknown) => (req: AuthRequest, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next)
const phoneSchema = z.string().regex(/^1\d{10}$/, '请输入正确的手机号')
const shanghaiStartOfDay = (now = Date.now()) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(now)).map(part => [part.type, part.value]))
  return Date.parse(`${parts.year}-${parts.month}-${parts.day}T00:00:00+08:00`)
}

app.get('/api/health', (_req, res) => res.json({ ok: true, webVersion, loginVersion: upstream.demo ? null : loginVersion, demo: upstream.demo, scheduler: getTaskSchedule(), now: Date.now() }))
app.post('/api/auth/login', asyncRoute((req, res) => {
  const body = z.object({ phone: phoneSchema, code: z.string().min(1).max(128) }).parse(req.body)
  if (rejectIfCoolingDown('user-login', req, res, body.phone)) return
  const account = getAccountByPhone(body.phone)
  if (!verifyAccessCode(body.code, account?.access_code_hash || '') || !account || !account.enabled) {
    const retryAfter = recordLoginFailure('user-login', req, body.phone)
    if (retryAfter) {
      res.setHeader('Retry-After', String(retryAfter))
      return res.status(429).json({ error: '登录失败次数过多，请稍后重试', retryAfter })
    }
    return res.status(401).json({ error: '手机号或访问口令错误' })
  }
  if (account.auth_until <= Date.now()) return res.status(403).json({ error: '账号授权已到期，请联系管理员续期' })
  if (!upstream.demo && !account.user_token && !account.app_token) return res.status(403).json({ error: '该账号尚未完成后台登录验证，请联系管理员' })
  clearLoginFailures('user-login', req, body.phone)
  const now = Date.now(), expires = now + userSessionLifetime
  const existingToken = String(req.cookies.life798_session || '')
  const existingHash = sessionTokenHash(existingToken)
  const existing = db.prepare("SELECT token FROM sessions WHERE token=? AND role='user' AND expires_at>?").get(existingHash, now)
  const token = existing ? existingToken : newToken(), hashedToken = sessionTokenHash(token)
  db.transaction(() => {
    db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(now)
    if (!existing) db.prepare(`INSERT INTO sessions(token,role,credential_generation,expires_at,created_at,last_seen_at) VALUES(?,'user','multi-account-v1',?,?,?)`).run(hashedToken, expires, now, now)
    attachBrowserAccount(hashedToken, account.id, now)
  })()
  res.cookie('life798_session', token, userCookieOptions)
  return res.json({ account: publicAccount(account), accounts: browserAccounts(hashedToken), expiresAt: expires })
}))
app.post('/api/auth/admin', asyncRoute((req, res) => {
  const body = z.object({ username: z.string().min(1).max(128), password: z.string().min(1).max(128) }).parse(req.body)
  if (rejectIfCoolingDown('admin-login', req, res, body.username)) return
  const usernameValid = safeEqual(body.username, adminUsername)
  const passwordValid = safeEqual(body.password, process.env.ADMIN_PASSWORD || '')
  const valid = usernameValid && passwordValid
  if (!valid) {
    const retryAfter = recordLoginFailure('admin-login', req, body.username)
    if (retryAfter) {
      res.setHeader('Retry-After', String(retryAfter))
      return res.status(429).json({ error: '登录失败次数过多，请稍后重试', retryAfter })
    }
    return res.status(401).json({ error: '管理员账号或密码错误' })
  }
  clearLoginFailures('admin-login', req, body.username)
  const token = newToken(), now = Date.now(), expires = now + adminSessionLifetime
  db.prepare("DELETE FROM sessions WHERE expires_at<=? OR role='admin'").run(now)
  db.prepare(`INSERT INTO sessions(token,account_id,role,credential_generation,expires_at,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?)`).run(sessionTokenHash(token), null, 'admin', adminGeneration(), expires, now, now)
  res.cookie(adminCookie, token, { ...adminCookieOptions, maxAge: adminSessionLifetime })
  return res.json({ role: 'admin', expiresAt: expires })
}))
app.get('/api/admin/me', admin, (_req, res) => res.json({ role: 'admin' }))
app.post('/api/admin/logout', (req, res) => {
  const token = sessionTokenHash(String(req.cookies[adminCookie] || ''))
  db.prepare("DELETE FROM sessions WHERE token=? AND role='admin'").run(token)
  res.clearCookie(adminCookie, adminCookieOptions)
  res.json({ ok: true })
})
app.get('/api/auth/me', session, asyncRoute((req, res) => {
  const row = getAccountById(req.auth!.accountId!)
  if (!row || !row.enabled) return res.status(403).json({ error: '账号授权不可用' })
  return res.json({ role: 'user', account: publicAccount(row), accounts: browserAccounts(req.auth!.token), authorizationExpired: row.auth_until <= Date.now() })
}))
app.get('/api/auth/accounts', userAllowExpired, (req: AuthRequest, res) => res.json({ accounts: browserAccounts(req.auth!.token) }))
app.post('/api/auth/switch', userAllowExpired, asyncRoute((req, res) => {
  const { accountId } = z.object({ accountId: z.number().int().positive() }).parse(req.body)
  const account = resolveBrowserAccount(req.auth!.token, accountId)
  if (!account) return res.status(403).json({ error: '请先登录这个账号后再切换' })
  const now = Date.now()
  db.prepare('UPDATE sessions SET active_account_id=? WHERE token=?').run(account.id, req.auth!.token)
  db.prepare('UPDATE session_accounts SET expires_at=?,last_seen_at=? WHERE session_token=? AND account_id=?').run(now + userSessionLifetime, now, req.auth!.token, account.id)
  return res.json({ account, accounts: browserAccounts(req.auth!.token) })
}))
app.post('/api/auth/logout', asyncRoute((req, res) => {
  // Cached pre-upgrade admin pages send an empty POST here. A 307 preserves
  // the method and lets the browser attach the path-scoped admin cookie.
  if (!Object.keys(req.body ?? {}).length && !req.get('X-Account-Id')) return res.redirect(307, '/api/admin/logout')
  const token = sessionTokenHash(String(req.cookies.life798_session || ''))
  const row = db.prepare("SELECT 1 FROM sessions WHERE token=? AND role='user' AND expires_at>?").get(token, Date.now())
  const body = z.object({ scope: z.enum(['current', 'all']).default('current'), accountId: z.number().int().positive().optional(), confirmRunning: z.boolean().default(false) }).parse(req.body || {})
  if (row) {
    const requested = body.accountId ?? (req.get('X-Account-Id') ? Number(req.get('X-Account-Id')) : undefined)
    const current = body.scope === 'current' ? resolveBrowserAccount(token, requested) : null
    if (body.scope === 'current' && !current) return res.status(409).json({ error: '账号已退出，请刷新后重试' })
    const affected = current ? [current] : browserAccounts(token)
    const running = affected.filter(account => account.activeWaterCount > 0)
    if (!body.confirmRunning && running.length) {
      const phones = running.map(account => maskPhone(account.phone)).join('、')
      return res.status(409).json({ code: 'WATER_LOGOUT_CONFIRM', error: `${phones} 仍有取水作业未确认停止。退出不会停水，建议先切回对应账号停止取水。仍要退出吗？` })
    }
    if (current) {
      const remaining = detachBrowserAccount(token, current.id)
      if (remaining) return res.json({ ok: true, account: remaining, accounts: browserAccounts(token) })
    }
  }
  db.prepare("DELETE FROM sessions WHERE token=? AND role='user'").run(token)
  res.clearCookie('life798_session', { path: '/' })
  return res.json({ ok: true, account: null, accounts: [] })
}))

async function loginCaptcha() {
  const key = captchaKey()
  const image = await upstream.captcha(key)
  return { key, image: `data:${image.mime};base64,${image.bytes.toString('base64')}`, loginVersion: upstream.demo ? null : loginVersion }
}

async function sendChallenge(challengeId: string, phone: string, graphCode: string, key: string) {
  let sent = false
  try {
    const response = await upstream.sendSms(phone, graphCode, key)
    sent = response?.code === 0
    return response
  } finally {
    // Failed requests still count against the cooldown, but cannot be verified.
    if (!sent) db.prepare('UPDATE sms_challenges SET consumed_at=? WHERE id=? AND consumed_at IS NULL').run(Date.now(), challengeId)
  }
}

app.get('/api/account/captcha', session, asyncRoute(async (req, res) => {
  if (req.auth!.role !== 'user' || !req.auth!.accountId) return res.status(403).json({ error: '需要用户账号' })
  const account = getAccountById(req.auth!.accountId)
  if (!account?.enabled || !account.must_change_access_code) return res.status(400).json({ error: '当前账号不需要首次安全验证' })
  if (account.auth_until <= Date.now()) return res.status(403).json({ error: '账号授权已到期，请联系管理员续期后重新登录' })
  return res.json(await loginCaptcha())
}))

app.post('/api/account/access-code/sms', session, asyncRoute(async (req, res) => {
  if (req.auth!.role !== 'user' || !req.auth!.accountId) return res.status(403).json({ error: '需要用户账号' })
  const body = z.object({ graphCode: z.string().min(1).max(16), key: z.string().min(8).max(128) }).parse(req.body)
  const account = getAccountById(req.auth!.accountId)
  if (!account?.enabled || !account.must_change_access_code) return res.status(400).json({ error: '当前账号不需要首次安全验证' })
  if (account.auth_until <= Date.now()) return res.status(403).json({ error: '账号授权已到期，请联系管理员续期后重新登录' })
  if (rejectIfSmsLimited(req, res, account.phone)) return
  // This is intentionally global per phone, not per session: the public
  // bootstrap code can create fresh sessions and must not bypass SMS throttling.
  const recent = db.prepare("SELECT created_at FROM sms_challenges WHERE phone=? AND platform='activation' ORDER BY created_at DESC LIMIT 1").get(account.phone) as { created_at: number } | undefined
  if (recent && Date.now() - recent.created_at < 60_000) {
    const retryAfter = Math.ceil((60_000 - (Date.now() - recent.created_at)) / 1000)
    res.setHeader('Retry-After', String(retryAfter))
    return res.status(429).json({ error: '安全验证短信发送过于频繁，请稍后重试', retryAfter })
  }
  const challengeId = randomBytes(16).toString('hex'), now = Date.now()
  // Reserve the phone-wide 60-second slot before awaiting the upstream call.
  // Otherwise parallel sessions created with the public bootstrap code could
  // all pass the read-only check and send a burst of messages.
  db.transaction(() => {
    db.prepare('DELETE FROM sms_challenges WHERE created_at<?').run(now - 2 * 60 * 60_000)
    db.prepare('INSERT INTO sms_challenges(id,admin_session,phone,platform,key_value,expires_at,created_at) VALUES(?,?,?,?,?,?,?)').run(challengeId, req.auth!.token, account.phone, 'activation', body.key, now + 10 * 60_000, now)
  })()
  recordSmsSend(req, account.phone, now)
  const response = await sendChallenge(challengeId, account.phone, body.graphCode, body.key)
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || '短信发送失败' })
  return res.json({ ok: true, challengeId, maskedPhone: maskPhone(account.phone), message: response?.msg || '短信已发送' })
}))

app.post('/api/account/access-code', session, asyncRoute(async (req, res) => {
  if (req.auth!.role !== 'user' || !req.auth!.accountId) return res.status(403).json({ error: '需要用户账号' })
  if (req.auth!.authorizationExpired) return res.status(403).json({ error: '账号授权已到期，请联系管理员续期后重新登录' })
  const body = z.object({
    currentCode: z.string().min(1).max(128),
    newCode: z.string().min(1).max(128),
    confirmCode: z.string().min(1).max(128),
    challengeId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
    smsCode: z.string().min(4).max(16).optional()
  }).parse(req.body)
  const account = getAccountById(req.auth!.accountId)
  if (!account || !account.enabled) return res.status(403).json({ error: '账号授权不可用' })
  if (rejectIfCoolingDown('user-login', req, res, account.phone)) return
  if (!verifyAccessCode(body.currentCode, account.access_code_hash)) {
    const retryAfter = recordLoginFailure('user-login', req, account.phone)
    if (retryAfter) {
      res.setHeader('Retry-After', String(retryAfter))
      return res.status(429).json({ error: '当前口令校验失败次数过多，请稍后重试', retryAfter })
    }
    return res.status(400).json({ error: '当前访问口令不正确', code: 'CURRENT_ACCESS_CODE_INVALID' })
  }
  if (body.newCode !== body.confirmCode) return res.status(400).json({ error: '两次输入的新口令不一致' })
  if (!isStrongAccessCode(body.newCode)) return res.status(400).json({ error: '新口令至少 12 位，并需包含大小写字母、数字和符号，且不能使用常见弱口令' })
  if (verifyAccessCode(body.newCode, account.access_code_hash)) return res.status(400).json({ error: '新口令不能与当前口令相同' })
  const operationBlocker = accountOperationBlocker(account.id)
  if (operationBlocker) return res.status(409).json({ error: `当前仍有${operationBlocker}作业，请完成后再修改口令` })
  if (account.must_change_access_code) {
    if (!body.challengeId || !body.smsCode) return res.status(400).json({ error: '首次设置强口令必须先完成绑定手机号短信验证' })
    // Atomically consume the proof before the upstream await. This deliberately
    // makes an activation challenge one-shot so parallel requests cannot reuse
    // the same SMS proof to race two password changes.
    const claimed = db.prepare("UPDATE sms_challenges SET attempts=attempts+1,consumed_at=? WHERE id=? AND admin_session=? AND phone=? AND platform='activation' AND expires_at>? AND consumed_at IS NULL AND attempts<5").run(Date.now(), body.challengeId, req.auth!.token, account.phone, Date.now())
    if (!claimed.changes) return res.status(409).json({ error: '短信验证已失效，请重新获取验证码', code: 'ACTIVATION_RETRY_REQUIRED' })
    const lockProblem = claimTokenRefresh(account.phone, account.id, 'app')
    if (lockProblem) return res.status(409).json({ error: `当前正在执行${lockProblem}，请完成后重新获取验证码`, code: 'ACTIVATION_RETRY_REQUIRED' })
    try {
      let response: any
      try {
        response = await upstream.login(account.phone, body.smsCode)
      } catch (error) {
        if (error instanceof UpstreamLoginError) throw error
        return res.status(502).json({ error: '短信验证结果不确定，请稍后重新核验', code: 'ACTIVATION_RETRY_REQUIRED' })
      }
      if (response?.code !== 0) return res.status(400).json({ error: response?.msg || '短信验证码不正确，请重新获取验证码', code: 'ACTIVATION_RETRY_REQUIRED' })
      const activation = normalizeLoginResponse(response)
      if (!activation.token) {
        return res.status(502).json({ error: '短信验证成功响应缺少令牌，请重新获取验证码', code: 'ACTIVATION_RETRY_REQUIRED' })
      }
      const current = getAccountById(account.id)
      if (!current || !current.enabled || !current.must_change_access_code || current.access_code_hash !== account.access_code_hash || current.auth_until <= Date.now()) {
        return res.status(409).json({ error: '账号状态在验证期间已变化，请重新登录后再试', code: 'ACTIVATION_RESTART_REQUIRED' })
      }
      const currentBlocker = businessOperationBlocker(account.id)
      if (currentBlocker) {
        return res.status(409).json({ error: `验证期间启动了${currentBlocker}作业，请完成后重新获取验证码`, code: 'ACTIVATION_RETRY_REQUIRED' })
      }
      clearLoginFailures('user-login', req, account.phone)
      db.transaction(() => {
      upsertAccount({
        phone: account.phone,
        accessCode: body.newCode,
        mustChangeAccessCode: false,
        appToken: activation.token,
        uid: activation.uid || current.uid,
        eid: activation.eid || current.eid,
        authUntil: current.auth_until,
        autoTasks: true
      })
        revokeAccountSessions(account.id)
      })()
      return res.json({ ok: true, requiresLogin: true, message: '访问口令已修改，请使用新口令重新登录' })
    } finally {
      releaseTokenRefresh(account.phone)
    }
  }
  clearLoginFailures('user-login', req, account.phone)
  db.transaction(() => {
    db.prepare('UPDATE accounts SET access_code_hash=?,must_change_access_code=0,updated_at=? WHERE id=?').run(hashAccessCode(body.newCode), Date.now(), account.id)
    revokeAccountSessions(account.id)
  })()
  return res.json({ ok: true, requiresLogin: true, message: '访问口令已修改，请使用新口令重新登录' })
}))

app.get('/api/dashboard', userAllowExpired, asyncRoute((req, res) => {
  const account = getAccountById(req.auth!.accountId!)!
  const devices = db.prepare('SELECT id,device_id AS deviceId,official_name AS officialName,alias,is_default AS isDefault FROM devices WHERE account_id=? ORDER BY is_default DESC,id').all(account.id)
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts().map(part => [part.type, part.value]))
  const day = shanghaiStartOfDay()
  const month = Date.parse(`${parts.year}-${parts.month}-01T00:00:00+08:00`)
  const year = Date.parse(`${parts.year}-01-01T00:00:00+08:00`)
  const totals = (since: number) => db.prepare(`SELECT COALESCE(SUM(amount_yuan),0) amount,COALESCE(SUM(water_ml),0) water FROM ledger WHERE account_id=? AND kind='water' AND occurred_at>=?`).get(account.id, since) as any
  const runningSessions = db.prepare(`SELECT * FROM water_sessions WHERE account_id=? AND status IN (${activeWaterStatuses}) ORDER BY started_at DESC,id DESC`).all(account.id) as WaterSessionRow[]
  const recentWater = db.prepare(`SELECT * FROM water_sessions WHERE account_id=? ORDER BY started_at DESC,id DESC LIMIT 100`).all(account.id) as WaterSessionRow[]
  const presentWater = (row: WaterSessionRow) => {
    const result = readWaterResult(row)
    return { ...row, result, canRestart: canRestartWater(row, result), canStop: row.status === 'running' || (row.status === 'reconciling' && !!result.uncertainStart) }
  }
  const latestWater = db.prepare('SELECT * FROM water_sessions WHERE account_id=? ORDER BY started_at DESC LIMIT 1').get(account.id) as WaterSessionRow | undefined
  // 页面先拿本地快照；过期的远端资产在后台去重刷新，不阻塞移动端首屏。
  const lastAttempt = backgroundSyncAttemptAt.get(account.id) || 0
  if (!upstream.demo && (!account.last_financial_sync || Date.now() - account.last_financial_sync > 60_000) && Date.now() - lastAttempt > 5 * 60_000) {
    backgroundSyncAttemptAt.set(account.id, Date.now())
    void syncAccountSnapshot(account.id).catch(error => console.error('background account sync failed', error))
  }
  const pendingExchange = !!db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(account.id)
  const reminder = refreshScoreExchangeReminder(account.id, account.available_score)
  return res.json({
    account: {
      ...publicAccount(account),
      pendingExchange
    },
    devices,
    usage: { today: totals(day), month: totals(month), year: totals(year) },
    running: runningSessions[0] ? presentWater(runningSessions[0]) : null,
    runningSessions: runningSessions.map(presentWater),
    pausingTasks: !!db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running' AND pause_requested=1").get(account.id),
    recentWater: recentWater.map(presentWater),
    latestWater: latestWater ? { ...latestWater, result: readWaterResult(latestWater) } : null,
    scoreExchangeReminder: reminder.pending && !pendingExchange && account.enabled && account.auth_until > Date.now() ? reminder : null,
    demo: upstream.demo
  })
}))
app.post('/api/account/score-exchange-reminder/ack', user, (req: AuthRequest, res) => {
  acknowledgeScoreExchangeReminder(req.auth!.accountId!)
  return res.json({ ok: true })
})

app.post('/api/devices', user, asyncRoute(async (req, res) => {
  const body = z.object({ raw: z.string().min(1), alias: z.string().max(40).optional() }).parse(req.body)
  const account = accountFor(req), parsed = parseDeviceInput(body.raw)
  let id: string
  if (parsed.qrId) {
    if (!upstream.demo && !account.appToken) return res.status(409).json({ error: '用水登录未验证，无法解析设备二维码' })
    const checkedAt = Date.now()
    const response = await upstream.resolveQrDevice(account, parsed.qrId)
    if (response?.code === -99) setLoginValidity(account.id, 'app', false, checkedAt, account.app_token)
    const resolved = resolveQrPayload(response)
    if (!resolved) return res.status(422).json({ error: response?.msg || '二维码不是可用的取水设备码' })
    id = normalizeDeviceId(resolved.deviceId)
  } else {
    id = normalizeDeviceId(parsed.deviceId || body.raw)
  }
  const accountId = account.id, now = Date.now()
  const count = Number((db.prepare('SELECT COUNT(*) n FROM devices WHERE account_id=?').get(accountId) as any).n)
  const exists = db.prepare('SELECT 1 FROM devices WHERE account_id=? AND device_id=?').get(accountId, id)
  if (!exists && count >= 20) return res.status(409).json({ error: '每个账号最多保存 20 台设备，请先移除不再使用的设备' })
  db.prepare(`INSERT INTO devices(account_id,device_id,alias,is_default,created_at) VALUES(?,?,?,?,?) ON CONFLICT(account_id,device_id) DO UPDATE SET alias=excluded.alias`).run(accountId, id, body.alias || '', count ? 0 : 1, now)
  res.json({ ok: true, deviceId: id })
}))
app.post('/api/devices/sync', user, asyncRoute(async (req, res) => {
  const account = accountFor(req)
  if (!upstream.demo && !account.appToken) return res.status(409).json({ error: '用水登录未验证，无法同步设备' })
  const checkedAt = Date.now()
  const response = await upstream.master(account)
  if (response?.code === -99) {
    setLoginValidity(account.id, 'app', false, checkedAt, account.app_token)
    return res.status(409).json({ error: '用水登录已过期，请管理员重新验证' })
  }
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || '服务端设备同步失败' })
  setLoginValidity(account.id, 'app', true, checkedAt, account.app_token)
  const devices = collectDevices(response?.data)
  // The website's device list is explicitly owned by each account. Upstream
  // favourites may help name an already-added device, but must never populate a
  // new account implicitly.
  const local = new Set((db.prepare('SELECT device_id FROM devices WHERE account_id=?').all(account.id) as Array<{ device_id: string }>).map(row => row.device_id))
  const updateName = db.prepare('UPDATE devices SET official_name=? WHERE account_id=? AND device_id=?')
  let count = 0
  for (const [id, name] of devices) {
    if (!local.has(id) || !name) continue
    count += updateName.run(name, account.id, id).changes
  }
  res.json({ ok: true, count })
}))
app.patch('/api/devices/:id', user, asyncRoute((req, res) => {
  const body = z.object({ alias: z.string().max(40).optional(), isDefault: z.boolean().optional() }).parse(req.body), accountId = req.auth!.accountId!
  const exists = db.prepare('SELECT 1 FROM devices WHERE account_id=? AND device_id=?').get(accountId, req.params.id)
  if (!exists) return res.status(404).json({ error: '设备不存在' })
  if (body.isDefault) db.transaction(() => { db.prepare('UPDATE devices SET is_default=0 WHERE account_id=?').run(accountId); db.prepare('UPDATE devices SET is_default=1 WHERE account_id=? AND device_id=?').run(accountId, req.params.id) })()
  if (body.alias !== undefined) db.prepare('UPDATE devices SET alias=? WHERE account_id=? AND device_id=?').run(body.alias, accountId, req.params.id)
  res.json({ ok: true })
}))
app.delete('/api/devices/:id', user, asyncRoute((req, res) => {
  const active = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND device_id=? AND status IN ('starting','running','stopping','reconciling','settlement_pending')`).get(req.auth!.accountId, req.params.id)
  if (active) return res.status(409).json({ error: '设备正在取水或结算中，不能移除' })
  const result = db.prepare('DELETE FROM devices WHERE account_id=? AND device_id=?').run(req.auth!.accountId, req.params.id)
  if (!result.changes) return res.status(404).json({ error: '设备不存在' })
  res.json({ ok: true })
}))

type WaterSessionRow = { id: number; account_id: number; device_id: string; status: string; started_at: number; finished_at: number | null; result: string }
const waterSessionLocks = new Set<number>()
const waterReconciliations = new Map<number, Promise<Awaited<ReturnType<typeof findSettlementForSession>>>>()

function readWaterResult(row: Pick<WaterSessionRow, 'result'>) {
  try { return JSON.parse(row.result || '{}') as Record<string, unknown> } catch { return {} }
}

function mergeWaterResult(row: Pick<WaterSessionRow, 'result'>, value: Record<string, unknown>) {
  return JSON.stringify({ ...readWaterResult(row), ...value })
}

function canRestartWater(row: WaterSessionRow, result = readWaterResult(row)) {
  return row.status === 'reconciling' && !!result.stopAcceptedAt && !result.uncertainStart
}

function releaseStoppedOutlet(row: WaterSessionRow) {
  const now = Date.now()
  db.prepare(`UPDATE water_sessions SET status='settlement_pending',result=? WHERE id=? AND status='reconciling' AND result=?`)
    .run(mergeWaterResult(row, { pendingSettlement: true, deviceReleasedAt: now, stoppedDetectedAt: now }), row.id, row.result)
}

export function reconcileWaterSession(sessionId: number) {
  const existing = waterReconciliations.get(sessionId)
  if (existing) return existing
  const pending = reconcileWaterSessionOnce(sessionId).finally(() => waterReconciliations.delete(sessionId))
  waterReconciliations.set(sessionId, pending)
  return pending
}

async function reconcileWaterSessionOnce(sessionId: number) {
  if (waterSessionLocks.has(sessionId)) return null
  waterSessionLocks.add(sessionId)
  try {
    let row = db.prepare('SELECT * FROM water_sessions WHERE id=?').get(sessionId) as WaterSessionRow | undefined
    if (!row || !['starting', 'running', 'stopping', 'reconciling', 'settlement_pending'].includes(row.status)) return null
    const accountRow = getAccountById(row.account_id)
    if (!accountRow) return null
    const account = accountSecret(accountRow)

    let response: any
    let status: ReturnType<typeof parseDeviceStatus> = null
    if (row.status !== 'settlement_pending') {
      const checkedAt = Date.now()
      try { response = await upstream.deviceStatus(account, row.device_id) } catch { response = null }
      // A stop or fast restart may have superseded this device snapshot.
      if (!db.prepare('SELECT 1 FROM water_sessions WHERE id=? AND status=? AND result=?').get(row.id, row.status, row.result)) return null
      if (response?.code === -99) setLoginValidity(row.account_id, 'app', false, checkedAt, account.app_token)
      status = parseDeviceStatus(response)
      const age = Date.now() - row.started_at
      const state = readWaterResult(row)
      const stopAttemptAt = Math.max(Number(state.stopAcceptedAt || 0), Number(state.stopRequestedAt || 0))
      const stopStillBusy = status && !status.available && stopAttemptAt > 0 && Date.now() - stopAttemptAt > 8_000
      if (row.status === 'starting' && !state.startAttemptedAt) {
        // `starting` is inserted before preflight so SQLite can serialize the
        // device. Until a durable marker is written immediately before
        // /dev/start, a busy device belongs to somebody else and must never be
        // adopted. A crashed preflight is safe to retire after its timeout.
        if (age > 120_000) db.prepare(`UPDATE water_sessions SET status='failed',finished_at=?,result=? WHERE id=? AND status='starting'`).run(Date.now(), mergeWaterResult(row, { message: '启动前检查已中断，未向设备发送启动请求' }), row.id)
      } else if (status && !status.available && row.status === 'stopping' && (!stopAttemptAt || stopStillBusy)) {
        // A restart can happen after claiming `stopping` but before the stop
        // request reaches upstream. If the device is still busy, make the
        // operation stoppable again instead of leaving it permanently locked.
        db.prepare(`UPDATE water_sessions SET status='running',result=? WHERE id=? AND status='stopping'`).run(mergeWaterResult(row, { stopRecoveryAt: Date.now(), stopError: '服务重启后检测到设备仍在运行，请再次停止' }), row.id)
      } else if (stopStillBusy && row.status === 'reconciling' && !state.uncertainStart) {
        // A successful API response only means the stop command was accepted.
        // If the physical device remains busy after propagation time, expose a
        // retry instead of waiting forever while water may still be flowing.
        db.prepare(`UPDATE water_sessions SET status='running',result=? WHERE id=? AND status='reconciling'`).run(mergeWaterResult(row, { stopRecoveryAt: Date.now(), stopError: '停止指令已接受，但设备仍在运行，请再次停止' }), row.id)
      } else if (status?.online && !status.disabled && !status.available && ((row.status === 'starting' && !!state.startAttemptedAt) || (row.status === 'reconciling' && state.uncertainStart))) {
        db.prepare(`UPDATE water_sessions SET status='running',result=? WHERE id=? AND status=?`).run(mergeWaterResult(row, { recoveredAt: Date.now(), uncertainStart: false, uncertainAvailableSince: null }), row.id, row.status)
      } else if (status?.available && age > 8_000 && ['running', 'stopping'].includes(row.status)) {
        db.prepare(`UPDATE water_sessions SET status='reconciling',result=? WHERE id=? AND status=?`).run(mergeWaterResult(row, { stoppedDetectedAt: Date.now() }), row.id, row.status)
      } else if (status?.available && row.status === 'starting' && !!state.startAttemptedAt && Date.now() - Number(state.startAttemptedAt) > 60_000) {
        db.prepare(`UPDATE water_sessions SET status='failed',finished_at=?,result=? WHERE id=? AND status='starting'`).run(Date.now(), mergeWaterResult(row, { message: '启动结果未确认，设备当前空闲' }), row.id)
      }
      row = db.prepare('SELECT * FROM water_sessions WHERE id=?').get(sessionId) as WaterSessionRow | undefined
      if (row?.status === 'reconciling' && status?.available && readWaterResult(row).uncertainStart) {
        const availableSince = Number(readWaterResult(row).uncertainAvailableSince || 0)
        if (!availableSince) db.prepare("UPDATE water_sessions SET result=? WHERE id=? AND status='reconciling'").run(mergeWaterResult(row, { uncertainAvailableSince: Date.now() }), row.id)
        else if (Date.now() - availableSince > 60_000) db.prepare("UPDATE water_sessions SET status='failed',finished_at=?,result=? WHERE id=? AND status='reconciling'").run(Date.now(), mergeWaterResult(row, { message: '启动未确认，设备持续空闲，已释放接水口' }), row.id)
        return null
      }
      if (!row || !['reconciling', 'settlement_pending'].includes(row.status)) return null
    }

    if (row.status === 'reconciling' && status?.available && !readWaterResult(row).uncertainStart) {
      releaseStoppedOutlet(row)
      return null
    }
    // Bill polling must never delay confirmation of another outlet's stop.
    if (row.status !== 'settlement_pending') return null
    let settlement: Awaited<ReturnType<typeof findSettlementForSession>> = null
    try {
      settlement = await findSettlementForSession(row.account_id, row.id)
    } catch (error) {
      if (row.status !== 'settlement_pending') throw error
      console.error('water settlement lookup failed', error)
    }
    if (settlement) {
      const now = Date.now()
      const changed = db.prepare(`UPDATE water_sessions SET status='finished',finished_at=?,result=? WHERE id=? AND status IN ('reconciling','settlement_pending')`).run(now, mergeWaterResult(row, { ...settlement, pendingSettlement: false }), row.id)
      if (changed.changes) {
        void syncAccountSnapshot(row.account_id).catch(() => {})
        return settlement
      }
      return null
    }

    const result = readWaterResult(row)
    const settlementSince = Number(result.stopRequestedAt || result.stopAcceptedAt || result.stoppedDetectedAt || 0)
    if (row.status === 'settlement_pending') {
      const releasedAt = Number(result.deviceReleasedAt || settlementSince || row.started_at)
      if (Date.now() - releasedAt >= settlementTimeoutMs) {
        db.prepare(`UPDATE water_sessions SET status='finished',finished_at=?,result=? WHERE id=? AND status='settlement_pending'`).run(Date.now(), mergeWaterResult(row, {
          pendingSettlement: false,
          settlementTimedOut: true,
          message: '官方账单暂未返回，本次取水已在本地结束；账单到达后会自动计入消费统计'
        }), row.id)
      }
    }
    return null
  } finally {
    waterSessionLocks.delete(sessionId)
  }
}

async function captureBillBaseline(account: ReturnType<typeof accountFor>) {
  const checkedAt = Date.now()
  const load = (async () => {
    try {
      const response = await upstream.bills(account, 0, 50, 3)
      if (response?.code === -99) setLoginValidity(account.id, 'app', false, checkedAt, account.app_token)
      return response?.code === 0
        ? { ids: parseBillList(response).records.map(record => record.id).filter(Boolean), captured: true }
        : { ids: [] as string[], captured: false }
    } catch { return { ids: [] as string[], captured: false } }
  })()
  const timeout = new Promise<{ ids: string[]; captured: boolean }>(resolveTimeout => {
    // A delayed bill endpoint must not hold the next water start. Missing
    // baselines are handled conservatively by device/time ownership matching.
    const timer = setTimeout(() => resolveTimeout({ ids: [], captured: false }), 250)
    timer.unref()
  })
  return Promise.race([load, timeout])
}

let pendingSettlementScanAt = 0
let pendingSettlementCursor = 0
let waterScanRunning = false
let settlementScanRunning = false
async function scanWaterSessions() {
  if (waterScanRunning) return
  waterScanRunning = true
  try {
  const now = Date.now()
  // Active sessions must keep polling even when a user takes water for longer than
  // ten minutes. Delayed settlements end after settlementTimeoutMs, so a 10 s
  // recheck stays cheap while letting the timeout fire close to its deadline.
  const rows = db.prepare(`SELECT id FROM water_sessions WHERE status IN (${activeWaterStatuses})`).all() as Array<{ id: number }>
  if (!settlementScanRunning && now - pendingSettlementScanAt >= 10_000) {
    pendingSettlementScanAt = now
    settlementScanRunning = true
    void (async () => {
      try {
        const count = Number((db.prepare("SELECT COUNT(*) n FROM water_sessions WHERE status='settlement_pending'").get() as { n: number }).n)
        if (!count) return
        if (pendingSettlementCursor >= count) pendingSettlementCursor = 0
        const pending = db.prepare("SELECT id FROM water_sessions WHERE status='settlement_pending' ORDER BY id LIMIT 20 OFFSET ?").all(pendingSettlementCursor) as Array<{ id: number }>
        pendingSettlementCursor = (pendingSettlementCursor + pending.length) % count
        for (const item of pending) {
          try { await reconcileWaterSession(item.id) } catch (error) { console.error('water settlement failed', error) }
        }
      } finally { settlementScanRunning = false }
    })()
  }
  let cursor = 0
  const worker = async () => {
    while (cursor < rows.length) {
      const row = rows[cursor++]
      try { await reconcileWaterSession(row.id) } catch (error) { console.error('water reconciliation failed', error) }
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, rows.length) }, () => worker()))
  } finally { waterScanRunning = false }
}

async function checkWaterOutlet(account: ReturnType<typeof accountFor>, deviceId: string, restarting = false) {
  const checkedAt = Date.now()
  const response = await upstream.deviceStatus(account, deviceId).catch(() => null)
  if (response?.code === -99) {
    setLoginValidity(account.id, 'app', false, checkedAt, account.app_token)
    return { status: 409, message: '用水登录已过期，请联系管理员重新验证' }
  }
  if (response?.code !== 0) return { status: 502, message: response?.msg || '无法确认设备状态，请稍后重试' }
  const status = parseDeviceStatus(response)
  if (!status) return { status: 502, message: '设备状态响应不完整，已阻止本次启动' }
  setLoginValidity(account.id, 'app', true, checkedAt, account.app_token)
  if (!status.online) return { status: 409, message: '设备当前离线，请稍后重试' }
  if (status.disabled) return { status: 409, message: '设备已被禁用，请联系设备管理方' }
  if (!status.available) return { status: 409, message: restarting ? '接水口还没有停止，请等设备空闲后再接水' : '设备当前正在使用，不能接管或停止他人的取水作业' }
  return null
}

function waterTaskBlocker(accountId: number) {
  const task = db.prepare("SELECT id,pause_requested FROM task_runs WHERE account_id=? AND status='running'").get(accountId) as { id: number; pause_requested: number } | undefined
  if (!task) return null
  return task.pause_requested
    ? { error: '积分任务正在安全暂停，请稍后再次点击开始取水' }
    : { code: 'SCORE_TASK_ACTIVE', runId: task.id, error: '该账号的积分任务正在运行，本次未启动取水。' }
}

// The user explicitly opts in. Never replay a start or force-stop a write, and
// do not let a stale prompt pause another account or a later task.
app.post('/api/water/pause-tasks', user, asyncRoute((req, res) => {
  const { runId, deviceId } = z.object({ runId: z.number().int().positive(), deviceId: z.string() }).parse(req.body)
  const accountId = req.auth!.accountId!
  if (!req.get('X-Account-Id') || !db.prepare('SELECT 1 FROM devices WHERE account_id=? AND device_id=?').get(accountId, normalizeDeviceId(deviceId))) {
    return res.status(403).json({ error: '请确认当前账号和取水设备' })
  }
  if (waterTaskBlocker(accountId)?.runId !== runId) return res.status(409).json({ error: '积分任务状态已变化，未启动设备，请再次点击开始取水' })
  requestTaskPause(runId)
  return res.status(202).json({ message: '已申请暂停，已发请求处理后请再次点击开始取水。设备不会自动启动。' })
}))

app.post('/api/water/start', user, asyncRoute(async (req, res) => {
  const body = z.object({ deviceId: z.string(), allowAlipayFallback: z.boolean().default(false) }).parse(req.body)
  const deviceId = normalizeDeviceId(body.deviceId), account = accountFor(req)
  if (body.allowAlipayFallback && !req.get('X-Account-Id')) return res.status(400).json({ error: '使用免密备选支付需明确当前账号' })
  if (!upstream.demo && !account.appToken) return res.status(409).json({ error: '用水登录未验证，请联系管理员重新验证' })
  if (tokenRefreshActive(account.id)) return res.status(409).json({ error: '账号正在更新登录状态，请稍后再启动取水' })
  if (db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(account.id)) return res.status(409).json({ error: '积分兑换正在处理或等待核验，请完成后再启动取水' })
  const owned = db.prepare('SELECT 1 FROM devices WHERE account_id=? AND device_id=?').get(account.id, deviceId)
  if (!owned) return res.status(404).json({ error: '设备不属于当前账号' })
  const dailyLimit = Math.min(500, Math.max(1, Number.parseInt(process.env.WATER_DAILY_START_LIMIT || '50', 10) || 50))
  const actualStarts = Number((db.prepare(`SELECT COUNT(*) n FROM water_sessions WHERE account_id=? AND started_at>=? AND status IN ('running','stopping','reconciling','settlement_pending','finished')`).get(account.id, shanghaiStartOfDay()) as { n: number }).n)
  if (actualStarts >= dailyLimit) return res.status(429).json({ error: `今日取水次数已达到安全上限（${dailyLimit} 次），请联系管理员核查` })
  const blocked = waterTaskBlocker(account.id)
  if (blocked) return res.status(409).json(blocked)
  const previousStop = db.prepare(`SELECT * FROM water_sessions WHERE account_id=? AND device_id=? AND status='reconciling'`).get(account.id, deviceId) as WaterSessionRow | undefined
  if (previousStop) {
    if (!canRestartWater(previousStop)) return res.status(409).json({ error: '上一次取水状态尚未确认，请勿重复启动' })
    // This click needs a fresh preflight, not an in-flight poll that may have
    // sampled the outlet before it stopped. Never wait for the previous bill.
    const unavailable = await checkWaterOutlet(account, deviceId, true)
    if (unavailable) return res.status(unavailable.status).json({ error: unavailable.message })
    releaseStoppedOutlet(previousStop)
    if (db.prepare('SELECT 1 FROM water_sessions WHERE device_id=? AND id>?').get(deviceId, previousStop.id)) {
      return res.status(409).json({ error: '这个接水口已有新一轮取水，请刷新设备状态' })
    }
  }
  // Status confirmation awaited above; recheck account-wide exclusions before reserving.
  const recheck = waterTaskBlocker(account.id)
  if (recheck) return res.status(409).json(recheck)
  let sessionId: number
  let startAttempted = false
  try {
    const result = db.transaction(() => {
      if (tokenRefreshActive(account.id)) throw new Error('token refresh active')
      if (db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(account.id)) throw new Error('score exchange active')
      return db.prepare(`INSERT INTO water_sessions(account_id,device_id,status,started_at) VALUES(?,?,'starting',?)`).run(account.id, deviceId, Date.now())
    })()
    sessionId = Number(result.lastInsertRowid)
  } catch {
    const tokenRefresh = tokenRefreshActive(account.id)
    const exchange = db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(account.id)
    const own = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND device_id=? AND status IN (${activeWaterStatuses})`).get(account.id, deviceId)
    const device = db.prepare(`SELECT 1 FROM water_sessions WHERE device_id=? AND status IN (${activeWaterStatuses})`).get(deviceId)
    return res.status(409).json({ error: tokenRefresh ? '账号正在更新登录状态，请稍后再启动取水' : exchange ? '积分兑换正在处理或等待核验，请完成后再启动取水' : own ? '这个接水口正在启动或运行，请勿重复启动' : device ? '该设备正由其他账号控制，请稍后重试' : '暂时无法登记取水作业，请稍后重试' })
  }
  let paymentType: WaterPayment = 91
  let walletRejectionCode: number | undefined
  const fail = (status: number, message: string, details: Record<string, unknown> = {}) => {
    db.prepare(`UPDATE water_sessions SET status='failed',finished_at=?,result=? WHERE id=? AND status='starting'`).run(Date.now(), JSON.stringify({ message, walletRejectionCode, ...details }), sessionId)
    return res.status(status).json({ error: message, walletRejectionCode, ...(typeof details.code === 'number' ? { upstreamCode: details.code } : {}) })
  }
  // Do not let the background scanner adopt a busy outlet between channels.
  waterSessionLocks.add(sessionId)
  try {
    if (!previousStop) {
      const unavailable = await checkWaterOutlet(account, deviceId)
      if (unavailable) return fail(unavailable.status, unavailable.message)
    }
    const baseline = await captureBillBaseline(account)
    const baselineBillIds = baseline.ids, baselineCaptured = baseline.captured

    // Points deduction is a product invariant. Re-assert it immediately before
    // every start so a stale upstream preference cannot silently charge cash.
    const deductionAt = Date.now()
    const deduction = await upstream.setUseScore(account, true)
    if (deduction?.code === -99) {
      setLoginValidity(account.id, 'app', false, deductionAt, account.app_token)
      return fail(409, '用水登录已过期，请联系管理员重新验证')
    }
    // The upstream preference is the mechanism used by the current client to
    // apply points to a device bill. Fail closed here: continuing after an
    // unconfirmed preference update could charge the wallet/cash unexpectedly.
    if (deduction?.code !== 0) return fail(502, deduction?.msg || '无法确认积分自动抵扣，已取消本次取水')
    const preflight = { baselineBillIds, baselineCaptured, scoreDeductionConfirmed: true }
    const mark = db.prepare("UPDATE water_sessions SET result=? WHERE id=? AND status='starting'")
    let attemptedAt = 0
    const attempt = async () => {
      attemptedAt = Date.now()
      // Persist the actual channel before dispatch, including for crash recovery.
      const marker = { ...preflight, walletRejectionCode, paymentType, startAttemptedAt: attemptedAt }
      if (!mark.run(JSON.stringify(marker), sessionId).changes) throw new Error('启动前检查状态已变化，请刷新后重试')
      startAttempted = true
      const response = await upstream.startWater(account, deviceId, paymentType)
      if (!Number.isSafeInteger(response?.code)) throw new Error('启动响应不完整，正在核验设备状态')
      return response
    }
    let response = await attempt()
    if (body.allowAlipayFallback && walletAllowsAlipay(response.code, response.msg)) {
      // A definite refusal invalidates the first marker. No in-flight start
      // exists until we check the outlet again and record the second attempt.
      startAttempted = false
      walletRejectionCode = response.code
      mark.run(JSON.stringify({ ...preflight, walletRejectionCode }), sessionId)
      const nowUnavailable = await checkWaterOutlet(account, deviceId)
      if (nowUnavailable) return fail(nowUnavailable.status, nowUnavailable.message)
      if (account.auth_until <= Date.now()) return fail(403, '授权已到期，未尝试支付宝免密')
      paymentType = 21
      response = await attempt()
    }
    if (response?.code === -99) {
      setLoginValidity(account.id, 'app', false, attemptedAt, account.app_token)
      return fail(409, '用水登录已过期，请联系管理员重新验证', { code: response.code, paymentType })
    }
    if (response.code !== 0) {
      const reason = paymentType === 21 ? `钱包未通过，支付宝免密启动失败：${response.msg || '请确认免密签约状态'}` : response.msg || '钱包取水未获上游接受，请确认可用积分、钱包余额或账号状态'
      return fail(502, reason, { code: response.code, paymentType })
    }
    const result = { ...preflight, paymentType, walletRejectionCode, startAttemptedAt: attemptedAt, startAcceptedAt: Date.now() }
    const accepted = db.prepare(`UPDATE water_sessions SET status='running',result=? WHERE id=? AND status='starting'`).run(JSON.stringify(result), sessionId)
    if (!accepted.changes) return res.status(409).json({ error: '取水作业状态已经变化，请检查设备状态' })
    return res.json({ ok: true, sessionId, paymentType, message: paymentType === 21 ? '钱包未通过，已使用支付宝免密启动，实际抵扣以账单为准' : '设备已启动，积分优先，使用钱包结算' })
  } catch (error) {
    // Before dispatch, or after a definite wallet refusal, there is no
    // outstanding start. Only uncertain device commands need reconciliation.
    if (!startAttempted) return fail(502, (error as Error).message || '启动前检查失败，请稍后重试')
    // 网络超时不等价于启动失败：若状态显示设备已运行则恢复会话；无法确认时
    // 保持 reconciling 锁，交给后台状态/账单轮询处理，避免重复启动盗刷。
    try {
      const status = parseDeviceStatus(await upstream.deviceStatus(account, deviceId))
      if (status?.online && !status.disabled && !status.available) {
        const current = db.prepare('SELECT result FROM water_sessions WHERE id=?').get(sessionId) as WaterSessionRow
        const recovered = db.prepare(`UPDATE water_sessions SET status='running',result=? WHERE id=? AND status='starting'`).run(mergeWaterResult(current, { message: (error as Error).message, recoveredAfterTimeout: true }), sessionId)
        if (recovered.changes) return res.status(202).json({ ok: true, sessionId, paymentType, message: '启动响应超时，但设备已进入运行状态' })
      }
    } catch { /* 后台继续核验。 */ }
    const current = db.prepare('SELECT result FROM water_sessions WHERE id=?').get(sessionId) as WaterSessionRow
    db.prepare(`UPDATE water_sessions SET status='reconciling',result=? WHERE id=? AND status='starting'`).run(mergeWaterResult(current, { message: (error as Error).message, uncertainStart: true }), sessionId)
    return res.status(202).json({ ok: true, sessionId, paymentType, pending: true, message: '启动结果暂未确认，后台正在核验，请勿重复操作' })
  } finally {
    waterSessionLocks.delete(sessionId)
  }
}))
app.patch('/api/account/preferences', user, asyncRoute(async (req, res) => {
  const body = z.object({ autoDeduct: z.boolean() }).parse(req.body), account = accountFor(req)
  if (!body.autoDeduct) return res.status(400).json({ error: '积分自动抵扣为固定开启状态，不能关闭' })
  if (!upstream.demo && !account.appToken) return res.status(409).json({ error: '用水登录未验证，无法同步自动抵扣' })
  const checkedAt = Date.now()
  const response = await upstream.setUseScore(account, true)
  if (response?.code === -99) setLoginValidity(account.id, 'app', false, checkedAt, account.app_token)
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || '自动抵扣设置失败' })
  setLoginValidity(account.id, 'app', true, checkedAt, account.app_token)
  db.prepare('UPDATE accounts SET auto_deduct=1,updated_at=? WHERE id=?').run(Date.now(), account.id)
  return res.json({ ok: true, autoDeduct: true })
}))
app.post('/api/water/stop', userAllowExpired, asyncRoute(async (req, res) => {
  const body = z.object({ deviceId: z.string().min(1), sessionId: z.number().int().positive().optional() }).parse(req.body)
  const account = accountFor(req), deviceId = normalizeDeviceId(body.deviceId)
  const running = (body.sessionId
    ? db.prepare('SELECT * FROM water_sessions WHERE id=? AND account_id=? AND device_id=?').get(body.sessionId, account.id, deviceId)
    : db.prepare(`SELECT * FROM water_sessions WHERE account_id=? AND device_id=? AND status IN (${activeWaterStatuses}) ORDER BY id DESC LIMIT 1`).get(account.id, deviceId)) as WaterSessionRow | undefined
  if (!running) return res.status(404).json({ error: '这个接水口没有正在进行的取水作业' })
  if (['settlement_pending', 'finished', 'manual_review'].includes(running.status)) return res.json({ ok: true, sessionId: running.id, message: '本次取水已停止' })
  if (running.status === 'starting') return res.status(409).json({ error: '设备正在启动，请稍候再停止' })
  if (running.status === 'stopping' || (running.status === 'reconciling' && !readWaterResult(running).uncertainStart)) return res.status(202).json({ ok: true, sessionId: running.id, message: '正在确认设备停止状态' })
  if (running.status !== 'running' && running.status !== 'reconciling') return res.status(409).json({ error: '取水作业已结束，请刷新设备状态' })
  const claimed = db.prepare(`UPDATE water_sessions SET status='stopping',result=? WHERE id=? AND status=?`).run(mergeWaterResult(running, { stopRequestedAt: Date.now() }), running.id, running.status)
  if (!claimed.changes) return res.status(202).json({ ok: true, sessionId: running.id, pendingSettlement: true, message: '正在停止或核验账单' })
  let response: any
  const stopCheckedAt = Date.now()
  try {
    response = await upstream.stopWater(account, running.device_id)
  } catch (error) {
    let available = false
    try { available = !!parseDeviceStatus(await upstream.deviceStatus(account, running.device_id))?.available } catch { /* Allow a safe manual retry. */ }
    const current = db.prepare('SELECT result FROM water_sessions WHERE id=?').get(running.id) as WaterSessionRow
    db.prepare(`UPDATE water_sessions SET status=?,result=? WHERE id=? AND status='stopping'`).run(available ? 'settlement_pending' : 'running', mergeWaterResult(current || running, { stopError: (error as Error).message, ...(available ? { uncertainStart: false, stoppedDetectedAt: Date.now(), deviceReleasedAt: Date.now(), pendingSettlement: true } : {}) }), running.id)
    if (available) return res.status(202).json({ ok: true, sessionId: running.id, pendingSettlement: true, message: '设备已停止，可以再次接水' })
    return res.status(502).json({ error: '停止请求未确认，设备可能仍在运行，请再次点击停止' })
  }
  if (response?.code !== 0) {
    if (response?.code === -99) setLoginValidity(account.id, 'app', false, stopCheckedAt, account.app_token)
    db.prepare(`UPDATE water_sessions SET status='running',result=? WHERE id=? AND status='stopping'`).run(mergeWaterResult(running, { stopError: response?.msg || response?.code }), running.id)
    return res.status(502).json({ error: response?.msg || '停止设备失败' })
  }
  setLoginValidity(account.id, 'app', true, stopCheckedAt, account.app_token)
  if (upstream.demo) {
    const seconds = Math.max(1, Math.round((Date.now() - running.started_at) / 1000))
    const amount = Number(response?.data?.payment || .18), score = Number(response?.data?.score || 180), waterMl = Number(response?.data?.waterMl || 563)
    const result = { amount, score, waterMl, seconds, deviceId: running.device_id, billId: `demo-${running.id}`, paymentType: readWaterResult(running).paymentType, estimatedWater: true }
    const now = Date.now()
    db.transaction(() => {
      db.prepare(`UPDATE water_sessions SET status='finished',finished_at=?,result=? WHERE id=?`).run(now, JSON.stringify(result), running.id)
      db.prepare(`INSERT OR IGNORE INTO ledger(account_id,external_id,kind,title,amount_yuan,score_change,water_ml,occurred_at,details) VALUES(?,?,?,?,?,?,?,?,?)`).run(account.id, `demo-water-session:${running.id}`, 'water', '接水消费（演示）', amount, -score, waterMl, now, JSON.stringify(result))
    })()
    return res.json({ ok: true, sessionId: running.id, result })
  }
  db.prepare(`UPDATE water_sessions SET status='reconciling',result=? WHERE id=? AND status='stopping'`).run(mergeWaterResult(running, { uncertainStart: false, stopAcceptedAt: Date.now() }), running.id)
  // Device-state confirmation is independent of slow bill and wallet requests.
  void reconcileWaterSession(running.id).catch(error => console.error('water stop confirmation failed', error))
  return res.status(202).json({ ok: true, sessionId: running.id, message: '停止指令已发送，账单会自动更新' })
}))

app.post('/api/account/sync', user, asyncRoute(async (req, res) => {
  const accountId = req.auth!.accountId!, now = Date.now(), last = manualSyncAttemptAt.get(accountId) || 0
  if (now - last < 30_000) {
    const retryAfter = Math.ceil((30_000 - (now - last)) / 1000)
    res.setHeader('Retry-After', String(retryAfter))
    return res.status(429).json({ error: '同步过于频繁，请稍后重试', retryAfter })
  }
  manualSyncAttemptAt.set(accountId, now)
  const summary = await syncAccountSnapshot(accountId, { force: true })
  const account = getAccountById(accountId)
  return res.json({ ok: true, summary, account: account ? publicAccount(account) : null })
}))

app.get('/api/ledger', user, asyncRoute((req, res) => {
  const page = Math.max(0, Number(req.query.page || 0)), type = req.query.type === 'score' ? 'score' : req.query.type === 'water' ? 'water' : null, accountId = req.auth!.accountId!
  const where = type ? 'account_id=? AND kind=?' : 'account_id=?', args = type ? [accountId, type, 21, page * 20] : [accountId, 21, page * 20]
  const rows = db.prepare(`SELECT * FROM ledger WHERE ${where} ORDER BY occurred_at DESC LIMIT ? OFFSET ?`).all(...args) as any[]
  res.json({ items: rows.slice(0, 20).map(row => ({ ...row, details: JSON.parse(row.details || '{}') })), hasMore: rows.length > 20, page })
}))
app.get('/api/admin/accounts', admin, asyncRoute((_req, res) => res.json({
  items: allAccounts().map(row => ({
    ...publicAccount(row),
    pendingWater: !!db.prepare("SELECT 1 FROM water_sessions WHERE account_id=? AND status='settlement_pending'").get(row.id),
    pendingExchange: !!db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(row.id)
  })),
  demo: upstream.demo
})))
app.post('/api/admin/accounts', admin, asyncRoute((req, res) => {
  const body = z.object({ phone: phoneSchema, name: z.string().max(40).optional(), days: z.number().int().min(1).max(3650).default(30), enabled: z.boolean().default(true), userToken: z.string().optional(), appToken: z.string().optional() }).parse(req.body)
  const prior = getAccountByPhone(body.phone)
  if (prior) return res.status(409).json({ error: '该手机号账号已存在，请使用编辑或短信重新验证' })
  const row = upsertAccount({ ...body, accessCode: INITIAL_ACCESS_CODE, mustChangeAccessCode: false, autoTasks: true, authUntil: Date.now() + body.days * 86400000 })
  res.json({ account: publicAccount(row) })
}))
app.post('/api/admin/accounts/:id/login-check', admin, asyncRoute(async (req, res) => {
  const account = getAccountById(Number(req.params.id))
  if (!account) return res.status(404).json({ error: '账号不存在' })
  if (!account.enabled || account.auth_until <= Date.now()) return res.status(409).json({ error: '请先启用账号并确认授权有效' })
  if (!account.app_token && !account.user_token) return res.status(409).json({ error: '该账号尚未完成短信验证' })
  if (tokenRefreshActive(account.id)) return res.status(409).json({ error: '账号正在验证，请稍后再核验' })
  const now = Date.now()
  if (now - (loginCheckAttemptAt.get(account.id) ?? 0) < 15_000) return res.status(429).json({ error: '请间隔 15 秒再核验' })
  loginCheckAttemptAt.set(account.id, now)
  const complete = await checkLoginAccess(account)
  return res.json({ complete, message: complete ? '已核验现有登录，未发送短信' : '部分接口未确认，请稍后再核验，不必重复登录' })
}))
app.patch('/api/admin/accounts/:id', admin, asyncRoute((req, res) => {
  const body = z.object({ name: z.string().max(40).optional(), days: z.number().int().min(1).max(3650).optional(), enabled: z.boolean().optional(), autoTasks: z.boolean().optional() }).parse(req.body), row = getAccountById(Number(req.params.id))
  if (!row) return res.status(404).json({ error: '账号不存在' })
  if (body.autoTasks === false) return res.status(400).json({ error: '已加入后台的账号固定参加自动积分任务，不能关闭' })
  if (body.enabled === false) {
    if (activeTaskIds().has(row.id) || db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(row.id)) return res.status(409).json({ error: '该账号的积分任务正在运行，不能停用' })
    const active = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(row.id)
    if (active) return res.status(409).json({ error: '该账号仍有取水或结算作业，请先停止并完成核验' })
    if (db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(row.id)) return res.status(409).json({ error: '该账号仍有积分兑换正在处理或待核验，不能停用' })
  }
  const updated = upsertAccount({ phone: row.phone, name: body.name ?? row.name, authUntil: body.days ? Date.now() + body.days * 86400000 : row.auth_until, enabled: body.enabled ?? !!row.enabled, autoTasks: true })
  if (body.enabled === false) revokeAccountSessions(row.id)
  return res.json({ account: publicAccount(updated) })
}))
app.post('/api/admin/accounts/:id/reset-access-code', admin, asyncRoute((req, res) => {
  const accountId = Number(req.params.id), row = getAccountById(accountId)
  if (!Number.isInteger(accountId) || accountId <= 0 || !row) return res.status(404).json({ error: '账号不存在' })
  const active = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(accountId)
  if (active) return res.status(409).json({ error: '该账号仍有取水或结算作业，请先停止并完成核验后再重置口令' })
  db.transaction(() => {
    db.prepare('UPDATE accounts SET access_code_hash=?,must_change_access_code=0,auto_tasks=1,auto_deduct=1,updated_at=? WHERE id=?').run(hashAccessCode(INITIAL_ACCESS_CODE), Date.now(), accountId)
    revokeAccountSessions(accountId)
  })()
  return res.json({ ok: true, initialAccessCode: INITIAL_ACCESS_CODE, account: publicAccount(getAccountById(accountId)!), message: '访问口令已重置，用户可直接使用默认口令登录' })
}))
function finalizeScoreExchange(exchangeId: number, accountId: number, billId: string, score: number, completedAt = Date.now()) {
  return db.transaction(() => {
    const result = db.prepare("UPDATE score_exchanges SET status='completed',message='账单已核验',finished_at=? WHERE id=? AND status='pending'").run(completedAt, exchangeId)
    if (!result.changes) return 0
    const walletCredit = score / 1000
    // The official status=3 bill makes the conversion final. Update the local
    // first-screen snapshot immediately; the forced sync below replaces it with
    // the authoritative upstream balances when available.
    db.prepare('UPDATE accounts SET available_score=MAX(0,available_score-?),wallet_balance=wallet_balance+?,updated_at=? WHERE id=?').run(score, walletCredit, completedAt, accountId)
    const updated = getAccountById(accountId)
    if (updated) refreshScoreExchangeReminder(accountId, updated.available_score)
    // Real score history is imported immediately below using its official
    // upstream id. Creating a second synthetic id here would duplicate the
    // same type=105 debit in the user's ledger. Demo mode has no upstream
    // history, so it alone receives a local fixture row.
    if (upstream.demo) db.prepare(`INSERT OR IGNORE INTO ledger(account_id,external_id,kind,title,amount_yuan,score_change,water_ml,occurred_at,details) VALUES(?,?,?,?,?,?,?,?,?)`).run(accountId, `score-exchange:${billId}`, 'score', '积分兑换至钱包', 0, -score, null, completedAt, JSON.stringify({ exchangeScore: score, walletCredit, billId, verified: true }))
    return result.changes
  })()
}

function exchangeTarget(response: unknown) {
  return resolveScoreExchangeTarget(response, { id: process.env.SCORE_EXCHANGE_MERCHANT_ID, name: process.env.SCORE_EXCHANGE_MERCHANT_NAME })
}

async function previewScoreExchangeTarget(accountId: number, res: Response) {
  const row = getAccountById(accountId)
  if (!Number.isInteger(accountId) || accountId <= 0 || !row) return res.status(404).json({ error: '账号不存在' })
  if (!row.enabled || row.auth_until <= Date.now()) return res.status(409).json({ error: '账号已停用或授权已到期，不能兑换' })
  if (!upstream.demo && (!row.app_token || row.app_login_valid === 0)) return res.status(409).json({ error: '用水登录不可用，请先在后台核验登录状态' })
  if (tokenRefreshActive(accountId)) return res.status(409).json({ error: '账号正在更新登录状态，请稍后再兑换积分' })
  try {
    const checkedAt = Date.now()
    const response = await upstream.wallet(accountSecret(row))
    if (Number(response?.code) === -99) {
      setLoginValidity(accountId, 'app', false, checkedAt, row.app_token)
      return res.status(409).json({ error: '用水端登录已过期，请先重新验证' })
    }
    return res.json({ target: exchangeTarget(response) })
  } catch (error) {
    return res.status(error instanceof ScoreExchangeTargetError ? error.status : 502).json({ error: (error as Error).message || '兑换商家查询失败' })
  }
}

async function exchangeScoreForAccount(accountId: number, rawBody: unknown, res: Response) {
  const body = z.object({
    score: z.number().int().min(100).max(100_000).refine(value => value % 100 === 0, '兑换积分必须是 100 的正整数倍'),
    requestId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/).optional(),
    merchantId: z.string().trim().min(1).max(128).optional(),
    confirmNew: z.literal(true).optional(),
    reconcileOnly: z.literal(true).optional()
  }).refine(value => value.confirmNew === true !== (value.reconcileOnly === true), '必须明确选择新兑换或仅核验上一笔').parse(rawBody)
  const requestKey = body.requestId || `server-${randomBytes(16).toString('hex')}`
  let row = getAccountById(accountId)
  if (!Number.isInteger(accountId) || accountId <= 0 || !row) return res.status(404).json({ error: '账号不存在' })
  if (!row.enabled || row.auth_until <= Date.now()) return res.status(409).json({ error: '账号已停用或授权已到期，不能兑换' })
  if (!upstream.demo && (!row.app_token || row.app_login_valid === 0)) return res.status(409).json({ error: '用水登录不可用，请先在后台核验登录状态' })
  if (tokenRefreshActive(accountId)) return res.status(409).json({ error: '账号正在更新登录状态，请稍后再兑换积分' })
  const replay = db.prepare('SELECT * FROM score_exchanges WHERE account_id=? AND request_key=?').get(accountId, requestKey) as { id: number; bill_id: string; score: number; status: string; message: string; created_at: number } | undefined
  if (replay?.status === 'completed') return res.json({ ok: true, replayed: true, requestId: requestKey, score: replay.score, walletCredit: replay.score / 1000, billId: replay.bill_id, message: `已确认上一请求：${replay.score} 积分已兑换到钱包` })
  if (replay && !['preparing', 'pending'].includes(replay.status)) return res.status(409).json({ error: replay.message || '该兑换请求已结束，请重新选择档位发起', code: 'EXCHANGE_REJECTED' })
  const pending = db.prepare("SELECT * FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending') ORDER BY created_at DESC LIMIT 1").get(accountId) as { id: number; bill_id: string; score: number; status: string; created_at: number } | undefined
  if (pending) {
    if (pending.status === 'preparing') return res.status(409).json({ error: '积分兑换正在准备中，请稍后刷新', code: 'EXCHANGE_IN_PROGRESS' })
    if (pending.bill_id.startsWith('reservation-')) return res.status(409).json({ error: '上一笔兑换结果缺少可核验账单号，请先核对官方记录，勿重复兑换', code: 'EXCHANGE_REVIEW_REQUIRED', reviewAfter: pending.created_at + 10 * 60_000 })
    const detailAt = Date.now()
    const detailResponse = await upstream.billDetail(accountSecret(row), pending.bill_id)
    if (Number(detailResponse?.code) === -99) {
      setLoginValidity(accountId, 'app', false, detailAt, row.app_token)
      return res.status(409).json({ error: '用水端登录已过期，请先重新验证' })
    }
    const detail = parseBillDetail(detailResponse)
    if (!detail || detail.id !== pending.bill_id || detail.status !== 3) return res.status(409).json({ error: '上一笔兑换仍待官方账单确认，勿重复兑换', code: 'EXCHANGE_PENDING', reviewAfter: pending.created_at + 10 * 60_000 })
    const completedAt = Date.now()
    const changed = finalizeScoreExchange(pending.id, accountId, pending.bill_id, pending.score, completedAt)
    if (!changed) return res.status(409).json({ error: '兑换状态已变化，请刷新后重试' })
    if (!upstream.demo) await syncAccountSnapshot(accountId, { force: true, bills: false })
    return res.json({ ok: true, reconciled: true, requestId: requestKey, score: pending.score, walletCredit: pending.score / 1000, account: publicAccount(getAccountById(accountId)!), message: `上一笔 ${pending.score} 积分兑换已核验，余额已刷新；如需继续兑换请再次操作` })
  }
  // A stale browser may still render “核验上一笔” after another browser has
  // already completed it. Never reinterpret that click as a fresh irreversible
  // exchange; force the caller to refresh and explicitly confirm a new intent.
  if (body.reconcileOnly) return res.status(409).json({ error: '上一笔兑换状态已经变化，页面将刷新；如需继续兑换请重新选择档位并确认', code: 'EXCHANGE_STATE_CHANGED' })

  const reservation = `reservation-${randomBytes(16).toString('hex')}`
  let exchangeId: number
  try {
    exchangeId = Number(db.transaction(() => {
      const fresh = getAccountById(accountId)
       if (!fresh?.enabled || fresh.auth_until <= Date.now() || (!upstream.demo && (!fresh.app_token || fresh.app_login_valid === 0))) throw new Error('account unavailable')
       if (tokenRefreshActive(accountId)) throw new Error('token refresh active')
      if (db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(accountId)) throw new Error('water active')
      if (db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(accountId) || activeTaskIds().has(accountId)) throw new Error('task active')
      if (db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(accountId)) throw new Error('exchange active')
      return db.prepare("INSERT INTO score_exchanges(account_id,bill_id,request_key,score,status,message,created_at) VALUES(?,?,?,?,'preparing','正在核对积分与钱包',?)").run(accountId, reservation, requestKey, body.score, Date.now()).lastInsertRowid
    })())
  } catch {
    if (tokenRefreshActive(accountId)) return res.status(409).json({ error: '账号正在更新登录状态，请稍后再兑换积分' })
    if (db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(accountId)) return res.status(409).json({ error: '当前仍有取水或结算作业，不能兑换积分' })
    if (activeTaskIds().has(accountId) || db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(accountId)) return res.status(409).json({ error: '积分任务正在运行，请完成后再兑换' })
    if (db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(accountId)) return res.status(409).json({ error: '已有积分兑换正在处理或等待核验', code: 'EXCHANGE_IN_PROGRESS' })
    return res.status(409).json({ error: '账号状态已变化，请刷新后重试' })
  }

  let account: ReturnType<typeof accountSecret>
  let target: ScoreExchangeTarget
  try {
    const snapshot = await syncAccountSnapshot(accountId, { force: true, bills: false })
    row = getAccountById(accountId)!
    if (!row?.enabled || row.auth_until <= Date.now() || (!upstream.demo && (!row.app_token || row.app_login_valid === 0))) throw new Error('账号状态已变化，请刷新后重试')
    if (!upstream.demo && (row.app_score_valid === 0 || snapshot.availableScore === null)) throw new Error('尚未确认当前登录的可用积分，未提交兑换，请先核验登录状态')
    const availableScore = snapshot.availableScore ?? row.available_score
    if (availableScore < body.score) {
      db.prepare("UPDATE score_exchanges SET status='failed',message=?,finished_at=? WHERE id=? AND status='preparing'").run(`可用积分不足 ${body.score}`, Date.now(), exchangeId)
      return res.status(400).json({ error: `可用积分不足 ${body.score}`, code: 'EXCHANGE_REJECTED' })
    }
    account = accountSecret(row)
    const walletAt = Date.now()
    const walletResponse = await upstream.wallet(account)
    if (Number(walletResponse?.code) === -99) {
      db.prepare("UPDATE score_exchanges SET status='failed',message='登录已过期',finished_at=? WHERE id=? AND status='preparing'").run(Date.now(), exchangeId)
      setLoginValidity(accountId, 'app', false, walletAt, account.app_token)
      return res.status(409).json({ error: '用水端登录已过期，请先重新验证', code: 'EXCHANGE_REJECTED' })
    }
    target = exchangeTarget(walletResponse)
    confirmScoreExchangeTarget(target, body.merchantId)
  } catch (error) {
    db.prepare("UPDATE score_exchanges SET status='failed',message=?,finished_at=? WHERE id=? AND status='preparing'").run((error as Error).message || '兑换预检失败', Date.now(), exchangeId)
    return res.status(error instanceof ScoreExchangeTargetError ? error.status : 502).json({ error: (error as Error).message || '兑换预检失败', code: error instanceof ScoreExchangeTargetError ? error.code : 'EXCHANGE_REJECTED' })
  }

  const submittedAt = Date.now()
  const submitted = db.prepare("UPDATE score_exchanges SET status='pending',message='已提交上游，等待账单核验',created_at=? WHERE id=? AND status='preparing'").run(submittedAt, exchangeId)
  if (!submitted.changes) return res.status(409).json({ error: '兑换状态已变化，未提交上游，请刷新后重试' })
  let response: any
  try {
    response = await upstream.exchangeScore(account, target.merchantId, body.score)
    // Only a definite upstream rejection may unlock a second irreversible write.
    const code = response?.code
    if (!Number.isSafeInteger(code) && !(typeof code === 'string' && /^-?\d+$/.test(code) && Number.isSafeInteger(Number(code)))) {
      throw new Error('兑换响应缺少有效结果码')
    }
  } catch (error) {
    db.prepare("UPDATE score_exchanges SET message=? WHERE id=? AND status='pending'").run(`上游结果不确定：${(error as Error).message}`, exchangeId)
    return res.status(502).json({ error: '兑换请求结果不确定，请联系管理员核对官方记录，勿重复兑换', code: 'EXCHANGE_REVIEW_REQUIRED', reviewAfter: submittedAt + 10 * 60_000 })
  }
  if (Number(response?.code) === -99) {
    db.prepare("UPDATE score_exchanges SET status='failed',message=?,finished_at=? WHERE id=? AND status='pending'").run('登录已过期，上游明确拒绝', Date.now(), exchangeId)
    setScoreLoginValidity(account, true, false, submittedAt)
    return res.status(409).json({ error: '积分兑换登录已过期，请先核验登录状态', code: 'EXCHANGE_REJECTED' })
  }
  if (Number(response?.code) !== 0) {
    db.prepare("UPDATE score_exchanges SET status='failed',message=?,finished_at=? WHERE id=? AND status='pending'").run(response?.msg || '上游明确拒绝', Date.now(), exchangeId)
    return res.status(400).json({ error: response?.msg || `${body.score} 积分档位暂不受上游支持`, code: 'EXCHANGE_REJECTED' })
  }
  const billId = String(response?.data?.sn || '').trim()
  if (!billId) {
    db.prepare("UPDATE score_exchanges SET message='上游已受理但响应缺少账单号，请人工核对，勿重复兑换' WHERE id=? AND status='pending'").run(exchangeId)
    return res.status(202).json({ ok: false, pending: true, message: '上游已受理但缺少核验账单号，请核对官方记录，勿重复兑换' })
  }
  db.prepare("UPDATE score_exchanges SET bill_id=? WHERE id=? AND status='pending'").run(billId, exchangeId)
  const detailResponse = await upstream.billDetail(account, billId)
  const detail = parseBillDetail(detailResponse)
  if (!detail || detail.id !== billId || detail.status !== 3) return res.status(202).json({ ok: false, pending: true, billId, message: '兑换已受理，官方账单尚待核验，勿重复兑换' })
  const completedAt = Date.now()
  const changed = finalizeScoreExchange(exchangeId, accountId, billId, body.score, completedAt)
  if (!changed) return res.status(409).json({ error: '兑换状态已变化，请刷新后重试' })
  if (!upstream.demo) await syncAccountSnapshot(accountId, { force: true, bills: false })
  return res.json({ ok: true, requestId: requestKey, score: body.score, walletCredit: body.score / 1000, billId, account: publicAccount(getAccountById(accountId)!), message: `${body.score} 积分已兑换至「${target.name}」并完成账单核验` })
}
app.get('/api/account/score-exchange/target', user, asyncRoute((req, res) => previewScoreExchangeTarget(req.auth!.accountId!, res)))
app.get('/api/admin/accounts/:id/score-exchange/target', admin, asyncRoute((req, res) => previewScoreExchangeTarget(Number(req.params.id), res)))
app.post('/api/account/score-exchange', user, asyncRoute((req, res) => exchangeScoreForAccount(req.auth!.accountId!, req.body, res)))
app.post('/api/admin/accounts/:id/score-exchange', admin, asyncRoute((req, res) => exchangeScoreForAccount(Number(req.params.id), req.body, res)))
app.post('/api/admin/accounts/:id/score-exchange/release', admin, asyncRoute(async (req, res) => {
  const accountId = Number(req.params.id)
  z.object({ confirmNoOfficialRecord: z.literal(true) }).parse(req.body)
  const row = getAccountById(accountId)
  if (!Number.isInteger(accountId) || accountId <= 0 || !row) return res.status(404).json({ error: '账号不存在' })
  const pending = db.prepare("SELECT * FROM score_exchanges WHERE account_id=? AND status='pending' ORDER BY created_at DESC LIMIT 1").get(accountId) as { id: number; bill_id: string; created_at: number } | undefined
  if (!pending) return res.status(404).json({ error: '没有需要人工审核的兑换' })
  const reviewAfter = pending.created_at + 10 * 60_000
  if (Date.now() < reviewAfter) {
    const retryAfter = Math.ceil((reviewAfter - Date.now()) / 1000)
    res.setHeader('Retry-After', String(retryAfter))
    return res.status(409).json({ error: '兑换仍在官方账单生成窗口内，请稍后再核对', retryAfter })
  }
  if (!pending.bill_id.startsWith('reservation-') && row.app_token) {
    const detailResponse = await upstream.billDetail(accountSecret(row), pending.bill_id)
    const detail = parseBillDetail(detailResponse)
    if (detail?.id === pending.bill_id && detail.status === 3) return res.status(409).json({ error: '官方账单已完成，请关闭弹窗后再次点击兑换按钮完成上一笔核验', code: 'EXCHANGE_COMPLETED' })
  }
  const changed = db.prepare("UPDATE score_exchanges SET status='manual_review',message='管理员确认官方无成功记录后解除兑换锁',finished_at=? WHERE id=? AND status='pending'").run(Date.now(), pending.id)
  if (!changed.changes) return res.status(409).json({ error: '兑换状态已变化，请刷新后重试' })
  return res.json({ ok: true, message: '已解除兑换锁；原记录保留为人工审核，重新兑换前请再次确认官方确实未扣分' })
}))
app.delete('/api/admin/accounts/:id', admin, asyncRoute((req, res) => {
  const accountId = Number(req.params.id)
  if (activeTaskIds().has(accountId) || db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(accountId)) return res.status(409).json({ error: '该账号的积分任务正在运行，不能删除' })
  const active = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(accountId)
  if (active) return res.status(409).json({ error: '该账号仍有取水或结算作业，不能删除' })
  if (db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(accountId)) return res.status(409).json({ error: '该账号仍有积分兑换正在处理或待核验，不能删除' })
  const result = db.prepare('DELETE FROM accounts WHERE id=?').run(accountId)
  if (!result.changes) return res.status(404).json({ error: '账号不存在' })
  res.json({ ok: true })
}))
app.post('/api/admin/accounts/:id/water/release', admin, asyncRoute((req, res) => {
  const accountId = Number(req.params.id)
  const pending = db.prepare("SELECT * FROM water_sessions WHERE account_id=? AND status='settlement_pending' ORDER BY started_at DESC LIMIT 1").get(accountId) as WaterSessionRow | undefined
  if (!pending) return res.status(404).json({ error: '该账号没有可人工释放的待核验作业' })
  const changed = db.prepare("UPDATE water_sessions SET status='manual_review',finished_at=?,result=? WHERE id=? AND status='settlement_pending'").run(
    Date.now(),
    mergeWaterResult(pending, { pendingSettlement: false, releasedByAdminAt: Date.now(), message: '管理员确认设备已停止；账单未匹配，转人工核对' }),
    pending.id
  )
  if (!changed.changes) return res.status(409).json({ error: '作业状态已经变化，请刷新后重试' })
  return res.json({ ok: true, message: '待核验作业已释放，原记录保留为人工核对' })
}))
app.get('/api/admin/captcha', admin, asyncRoute(async (_req, res) => res.json(await loginCaptcha())))
const adminPlatform = z.enum(['unified', 'main', 'app'])
const staleLoginPage = { code: 'LOGIN_FLOW_UPDATED', error: '用水和积分已改为一次验证，请刷新后台页面，不要分别发送短信' }
app.post('/api/admin/sms', admin, asyncRoute(async (req, res) => {
  const body = z.object({ phone: phoneSchema, graphCode: z.string().min(1).max(16), key: z.string().min(8).max(128), platform: adminPlatform }).parse(req.body)
  if (body.platform !== 'unified') return res.status(409).json(staleLoginPage)
  const prior = getAccountByPhone(body.phone)
  const blocker = prior && accountOperationBlocker(prior.id)
  if (blocker) return res.status(409).json({ error: `该账号正在执行${blocker}，请完成后再发短信` })
  const hourlyCount = Number((db.prepare('SELECT COUNT(*) n FROM sms_challenges WHERE admin_session=? AND created_at>?').get(req.auth!.token, Date.now() - 60 * 60_000) as { n: number }).n)
  if (hourlyCount >= 20) return res.status(429).json({ error: '当前管理员会话短信发送过多，请一小时后重试' })
  const recent = db.prepare('SELECT created_at FROM sms_challenges WHERE phone=? ORDER BY created_at DESC LIMIT 1').get(body.phone) as { created_at: number } | undefined
  if (recent && Date.now() - recent.created_at < 60_000) {
    const retryAfter = Math.ceil((60_000 - (Date.now() - recent.created_at)) / 1000)
    res.setHeader('Retry-After', String(retryAfter))
    return res.status(429).json({ error: '短信发送过于频繁，请稍后重试', retryAfter })
  }
  const challengeId = randomBytes(16).toString('hex'), now = Date.now()
  db.transaction(() => {
    // Keep recent consumed/expired rows long enough for the per-admin hourly
    // quota. Removing them immediately would let a verified challenge erase
    // its own contribution to the limit.
    db.prepare('DELETE FROM sms_challenges WHERE created_at<?').run(now - 2 * 60 * 60_000)
    db.prepare("UPDATE sms_challenges SET consumed_at=? WHERE phone=? AND platform='unified' AND consumed_at IS NULL").run(now, body.phone)
    db.prepare('INSERT INTO sms_challenges(id,admin_session,phone,platform,key_value,expires_at,created_at) VALUES(?,?,?,?,?,?,?)').run(challengeId, req.auth!.token, body.phone, body.platform, body.key, now + 10 * 60_000, now)
  })()
  // Reserve the per-session/per-phone slot before awaiting upstream so two
  // concurrent requests cannot both pass the cooldown check and send SMS.
  const response = await sendChallenge(challengeId, body.phone, body.graphCode, body.key)
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || '短信发送失败' })
  return res.json({ ok: true, platform: body.platform, challengeId, message: response?.msg || '短信已发送' })
}))
app.post('/api/admin/verify', admin, asyncRoute(async (req, res) => {
  const body = z.object({ phone: phoneSchema, smsCode: z.string().min(4).max(16), challengeId: z.string().regex(/^[a-f0-9]{32}$/), name: z.string().max(40).optional(), days: z.number().int().min(1).max(3650).optional(), platform: adminPlatform }).parse(req.body)
  if (body.platform !== 'unified') return res.status(409).json(staleLoginPage)
  const prior = getAccountByPhone(body.phone)
  if (prior) {
    const blocker = accountOperationBlocker(prior.id)
    if (blocker) return res.status(409).json({ error: `该账号正在执行${blocker}作业，暂不能轮换上游登录令牌` })
  }
  const claimed = db.prepare('UPDATE sms_challenges SET attempts=attempts+1,consumed_at=? WHERE id=? AND admin_session=? AND phone=? AND platform=? AND expires_at>? AND consumed_at IS NULL AND attempts<5').run(Date.now(), body.challengeId, req.auth!.token, body.phone, body.platform, Date.now())
  if (!claimed.changes) return res.status(409).json({ error: '短信验证已失效，请重新获取验证码' })
  const lockProblem = claimTokenRefresh(body.phone, prior?.id ?? null, body.platform)
  if (lockProblem) return res.status(409).json({ error: `该账号正在执行${lockProblem}，请完成后重新发起短信验证` })
  let row: AccountRow
  try {
    let response: any
    try {
      response = await upstream.login(body.phone, body.smsCode)
    } catch (error) {
      if (error instanceof UpstreamLoginError) throw error
      return res.status(502).json({ error: '登录结果不确定，原凭据未替换。请先核验登录状态，不要连续发送短信' })
    }
    if (response?.code !== 0) return res.status(502).json({ error: response?.msg || '短信登录失败' })
    const data = normalizeLoginResponse(response), token = data.token
    if (!token) {
      return res.status(502).json({ error: '登录响应不完整，原凭据未替换，请先核验登录状态' })
    }
    // The upstream round-trip can take seconds. Re-read the account so a
    // concurrent create/edit cannot be overwritten with the stale pre-login row.
    const current = getAccountByPhone(body.phone)
    if ((prior && (!current || current.id !== prior.id)) || (!prior && current)) {
      return res.status(409).json({ error: '账号在验证期间已被删除或重新创建，请重新发起短信验证' })
    }
    if (current) {
      const blocker = businessOperationBlocker(current.id)
      if (blocker) {
        return res.status(409).json({ error: `该账号在验证期间启动了${blocker}作业，暂不能轮换上游登录令牌` })
      }
    }
    const needsInitialAccessCode = !current?.access_code_hash
    const authUntil = body.days ? Date.now() + body.days * 86400000 : current?.auth_until ?? Date.now() + 30 * 86400000
    row = upsertAccount({
      phone: body.phone,
      name: body.name || current?.name || data.name || '',
      accessCode: needsInitialAccessCode ? INITIAL_ACCESS_CODE : undefined,
      mustChangeAccessCode: needsInitialAccessCode ? false : undefined,
      // Replace the old pair only after a successful, explicitly unified login.
      // Never duplicate the new credential into a second task source.
      appToken: token, userToken: '', awaitServiceChecks: true,
      uid: data.uid || current?.uid || '', eid: data.eid || current?.eid || '',
      authUntil,
      autoTasks: true
    })
  } finally {
    releaseTokenRefresh(body.phone)
  }
  // The rotation is complete. Do not hold its crash-recovery lock while a
  // potentially slow ledger import runs. Only wait for fast status updates.
  const sync = upstream.demo ? checkLoginAccess(row) : syncAccountSnapshot(row.id, { force: true })
  await Promise.race([sync.catch(() => console.warn('post-login checks unavailable')), new Promise(resolve => setTimeout(resolve, 4000).unref())])
  const refreshed = getAccountById(row.id)
  if (!refreshed) return res.status(409).json({ error: '账号已删除，请刷新账号列表' })
  return res.json({ account: publicAccount(refreshed), platform: body.platform })
}))
app.post('/api/admin/accounts/:id/tasks', admin, asyncRoute((req, res) => {
  const accountId = Number(req.params.id)
  if (activeTaskIds().has(accountId) || db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(accountId)) return res.status(409).json({ error: '该账号的任务正在执行' })
  if (!getAccountById(accountId)) return res.status(404).json({ error: '账号不存在' })
  const waterActive = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(accountId)
  if (waterActive) return res.status(409).json({ error: '该账号正在取水或核验账单，请稍后运行积分任务' })
  const verifyOnly = !!pendingCheck(accountId)
  try { void runTasks(accountId, 'manual').catch(error => console.error('admin task failed', error)) }
  catch (error) { return res.status(409).json({ error: (error as Error).message }) }
  return res.status(202).json({ ok: true, message: verifyOnly ? '今天有未确认的领取请求，本次仅核验，不重发' : '积分任务已进入后台执行' })
}))
app.post('/api/admin/tasks/:id/pause', admin, (req, res) => {
  const runId = Number(req.params.id)
  if (!Number.isInteger(runId) || runId <= 0) return res.status(400).json({ error: '任务编号无效' })
  try { return res.status(202).json({ ok: true, ...requestTaskPause(runId) }) }
  catch (error) { return res.status(409).json({ error: (error as Error).message }) }
})
app.post('/api/admin/tasks/:id/stop', admin, (req, res) => {
  const runId = Number(req.params.id)
  if (!Number.isInteger(runId) || runId <= 0) return res.status(400).json({ error: '任务编号无效' })
  try { return res.json({ ok: true, ...forceStopTask(runId) }) }
  catch (error) { return res.status(409).json({ error: (error as Error).message }) }
})
app.post('/api/admin/tasks/:id/retry', admin, (req, res) => {
  const runId = Number(req.params.id)
  if (!Number.isInteger(runId) || runId <= 0) return res.status(400).json({ error: '任务编号无效' })
  try {
    const accountId = taskRunAccount(runId)
    void runTasks(accountId, 'manual', runId).catch(error => console.error('admin task verification failed', error))
    return res.status(202).json({ ok: true, accountId, message: '正在核验该笔任务，未重发领取请求' })
  } catch (error) {
    return res.status(409).json({ error: (error as Error).message })
  }
})
app.get('/api/admin/task-settings', admin, (_req, res) => res.json(getTaskSchedule()))
app.patch('/api/admin/task-settings', admin, (req, res) => {
  const body = z.object({
    cron: z.string().min(1).max(64),
    enabled: z.boolean(),
    intervalSeconds: z.number().int().min(5).max(300).optional()
  }).parse(req.body)
  try { return res.json(updateTaskSchedule(body.cron, body.enabled, body.intervalSeconds)) }
  catch (error) { return res.status(400).json({ error: (error as Error).message }) }
})
app.post('/api/admin/tasks/run-all', admin, (_req, res) => {
  try {
    const run = runAllTasks('manual')
    void run.then(result => console.log(`manual task batch complete: eligible=${result.eligible} completed=${result.completed} partial=${result.partial} pending=${result.pending} failed=${result.failed}`))
      .catch(error => console.error('manual task batch failed', error))
    return res.status(202).json({ ok: true, message: '全部符合条件的账号已进入后台积分任务队列' })
  } catch (error) {
    return res.status(409).json({ error: (error as Error).message })
  }
})
app.get('/api/admin/tasks', admin, (_req, res) => {
  const rows = db.prepare(`SELECT tr.*,a.name AS account_name,a.phone AS account_phone,sc.run_id IS NOT NULL AS canVerify
    FROM task_runs tr JOIN accounts a ON a.id=tr.account_id
    LEFT JOIN task_score_checks sc ON sc.run_id=tr.id AND sc.day=? AND sc.confirmed_at IS NULL
    ORDER BY tr.started_at DESC,tr.id DESC LIMIT 100`).all(shanghaiDay()) as Array<Record<string, unknown>>
  const items = rows.map(row => {
    let log: unknown[] = []
    try { const parsed = JSON.parse(String(row.log || '[]')); if (Array.isArray(parsed)) log = parsed }
    catch { /* A malformed historic log must not break the whole admin page. */ }
    return { ...row, accountName: String(row.account_name || ''), accountPhone: String(row.account_phone || ''), log }
  })
  return res.json({ items, activeCount: activeTaskIds().size })
})

const client = resolve('dist/client')
app.use('/api', (_req, res) => res.status(404).json({ error: '接口不存在' }))
if (existsSync(client)) { app.use(express.static(client)); app.get('*splat', (_req, res) => res.sendFile(resolve(client, 'index.html'))) }
app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof UpstreamLoginError) {
    res.status(error.code === 'UPSTREAM_LOGIN_LIMITED' ? 429 : 502).json({ code: error.code, error: error.message })
    return
  }
  const malformedJson = error?.type === 'entity.parse.failed'
  const message = error instanceof z.ZodError ? error.issues[0]?.message : malformedJson ? '请求 JSON 格式错误' : isProd ? '服务器内部错误' : error?.message
  const explicitStatus = Number(error?.status)
  const status = error instanceof z.ZodError || malformedJson ? 400 : explicitStatus >= 400 && explicitStatus < 500 ? explicitStatus : 500
  // JSON parse errors can retain the raw request body; never log the complete
  // error object in production because it may contain credentials.
  if (isProd) {
    const type = malformedJson ? 'malformed-json' : error instanceof z.ZodError ? 'validation' : 'internal'
    const safeMessage = malformedJson ? 'malformed request JSON' : error instanceof z.ZodError ? 'request validation failed' : String(error?.message || 'unknown').slice(0, 300)
    console.error(`[request-error] status=${status} type=${type} message=${safeMessage}`)
  }
  else console.error(error)
  res.status(status).json({ error: message || '服务器内部错误' })
})

if (process.env.NODE_ENV !== 'test') {
  const scheduler = startScheduler()
  scanWaterSessions()
  const waterTimer = setInterval(scanWaterSessions, 5_000)
  waterTimer.unref()
  const httpServer = app.listen(port, '0.0.0.0', () => console.log(`Life798 web ${webVersion} listening on :${port}; login=${upstream.demo ? 'demo' : loginVersion}; task cron=${scheduler.expression}; scheduler=${scheduler.enabled ? 'enabled' : 'disabled'}; demo=${upstream.demo}`))
  let shuttingDown = false
  function shutdown(signal: string) {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`${signal}: stopping scheduler and HTTP listener`)
    clearInterval(waterTimer)
    scheduler.stop()
    httpServer.close(() => {
      const finish = () => { try { db.close() } finally { process.exit(0) } }
      if (!activeTaskIds().size && !waterSessionLocks.size) return finish()
      const deadline = Date.now() + 8_000
      const drain = setInterval(() => {
        if ((!activeTaskIds().size && !waterSessionLocks.size) || Date.now() >= deadline) {
          clearInterval(drain)
          finish()
        }
      }, 200)
    })
    setTimeout(() => process.exit(0), 12_000).unref()
  }
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
}
