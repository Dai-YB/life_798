import 'dotenv/config'
import express, { type NextFunction, type Request, type Response } from 'express'
import cookieParser from 'cookie-parser'
import compression from 'compression'
import helmet from 'helmet'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { accountSecret, allAccounts, db, getAccountById, getAccountByPhone, publicAccount, seedDemo, setLoginValidity, upsertAccount } from './db.js'
import { credentialGeneration, newToken, safeEqual, sessionTokenHash, verifyAccessCode } from './crypto.js'
import { collectDevices, normalizeDeviceId, normalizeLoginResponse, parseDeviceStatus, upstream } from './upstream.js'
import { parseBillList, parseDeviceInput, resolveQrPayload } from './upstream-data.js'
import { activeTaskIds, runTasks, startScheduler } from './tasks.js'
import { assertProductionSecurity, clearLoginFailures, isStrongAccessCode, recordLoginFailure, rejectIfCoolingDown } from './security.js'
import { findSettlementForSession, syncAccountSnapshot } from './sync.js'

const app = express()
const port = Number(process.env.PORT || 3103)
const sevenDays = 7 * 86400000
const isProd = process.env.NODE_ENV === 'production'
const origin = process.env.PUBLIC_ORIGIN
const adminUsername = process.env.ADMIN_USERNAME || 'admin'
const backgroundSyncAttemptAt = new Map<number, number>()
const manualSyncAttemptAt = new Map<number, number>()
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
  res.setHeader('Cache-Control', req.path.startsWith('/api/') ? 'no-store' : 'public, max-age=3600')
  if (origin && req.headers.origin && req.headers.origin !== origin) return res.status(403).json({ error: '来源不受信任' })
  next()
})

type AuthRequest = Request & { auth?: { role: 'user' | 'admin'; accountId: number | null; token: string; authorizationExpired: boolean } }
const adminSessionLifetime = 12 * 60 * 60_000
const userGeneration = (hash: string) => credentialGeneration('user', hash)
const adminGeneration = () => credentialGeneration('admin', `${adminUsername}\0${process.env.ADMIN_PASSWORD || ''}`)

function session(req: AuthRequest, res: Response, next: NextFunction) {
  const rawToken = String(req.cookies.life798_session || '')
  const token = sessionTokenHash(rawToken)
  const now = Date.now()
  const row = db.prepare('SELECT * FROM sessions WHERE token=? AND expires_at>?').get(token, now) as any
  if (!row) return res.status(401).json({ error: '登录已失效，请重新登录' })
  let authorizationExpired = false
  if (row.role === 'user') {
    const account = getAccountById(Number(row.account_id))
    if (!account || !account.enabled || row.credential_generation !== userGeneration(account.access_code_hash)) {
      db.prepare('DELETE FROM sessions WHERE token=?').run(token)
      res.clearCookie('life798_session', { path: '/' })
      return res.status(403).json({ error: !account || !account.enabled ? '账号已停用，请联系管理员' : '访问口令已变更，请重新登录' })
    }
    authorizationExpired = account.auth_until <= now
  } else if (row.credential_generation !== adminGeneration() || now - Number(row.created_at) >= adminSessionLifetime) {
    db.prepare('DELETE FROM sessions WHERE token=?').run(token)
    res.clearCookie('life798_session', { path: '/' })
    return res.status(401).json({ error: '管理员登录已失效，请重新登录' })
  }
  // 七天滑动会话仍然成立，但把数据库和 Set-Cookie 写入节流到每五分钟一次。
  if (row.role === 'user' && now - Number(row.last_seen_at || 0) >= 5 * 60_000) {
    const expires = now + sevenDays
    db.prepare('UPDATE sessions SET expires_at=?,last_seen_at=? WHERE token=?').run(expires, now, token)
    // Only the HMAC digest is stored in SQLite. Keep returning the original
    // bearer value to the browser or the next request would hash the digest a
    // second time and invalidate an otherwise healthy sliding session.
    res.cookie('life798_session', rawToken, { httpOnly: true, secure: secureCookie, sameSite: 'lax', maxAge: sevenDays, path: '/' })
  }
  req.auth = { role: row.role, accountId: row.account_id, token, authorizationExpired }
  next()
}
const admin = (req: AuthRequest, res: Response, next: NextFunction) => session(req, res, () => req.auth?.role === 'admin' ? next() : res.status(403).json({ error: '需要管理员权限' }))
const user = (req: AuthRequest, res: Response, next: NextFunction) => session(req, res, () => req.auth?.accountId
  ? req.auth.authorizationExpired ? res.status(403).json({ error: '账号授权已到期：只能停止当前取水，请联系管理员续期' }) : next()
  : res.status(403).json({ error: '需要用户账号' }))
const userAllowExpired = (req: AuthRequest, res: Response, next: NextFunction) => session(req, res, () => req.auth?.accountId ? next() : res.status(403).json({ error: '需要用户账号' }))
const accountFor = (req: AuthRequest) => accountSecret(getAccountById(req.auth!.accountId!)!)

const asyncRoute = (fn: (req: AuthRequest, res: Response) => Promise<unknown> | unknown) => (req: AuthRequest, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next)
const phoneSchema = z.string().regex(/^1\d{10}$/, '请输入正确的手机号')
const shanghaiStartOfDay = (now = Date.now()) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(now)).map(part => [part.type, part.value]))
  return Date.parse(`${parts.year}-${parts.month}-${parts.day}T00:00:00+08:00`)
}

app.get('/api/health', (_req, res) => res.json({ ok: true, demo: upstream.demo, scheduler: process.env.TASK_CRON || '15 9 * * *', now: Date.now() }))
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
  clearLoginFailures('user-login', req, body.phone)
  const token = newToken(), now = Date.now(), expires = now + sevenDays
  db.prepare(`DELETE FROM sessions WHERE expires_at<=? OR (role='user' AND account_id=? AND token IN (SELECT token FROM sessions WHERE role='user' AND account_id=? ORDER BY last_seen_at DESC LIMIT -1 OFFSET 3))`).run(now, account.id, account.id)
  db.prepare(`INSERT INTO sessions(token,account_id,role,credential_generation,expires_at,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?)`).run(sessionTokenHash(token), account.id, 'user', userGeneration(account.access_code_hash), expires, now, now)
  res.cookie('life798_session', token, { httpOnly: true, secure: secureCookie, sameSite: 'lax', maxAge: sevenDays, path: '/' })
  return res.json({ account: publicAccount(account), expiresAt: expires })
}))
app.post('/api/auth/admin', asyncRoute((req, res) => {
  const body = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(128) }).parse(req.body)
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
  db.prepare(`DELETE FROM sessions WHERE expires_at<=? OR (role='admin' AND token IN (SELECT token FROM sessions WHERE role='admin' ORDER BY last_seen_at DESC LIMIT -1 OFFSET 1))`).run(now)
  db.prepare(`INSERT INTO sessions(token,account_id,role,credential_generation,expires_at,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?)`).run(sessionTokenHash(token), null, 'admin', adminGeneration(), expires, now, now)
  res.cookie('life798_session', token, { httpOnly: true, secure: secureCookie, sameSite: 'lax', maxAge: adminSessionLifetime, path: '/' })
  return res.json({ role: 'admin', expiresAt: expires })
}))
app.get('/api/auth/me', session, asyncRoute((req, res) => {
  if (req.auth!.role === 'admin') return res.json({ role: 'admin' })
  const row = getAccountById(req.auth!.accountId!)
  if (!row || !row.enabled) return res.status(403).json({ error: '账号授权不可用' })
  return res.json({ role: 'user', account: publicAccount(row), authorizationExpired: row.auth_until <= Date.now() })
}))
app.post('/api/auth/logout', session, asyncRoute((req, res) => { db.prepare('DELETE FROM sessions WHERE token=?').run(req.auth!.token); res.clearCookie('life798_session', { path: '/' }); res.json({ ok: true }) }))

app.get('/api/dashboard', userAllowExpired, asyncRoute((req, res) => {
  const account = getAccountById(req.auth!.accountId!)!
  const devices = db.prepare('SELECT id,device_id AS deviceId,official_name AS officialName,alias,is_default AS isDefault FROM devices WHERE account_id=? ORDER BY is_default DESC,id').all(account.id)
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts().map(part => [part.type, part.value]))
  const day = shanghaiStartOfDay()
  const month = Date.parse(`${parts.year}-${parts.month}-01T00:00:00+08:00`)
  const year = Date.parse(`${parts.year}-01-01T00:00:00+08:00`)
  const totals = (since: number) => db.prepare(`SELECT COALESCE(SUM(amount_yuan),0) amount,COALESCE(SUM(water_ml),0) water FROM ledger WHERE account_id=? AND kind='water' AND occurred_at>=?`).get(account.id, since) as any
  const running = db.prepare(`SELECT * FROM water_sessions WHERE account_id=? AND status IN ('starting','running','stopping','reconciling','settlement_pending') ORDER BY started_at DESC LIMIT 1`).get(account.id) as WaterSessionRow | undefined
  const latestWater = db.prepare('SELECT * FROM water_sessions WHERE account_id=? ORDER BY started_at DESC LIMIT 1').get(account.id) as WaterSessionRow | undefined
  const task = db.prepare('SELECT * FROM task_runs WHERE account_id=? ORDER BY started_at DESC LIMIT 1').get(account.id) as any
  // 页面先拿本地快照；过期的远端资产在后台去重刷新，不阻塞移动端首屏。
  const lastAttempt = backgroundSyncAttemptAt.get(account.id) || 0
  if (!upstream.demo && (!account.last_financial_sync || Date.now() - account.last_financial_sync > 60_000) && Date.now() - lastAttempt > 5 * 60_000) {
    backgroundSyncAttemptAt.set(account.id, Date.now())
    void syncAccountSnapshot(account.id).catch(error => console.error('background account sync failed', error))
  }
  return res.json({
    account: publicAccount(account),
    devices,
    usage: { today: totals(day), month: totals(month), year: totals(year) },
    running: running ? { ...running, result: readWaterResult(running), canStop: running.status === 'running' || (running.status === 'reconciling' && !!readWaterResult(running).uncertainStart) } : null,
    latestWater: latestWater ? { ...latestWater, result: readWaterResult(latestWater) } : null,
    task: task ? { ...task, log: JSON.parse(task.log || '[]') } : null,
    demo: upstream.demo
  })
}))

app.post('/api/devices', user, asyncRoute(async (req, res) => {
  const body = z.object({ raw: z.string().min(1), alias: z.string().max(40).optional() }).parse(req.body)
  const account = accountFor(req), parsed = parseDeviceInput(body.raw)
  let id: string
  if (parsed.qrId) {
    if (!upstream.demo && !account.appToken) return res.status(409).json({ error: '用水登录未验证，无法解析设备二维码' })
    const response = await upstream.resolveQrDevice(account, parsed.qrId)
    if (response?.code === -99) setLoginValidity(account.id, 'app', false)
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
  const response = await upstream.master(account)
  if (response?.code === -99) {
    setLoginValidity(account.id, 'app', false)
    return res.status(409).json({ error: '用水登录已过期，请管理员重新验证' })
  }
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || '服务端设备同步失败' })
  setLoginValidity(account.id, 'app', true)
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
const activeWaterStatuses = "'starting','running','stopping','reconciling'"
const blockingWaterStatuses = "'starting','running','stopping','reconciling','settlement_pending'"

function readWaterResult(row: Pick<WaterSessionRow, 'result'>) {
  try { return JSON.parse(row.result || '{}') as Record<string, unknown> } catch { return {} }
}

function mergeWaterResult(row: Pick<WaterSessionRow, 'result'>, value: Record<string, unknown>) {
  return JSON.stringify({ ...readWaterResult(row), ...value })
}

async function reconcileWaterSession(sessionId: number) {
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
      try { response = await upstream.deviceStatus(account, row.device_id) } catch { response = null }
      if (response?.code === -99) setLoginValidity(row.account_id, 'app', false)
      status = parseDeviceStatus(response)
      const age = Date.now() - row.started_at
      const state = readWaterResult(row)
      const stopAttemptAt = Math.max(Number(state.stopAcceptedAt || 0), Number(state.stopRequestedAt || 0))
      const stopStillBusy = status && !status.available && stopAttemptAt > 0 && Date.now() - stopAttemptAt > 8_000
      if (row.status === 'starting' && !state.startAttemptedAt) {
        // `starting` is inserted before preflight so SQLite can serialize the
        // account. Until a durable marker is written immediately before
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
      } else if (status && !status.available && ((row.status === 'starting' && !!state.startAttemptedAt) || (row.status === 'reconciling' && state.uncertainStart))) {
        db.prepare(`UPDATE water_sessions SET status='running',result=? WHERE id=? AND status=?`).run(mergeWaterResult(row, { recoveredAt: Date.now(), uncertainStart: false, uncertainAvailableSince: null }), row.id, row.status)
      } else if (status?.available && age > 8_000 && ['running', 'stopping'].includes(row.status)) {
        db.prepare(`UPDATE water_sessions SET status='reconciling',result=? WHERE id=? AND status=?`).run(mergeWaterResult(row, { stoppedDetectedAt: Date.now() }), row.id, row.status)
      } else if (status?.available && row.status === 'starting' && !!state.startAttemptedAt && Date.now() - Number(state.startAttemptedAt) > 60_000) {
        db.prepare(`UPDATE water_sessions SET status='failed',finished_at=?,result=? WHERE id=? AND status='starting'`).run(Date.now(), mergeWaterResult(row, { message: '启动结果未确认，设备当前空闲' }), row.id)
      }
      row = db.prepare('SELECT * FROM water_sessions WHERE id=?').get(sessionId) as WaterSessionRow | undefined
      if (!row || !['reconciling', 'settlement_pending'].includes(row.status)) return null
    }

    const settlement = await findSettlementForSession(row.account_id, row.id)
    if (settlement) {
      const now = Date.now()
      const changed = db.prepare(`UPDATE water_sessions SET status='finished',finished_at=?,result=? WHERE id=? AND status IN ('reconciling','settlement_pending')`).run(now, mergeWaterResult(row, settlement), row.id)
      if (changed.changes) {
        void syncAccountSnapshot(row.account_id).catch(() => {})
        return settlement
      }
      return null
    }

    const result = readWaterResult(row)
    if (result.uncertainStart && status?.available) {
      const availableSince = Number(result.uncertainAvailableSince || 0)
      if (!availableSince) {
        db.prepare(`UPDATE water_sessions SET result=? WHERE id=? AND status='reconciling'`).run(mergeWaterResult(row, { uncertainAvailableSince: Date.now() }), row.id)
      } else if (Date.now() - availableSince > 60_000) {
        db.prepare(`UPDATE water_sessions SET status='failed',finished_at=?,result=? WHERE id=? AND status='reconciling'`).run(Date.now(), mergeWaterResult(row, { message: '启动请求未确认，持续检测到设备空闲，已安全释放本次作业' }), row.id)
      }
      return null
    }
    const settlementSince = Number(result.stopRequestedAt || result.stopAcceptedAt || result.stoppedDetectedAt || 0)
    if (row.status === 'reconciling' && !result.uncertainStart && status?.available && settlementSince > 0) {
      db.prepare(`UPDATE water_sessions SET status='settlement_pending',result=? WHERE id=? AND status='reconciling'`).run(mergeWaterResult(row, { pendingSettlement: true, deviceReleasedAt: Date.now() }), row.id)
    }
    return null
  } finally {
    waterSessionLocks.delete(sessionId)
  }
}

async function captureBillBaseline(account: ReturnType<typeof accountFor>) {
  const load = (async () => {
    try {
      const response = await upstream.bills(account, 0, 50, 3)
      if (response?.code === -99) setLoginValidity(account.id, 'app', false)
      return response?.code === 0
        ? { ids: parseBillList(response).records.map(record => record.id).filter(Boolean), captured: true }
        : { ids: [] as string[], captured: false }
    } catch { return { ids: [] as string[], captured: false } }
  })()
  const timeout = new Promise<{ ids: string[]; captured: boolean }>(resolveTimeout => {
    const timer = setTimeout(() => resolveTimeout({ ids: [], captured: false }), 4_000)
    timer.unref()
  })
  return Promise.race([load, timeout])
}

let pendingSettlementScanAt = 0
let pendingSettlementCursor = 0
let waterScanRunning = false
async function scanWaterSessions() {
  if (waterScanRunning) return
  waterScanRunning = true
  try {
  const now = Date.now()
  // Active sessions must keep polling even when a user takes water for longer than
  // ten minutes. Delayed settlements are cheaper to recheck once per minute.
  const rows = db.prepare(`SELECT id FROM water_sessions WHERE status IN (${activeWaterStatuses})`).all() as Array<{ id: number }>
  if (now - pendingSettlementScanAt >= 60_000) {
    pendingSettlementScanAt = now
    const count = Number((db.prepare(`SELECT COUNT(*) n FROM water_sessions WHERE status='settlement_pending'`).get() as { n: number }).n)
    if (count) {
      if (pendingSettlementCursor >= count) pendingSettlementCursor = 0
      const pending = db.prepare(`SELECT id FROM water_sessions WHERE status='settlement_pending' ORDER BY id LIMIT 20 OFFSET ?`).all(pendingSettlementCursor) as Array<{ id: number }>
      rows.push(...pending)
      pendingSettlementCursor = (pendingSettlementCursor + pending.length) % count
    }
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

app.post('/api/water/start', user, asyncRoute(async (req, res) => {
  const deviceId = normalizeDeviceId(z.object({ deviceId: z.string() }).parse(req.body).deviceId), account = accountFor(req)
  if (!upstream.demo && !account.appToken) return res.status(409).json({ error: '用水登录未验证，请联系管理员重新验证' })
  if (activeTaskIds().has(account.id) || db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(account.id)) return res.status(409).json({ error: '积分任务正在运行，请完成后再启动取水' })
  const owned = db.prepare('SELECT 1 FROM devices WHERE account_id=? AND device_id=?').get(account.id, deviceId)
  if (!owned) return res.status(404).json({ error: '设备不属于当前账号' })
  const dailyLimit = Math.min(500, Math.max(1, Number.parseInt(process.env.WATER_DAILY_START_LIMIT || '50', 10) || 50))
  const actualStarts = Number((db.prepare(`SELECT COUNT(*) n FROM water_sessions WHERE account_id=? AND started_at>=? AND status IN ('running','stopping','reconciling','settlement_pending','finished')`).get(account.id, shanghaiStartOfDay()) as { n: number }).n)
  if (actualStarts >= dailyLimit) return res.status(429).json({ error: `今日取水次数已达到安全上限（${dailyLimit} 次），请联系管理员核查` })
  const latestStart = db.prepare(`SELECT started_at FROM water_sessions WHERE account_id=? AND status IN ('running','stopping','reconciling','settlement_pending','finished') ORDER BY started_at DESC LIMIT 1`).get(account.id) as { started_at: number } | undefined
  if (latestStart && Date.now() - latestStart.started_at < 10_000) {
    const retryAfter = Math.ceil((10_000 - (Date.now() - latestStart.started_at)) / 1000)
    res.setHeader('Retry-After', String(retryAfter))
    return res.status(429).json({ error: '取水操作过于频繁，请确认上一笔状态后重试', retryAfter })
  }
  let sessionId: number
  let startAttempted = false
  try {
    const result = db.prepare(`INSERT INTO water_sessions(account_id,device_id,status,started_at) VALUES(?,?,'starting',?)`).run(account.id, deviceId, Date.now())
    sessionId = Number(result.lastInsertRowid)
  } catch {
    const own = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(account.id)
    const device = db.prepare(`SELECT 1 FROM water_sessions WHERE device_id=? AND status IN (${activeWaterStatuses})`).get(deviceId)
    return res.status(409).json({ error: own ? '当前账号已有正在启动、运行或结算中的取水作业' : device ? '该设备正由其他账号控制，请稍后重试' : '暂时无法登记取水作业，请稍后重试' })
  }
  const fail = (status: number, message: string, details: Record<string, unknown> = {}) => {
    db.prepare(`UPDATE water_sessions SET status='failed',finished_at=?,result=? WHERE id=? AND status='starting'`).run(Date.now(), JSON.stringify({ message, ...details }), sessionId)
    return res.status(status).json({ error: message })
  }
  try {
    const statusResponse = await upstream.deviceStatus(account, deviceId)
    if (statusResponse?.code === -99) {
      setLoginValidity(account.id, 'app', false)
      return fail(409, '用水登录已过期，请联系管理员重新验证')
    }
    if (statusResponse?.code !== 0) return fail(502, statusResponse?.msg || '无法确认设备状态，请稍后重试')
    const status = parseDeviceStatus(statusResponse)
    if (!status) return fail(502, '设备状态响应不完整，已阻止本次启动')
    setLoginValidity(account.id, 'app', true)
    if (!status.online) return fail(409, '设备当前离线，请稍后重试')
    if (status.disabled) return fail(409, '设备已被禁用，请联系设备管理方')
    const baseline = await captureBillBaseline(account)
    const baselineBillIds = baseline.ids, baselineCaptured = baseline.captured
    db.prepare("UPDATE water_sessions SET result=? WHERE id=? AND status='starting'").run(JSON.stringify({ baselineBillIds, baselineCaptured }), sessionId)
    if (!status.available) {
      return fail(409, '设备当前正在使用，不能接管或停止他人的取水作业')
    }

    const deduction = await upstream.setUseScore(account, !!account.auto_deduct)
    if (deduction?.code === -99) {
      setLoginValidity(account.id, 'app', false)
      return fail(409, '用水登录已过期，请联系管理员重新验证')
    }
    const deductionWarning = deduction?.code === 0 ? undefined : (deduction?.msg || '积分抵扣设置未确认')
    let paymentType: 91 | 21 = 91
    const attemptedAt = Date.now()
    const marked = db.prepare(`UPDATE water_sessions SET result=? WHERE id=? AND status='starting'`).run(JSON.stringify({ baselineBillIds, baselineCaptured, paymentType, startAttemptedAt: attemptedAt }), sessionId)
    if (!marked.changes) return res.status(409).json({ error: '启动前检查状态已变化，未向设备发送启动请求，请刷新后重试' })
    startAttempted = true
    let response = await upstream.startWater(account, deviceId, paymentType)
    if (response?.code !== 0 && response?.code !== -99) {
      paymentType = 21
      const markedFallback = db.prepare(`UPDATE water_sessions SET result=? WHERE id=? AND status='starting'`).run(JSON.stringify({ baselineBillIds, baselineCaptured, paymentType, startAttemptedAt: attemptedAt, fallbackAttemptedAt: Date.now() }), sessionId)
      if (!markedFallback.changes) return res.status(409).json({ error: '首次启动后的作业状态已变化，已取消支付宝回退，请检查设备状态' })
      response = await upstream.startWater(account, deviceId, paymentType)
    }
    if (response?.code === -99) {
      setLoginValidity(account.id, 'app', false)
      return fail(409, '用水登录已过期，请联系管理员重新验证', { code: response?.code })
    }
    if (response?.code !== 0) return fail(502, response?.msg || '设备启动失败，请检查钱包或支付宝免密支付状态', { code: response?.code })
    const result = { baselineBillIds, baselineCaptured, paymentType, deductionWarning, startAttemptedAt: attemptedAt, startAcceptedAt: Date.now() }
    const accepted = db.prepare(`UPDATE water_sessions SET status='running',result=? WHERE id=? AND status='starting'`).run(JSON.stringify(result), sessionId)
    if (!accepted.changes) return res.status(409).json({ error: '取水作业状态已经变化，请检查设备状态' })
    return res.json({ ok: true, sessionId, paymentType, message: `设备已启动${account.auto_deduct && !deductionWarning ? '，积分自动抵扣已开启' : ''}${paymentType === 21 ? '，钱包不可用后已切换支付宝免密' : '，优先使用钱包结算'}${deductionWarning ? `；${deductionWarning}` : ''}` })
  } catch (error) {
    // Failures in preflight/status/preference calls happen before any device
    // start request exists, so they are safe to release immediately. Treating
    // them as an uncertain start would block this account indefinitely.
    if (!startAttempted) return fail(502, (error as Error).message || '启动前检查失败，请稍后重试')
    // 网络超时不等价于启动失败：若状态显示设备已运行则恢复会话；无法确认时
    // 保持 reconciling 锁，交给后台状态/账单轮询处理，避免重复启动盗刷。
    try {
      const status = parseDeviceStatus(await upstream.deviceStatus(account, deviceId))
      if (status && !status.available) {
        const current = db.prepare('SELECT result FROM water_sessions WHERE id=?').get(sessionId) as WaterSessionRow
        const recovered = db.prepare(`UPDATE water_sessions SET status='running',result=? WHERE id=? AND status='starting'`).run(mergeWaterResult(current, { message: (error as Error).message, recoveredAfterTimeout: true }), sessionId)
        if (recovered.changes) return res.status(202).json({ ok: true, sessionId, message: '启动响应超时，但设备已进入运行状态' })
      }
    } catch { /* 后台继续核验。 */ }
    const current = db.prepare('SELECT result FROM water_sessions WHERE id=?').get(sessionId) as WaterSessionRow
    db.prepare(`UPDATE water_sessions SET status='reconciling',result=? WHERE id=? AND status='starting'`).run(mergeWaterResult(current, { message: (error as Error).message, uncertainStart: true }), sessionId)
    return res.status(202).json({ ok: true, sessionId, pending: true, message: '启动结果暂未确认，后台正在核验，请勿重复操作' })
  }
}))
app.patch('/api/account/preferences', user, asyncRoute(async (req, res) => {
  const body = z.object({ autoDeduct: z.boolean() }).parse(req.body), account = accountFor(req)
  if (!upstream.demo && !account.appToken) return res.status(409).json({ error: '用水登录未验证，无法同步自动抵扣' })
  const response = await upstream.setUseScore(account, body.autoDeduct)
  if (response?.code === -99) setLoginValidity(account.id, 'app', false)
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || '自动抵扣设置失败' })
  setLoginValidity(account.id, 'app', true)
  db.prepare('UPDATE accounts SET auto_deduct=?,updated_at=? WHERE id=?').run(Number(body.autoDeduct), Date.now(), account.id)
  return res.json({ ok: true, autoDeduct: body.autoDeduct })
}))
app.post('/api/water/stop', userAllowExpired, asyncRoute(async (req, res) => {
  const account = accountFor(req), running = db.prepare(`SELECT * FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses}) ORDER BY started_at DESC LIMIT 1`).get(account.id) as WaterSessionRow | undefined
  if (!running) return res.status(404).json({ error: '没有正在进行的取水作业' })
  if (running.status === 'starting') return res.status(409).json({ error: '设备正在启动，请稍候再停止' })
  if (running.status === 'settlement_pending' || running.status === 'stopping' || (running.status === 'reconciling' && !readWaterResult(running).uncertainStart)) return res.status(202).json({ ok: true, sessionId: running.id, pendingSettlement: true, message: '停止请求已提交，正在核验账单' })
  const claimed = db.prepare(`UPDATE water_sessions SET status='stopping',result=? WHERE id=? AND status=?`).run(mergeWaterResult(running, { stopRequestedAt: Date.now() }), running.id, running.status)
  if (!claimed.changes) return res.status(202).json({ ok: true, sessionId: running.id, pendingSettlement: true, message: '正在停止或核验账单' })
  let response: any
  try {
    response = await upstream.stopWater(account, running.device_id)
  } catch (error) {
    let available = false
    try { available = !!parseDeviceStatus(await upstream.deviceStatus(account, running.device_id))?.available } catch { /* Allow a safe manual retry. */ }
    const current = db.prepare('SELECT result FROM water_sessions WHERE id=?').get(running.id) as WaterSessionRow
    db.prepare(`UPDATE water_sessions SET status=?,result=? WHERE id=? AND status='stopping'`).run(available ? 'reconciling' : 'running', mergeWaterResult(current || running, { stopError: (error as Error).message, ...(available ? { stoppedDetectedAt: Date.now() } : {}) }), running.id)
    if (available) return res.status(202).json({ ok: true, sessionId: running.id, pendingSettlement: true, message: '停止响应超时，但设备已停止，正在核验账单' })
    return res.status(502).json({ error: '停止请求未确认，设备可能仍在运行，请再次点击停止' })
  }
  if (response?.code !== 0) {
    if (response?.code === -99) setLoginValidity(account.id, 'app', false)
    db.prepare(`UPDATE water_sessions SET status='running',result=? WHERE id=? AND status='stopping'`).run(mergeWaterResult(running, { stopError: response?.msg || response?.code }), running.id)
    return res.status(502).json({ error: response?.msg || '停止设备失败' })
  }
  setLoginValidity(account.id, 'app', true)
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
  db.prepare(`UPDATE water_sessions SET status='reconciling',result=? WHERE id=? AND status='stopping'`).run(mergeWaterResult(running, { stopAcceptedAt: Date.now() }), running.id)
  const result = await reconcileWaterSession(running.id)
  if (result) return res.json({ ok: true, sessionId: running.id, result })
  return res.status(202).json({ ok: true, sessionId: running.id, pendingSettlement: true, message: '设备已停止，账单与积分正在后台核验' })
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
app.get('/api/tasks', user, asyncRoute((req, res) => { const rows = db.prepare('SELECT * FROM task_runs WHERE account_id=? ORDER BY started_at DESC LIMIT 20').all(req.auth!.accountId) as any[]; res.json({ items: rows.map(r => ({ ...r, log: JSON.parse(r.log || '[]') })), active: !!db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(req.auth!.accountId!) }) }))
app.post('/api/tasks/run', user, asyncRoute((req, res) => {
  const accountId = req.auth!.accountId!
  if (activeTaskIds().has(accountId) || db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(accountId)) return res.status(409).json({ error: '该账号的任务正在执行' })
  const waterActive = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(accountId)
  if (waterActive) return res.status(409).json({ error: '该账号正在取水或核验账单，请稍后运行积分任务' })
  try { void runTasks(accountId, 'manual').catch(error => console.error('manual task failed', error)) }
  catch (error) { return res.status(409).json({ error: (error as Error).message }) }
  return res.status(202).json({ ok: true, message: '积分任务已进入后台执行' })
}))

app.get('/api/admin/accounts', admin, asyncRoute((_req, res) => res.json({
  items: allAccounts().map(row => ({
    ...publicAccount(row),
    pendingWater: !!db.prepare("SELECT 1 FROM water_sessions WHERE account_id=? AND status='settlement_pending'").get(row.id)
  })),
  demo: upstream.demo
})))
app.post('/api/admin/accounts', admin, asyncRoute((req, res) => {
  const body = z.object({ phone: phoneSchema, name: z.string().max(40).optional(), accessCode: z.string().min(1).max(128).optional(), days: z.number().int().min(1).max(3650).default(30), enabled: z.boolean().default(true), autoTasks: z.boolean().default(true), userToken: z.string().optional(), appToken: z.string().optional() }).parse(req.body)
  const prior = getAccountByPhone(body.phone)
  if (prior) return res.status(409).json({ error: '该手机号账号已存在，请使用编辑或短信重新验证' })
  if (!body.accessCode) return res.status(400).json({ error: '新账号必须设置独立访问口令' })
  if (body.accessCode && !upstream.demo && !isStrongAccessCode(body.accessCode)) return res.status(400).json({ error: '访问口令至少 12 位，并需包含大小写字母、数字和符号' })
  const row = upsertAccount({ ...body, authUntil: Date.now() + body.days * 86400000 })
  res.json({ account: publicAccount(row) })
}))
app.patch('/api/admin/accounts/:id', admin, asyncRoute((req, res) => {
  const body = z.object({ name: z.string().max(40).optional(), accessCode: z.string().min(1).max(128).optional(), days: z.number().int().min(1).max(3650).optional(), enabled: z.boolean().optional(), autoTasks: z.boolean().optional() }).parse(req.body), row = getAccountById(Number(req.params.id))
  if (!row) return res.status(404).json({ error: '账号不存在' })
  if (!row.access_code_hash && !body.accessCode) return res.status(400).json({ error: '旧账号升级后必须先设置独立访问口令' })
  if (body.accessCode && !upstream.demo && !isStrongAccessCode(body.accessCode)) return res.status(400).json({ error: '访问口令至少 12 位，并需包含大小写字母、数字和符号' })
  if (row.access_code_hash && body.accessCode && !verifyAccessCode(body.accessCode, row.access_code_hash) && db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(row.id)) return res.status(409).json({ error: '账号仍有取水或结算作业，不能更改访问口令' })
  if (body.enabled === false) {
    if (activeTaskIds().has(row.id) || db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(row.id)) return res.status(409).json({ error: '该账号的积分任务正在运行，不能停用' })
    const active = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(row.id)
    if (active) return res.status(409).json({ error: '该账号仍有取水或结算作业，请先停止并完成核验' })
  }
  const updated = upsertAccount({ phone: row.phone, name: body.name ?? row.name, accessCode: body.accessCode, authUntil: body.days ? Date.now() + body.days * 86400000 : row.auth_until, enabled: body.enabled ?? !!row.enabled, autoTasks: body.autoTasks ?? !!row.auto_tasks })
  if (body.enabled === false) db.prepare(`DELETE FROM sessions WHERE account_id=? AND role='user'`).run(row.id)
  return res.json({ account: publicAccount(updated) })
}))
app.delete('/api/admin/accounts/:id', admin, asyncRoute((req, res) => {
  const accountId = Number(req.params.id)
  if (activeTaskIds().has(accountId) || db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(accountId)) return res.status(409).json({ error: '该账号的积分任务正在运行，不能删除' })
  const active = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(accountId)
  if (active) return res.status(409).json({ error: '该账号仍有取水或结算作业，不能删除' })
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
app.get('/api/admin/captcha', admin, asyncRoute(async (_req, res) => { const key = randomBytes(8).toString('hex'), image = await upstream.captcha(key); res.json({ key, image: `data:${image.mime};base64,${image.bytes.toString('base64')}` }) }))
app.post('/api/admin/sms', admin, asyncRoute(async (req, res) => {
  const body = z.object({ phone: phoneSchema, graphCode: z.string().min(1).max(16), key: z.string().min(8).max(128), platform: z.enum(['main', 'app']) }).parse(req.body)
  const hourlyCount = Number((db.prepare('SELECT COUNT(*) n FROM sms_challenges WHERE admin_session=? AND created_at>?').get(req.auth!.token, Date.now() - 60 * 60_000) as { n: number }).n)
  if (hourlyCount >= 20) return res.status(429).json({ error: '当前管理员会话短信发送过多，请一小时后重试' })
  const recent = db.prepare('SELECT created_at FROM sms_challenges WHERE admin_session=? AND phone=? AND platform=? ORDER BY created_at DESC LIMIT 1').get(req.auth!.token, body.phone, body.platform) as { created_at: number } | undefined
  if (recent && Date.now() - recent.created_at < 60_000) {
    const retryAfter = Math.ceil((60_000 - (Date.now() - recent.created_at)) / 1000)
    res.setHeader('Retry-After', String(retryAfter))
    return res.status(429).json({ error: '短信发送过于频繁，请稍后重试', retryAfter })
  }
  const response = await upstream.sendSms(body.phone, body.graphCode, body.key, body.platform === 'app')
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || '短信发送失败' })
  const challengeId = randomBytes(16).toString('hex'), now = Date.now()
  db.transaction(() => {
    // Keep recent consumed/expired rows long enough for the per-admin hourly
    // quota. Removing them immediately would let a verified challenge erase
    // its own contribution to the limit.
    db.prepare('DELETE FROM sms_challenges WHERE created_at<?').run(now - 2 * 60 * 60_000)
    db.prepare('INSERT INTO sms_challenges(id,admin_session,phone,platform,key_value,expires_at,created_at) VALUES(?,?,?,?,?,?,?)').run(challengeId, req.auth!.token, body.phone, body.platform, body.key, now + 10 * 60_000, now)
  })()
  return res.json({ ok: true, platform: body.platform, challengeId, message: response?.msg || '短信已发送' })
}))
app.post('/api/admin/verify', admin, asyncRoute(async (req, res) => {
  const body = z.object({ phone: phoneSchema, smsCode: z.string().min(4).max(16), challengeId: z.string().regex(/^[a-f0-9]{32}$/), accessCode: z.string().min(1).max(128).optional(), name: z.string().max(40).optional(), days: z.number().int().min(1).max(3650).optional(), platform: z.enum(['main', 'app']) }).parse(req.body)
  const prior = getAccountByPhone(body.phone)
  if ((!prior || !prior.access_code_hash) && !body.accessCode) return res.status(400).json({ error: '首次验证或旧账号升级时必须设置独立访问口令' })
  if (body.accessCode && !upstream.demo && !isStrongAccessCode(body.accessCode)) return res.status(400).json({ error: '访问口令至少 12 位，并需包含大小写字母、数字和符号' })
  if (prior?.access_code_hash && body.accessCode && !verifyAccessCode(body.accessCode, prior.access_code_hash) && db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(prior.id)) {
    return res.status(409).json({ error: '账号仍有取水或结算作业，不能更改访问口令' })
  }
  const challenge = db.prepare('SELECT * FROM sms_challenges WHERE id=? AND admin_session=? AND phone=? AND platform=? AND expires_at>? AND consumed_at IS NULL').get(body.challengeId, req.auth!.token, body.phone, body.platform, Date.now()) as { attempts: number } | undefined
  if (!challenge || challenge.attempts >= 5) return res.status(409).json({ error: '短信验证已失效，请重新获取验证码' })
  db.prepare('UPDATE sms_challenges SET attempts=attempts+1 WHERE id=?').run(body.challengeId)
  const useApp = body.platform === 'app', response = await upstream.login(body.phone, body.smsCode, useApp)
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || `${useApp ? '用水端' : '积分端'}登录失败` })
  const data = normalizeLoginResponse(response), token = data.token
  if (!token) return res.status(502).json({ error: '登录成功响应缺少令牌' })
  // The upstream round-trip can take seconds. Re-read the account so a
  // concurrent create/edit cannot be overwritten with the stale pre-login row.
  const current = getAccountByPhone(body.phone)
  if ((prior && (!current || current.id !== prior.id)) || (!prior && current)) {
    db.prepare('UPDATE sms_challenges SET consumed_at=? WHERE id=? AND consumed_at IS NULL').run(Date.now(), body.challengeId)
    return res.status(409).json({ error: '账号在验证期间已被删除或重新创建，请重新发起短信验证' })
  }
  if ((!current || !current.access_code_hash) && !body.accessCode) return res.status(409).json({ error: '账号状态已变化，请设置独立访问口令后重试' })
  if (current?.access_code_hash && body.accessCode && !verifyAccessCode(body.accessCode, current.access_code_hash) && db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(current.id)) {
    return res.status(409).json({ error: '账号仍有取水或结算作业，不能更改访问口令' })
  }
  const accessCode = body.accessCode && (!current?.access_code_hash || !verifyAccessCode(body.accessCode, current.access_code_hash)) ? body.accessCode : undefined
  const authUntil = body.days ? Date.now() + body.days * 86400000 : current?.auth_until ?? Date.now() + 30 * 86400000
  const row = upsertAccount({ phone: body.phone, name: body.name || data.name || current?.name || '', accessCode, userToken: useApp ? undefined : token, appToken: useApp ? token : undefined, uid: data.uid || current?.uid || '', eid: data.eid || current?.eid || '', authUntil })
  db.prepare('UPDATE sms_challenges SET consumed_at=? WHERE id=?').run(Date.now(), body.challengeId)
  void syncAccountSnapshot(row.id, { force: true }).catch(error => console.error('post-login account sync failed', error))
  res.json({ account: publicAccount(row), platform: body.platform })
}))
app.post('/api/admin/accounts/:id/tasks', admin, asyncRoute((req, res) => {
  const accountId = Number(req.params.id)
  if (activeTaskIds().has(accountId) || db.prepare("SELECT 1 FROM task_runs WHERE account_id=? AND status='running'").get(accountId)) return res.status(409).json({ error: '该账号的任务正在执行' })
  if (!getAccountById(accountId)) return res.status(404).json({ error: '账号不存在' })
  const waterActive = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN (${blockingWaterStatuses})`).get(accountId)
  if (waterActive) return res.status(409).json({ error: '该账号正在取水或核验账单，请稍后运行积分任务' })
  try { void runTasks(accountId, 'manual').catch(error => console.error('admin task failed', error)) }
  catch (error) { return res.status(409).json({ error: (error as Error).message }) }
  return res.status(202).json({ ok: true, message: '积分任务已进入后台执行' })
}))

const client = resolve('dist/client')
app.use('/api', (_req, res) => res.status(404).json({ error: '接口不存在' }))
if (existsSync(client)) { app.use(express.static(client)); app.get('*splat', (_req, res) => res.sendFile(resolve(client, 'index.html'))) }
app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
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

const scheduler = startScheduler()
scanWaterSessions()
const waterTimer = setInterval(scanWaterSessions, 5_000)
waterTimer.unref()
const httpServer = app.listen(port, '0.0.0.0', () => console.log(`Life798 web listening on :${port}; task cron=${scheduler.expression}; demo=${upstream.demo}`))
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
