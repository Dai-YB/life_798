import 'dotenv/config'
import express, { type NextFunction, type Request, type Response } from 'express'
import cookieParser from 'cookie-parser'
import compression from 'compression'
import helmet from 'helmet'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { accountSecret, allAccounts, db, getAccountById, getAccountByPhone, publicAccount, upsertAccount } from './db.js'
import { newToken, safeEqual } from './crypto.js'
import { collectDevices, normalizeDeviceId, normalizeLoginResponse, parseDeviceStatus, upstream } from './upstream.js'
import { activeTaskIds, runTasks, startScheduler } from './tasks.js'
import { assertProductionSecurity, clearLoginFailures, recordLoginFailure, rejectIfCoolingDown } from './security.js'

const app = express()
const port = Number(process.env.PORT || 3103)
const sevenDays = 7 * 86400000
const isProd = process.env.NODE_ENV === 'production'
const origin = process.env.PUBLIC_ORIGIN
const adminUsername = process.env.ADMIN_USERNAME || 'admin'
const secureCookie = process.env.COOKIE_SECURE
  ? process.env.COOKIE_SECURE !== 'false'
  : Boolean(origin?.startsWith('https://'))

assertProductionSecurity()
app.disable('x-powered-by')
app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : false)
app.use(helmet({ contentSecurityPolicy: false }))
app.use(compression())
app.use(express.json({ limit: '1mb' }))
app.use(cookieParser())
app.use((req, res, next) => {
  res.setHeader('Cache-Control', req.path.startsWith('/api/') ? 'no-store' : 'public, max-age=3600')
  if (origin && req.headers.origin && req.headers.origin !== origin) return res.status(403).json({ error: '来源不受信任' })
  next()
})

type AuthRequest = Request & { auth?: { role: 'user' | 'admin'; accountId: number | null; token: string } }
function session(req: AuthRequest, res: Response, next: NextFunction) {
  const token = String(req.cookies.life798_session || '')
  const row = db.prepare('SELECT * FROM sessions WHERE token=? AND expires_at>?').get(token, Date.now()) as any
  if (!row) return res.status(401).json({ error: '登录已失效，请重新登录' })
  const expires = Date.now() + sevenDays
  db.prepare('UPDATE sessions SET expires_at=?,last_seen_at=? WHERE token=?').run(expires, Date.now(), token)
  res.cookie('life798_session', token, { httpOnly: true, secure: secureCookie, sameSite: 'lax', maxAge: sevenDays, path: '/' })
  req.auth = { role: row.role, accountId: row.account_id, token }
  next()
}
const admin = (req: AuthRequest, res: Response, next: NextFunction) => session(req, res, () => req.auth?.role === 'admin' ? next() : res.status(403).json({ error: '需要管理员权限' }))
const user = (req: AuthRequest, res: Response, next: NextFunction) => session(req, res, () => req.auth?.accountId ? next() : res.status(403).json({ error: '需要用户账号' }))
const accountFor = (req: AuthRequest) => accountSecret(getAccountById(req.auth!.accountId!)!)

const asyncRoute = (fn: (req: AuthRequest, res: Response) => Promise<unknown> | unknown) => (req: AuthRequest, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next)
const phoneSchema = z.string().regex(/^1\d{10}$/, '请输入正确的手机号')

app.get('/api/health', (_req, res) => res.json({ ok: true, demo: upstream.demo, scheduler: process.env.TASK_CRON || '15 9 * * *', now: Date.now() }))
app.post('/api/auth/login', asyncRoute((req, res) => {
  const body = z.object({ phone: phoneSchema, code: z.string().min(1) }).parse(req.body)
  if (rejectIfCoolingDown('user-login', req, res, body.phone)) return
  const account = getAccountByPhone(body.phone)
  if (!safeEqual(body.code, process.env.ACCESS_CODE || 'life798') || !account || !account.enabled) {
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
  db.prepare(`INSERT INTO sessions(token,account_id,role,expires_at,created_at,last_seen_at) VALUES(?,?,?,?,?,?)`).run(token, account.id, 'user', expires, now, now)
  res.cookie('life798_session', token, { httpOnly: true, secure: secureCookie, sameSite: 'lax', maxAge: sevenDays, path: '/' })
  return res.json({ account: publicAccount(account), expiresAt: expires })
}))
app.post('/api/auth/admin', asyncRoute((req, res) => {
  const body = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(128) }).parse(req.body)
  if (rejectIfCoolingDown('admin-login', req, res, body.username)) return
  const valid = safeEqual(body.username, adminUsername) && safeEqual(body.password, process.env.ADMIN_PASSWORD || '')
  if (!valid) {
    const retryAfter = recordLoginFailure('admin-login', req, body.username)
    if (retryAfter) {
      res.setHeader('Retry-After', String(retryAfter))
      return res.status(429).json({ error: '登录失败次数过多，请稍后重试', retryAfter })
    }
    return res.status(401).json({ error: '管理员账号或密码错误' })
  }
  clearLoginFailures('admin-login', req, body.username)
  const token = newToken(), now = Date.now(), expires = now + sevenDays
  db.prepare(`INSERT INTO sessions(token,account_id,role,expires_at,created_at,last_seen_at) VALUES(?,?,?,?,?,?)`).run(token, null, 'admin', expires, now, now)
  res.cookie('life798_session', token, { httpOnly: true, secure: secureCookie, sameSite: 'lax', maxAge: sevenDays, path: '/' })
  return res.json({ role: 'admin', expiresAt: expires })
}))
app.get('/api/auth/me', session, asyncRoute((req, res) => {
  if (req.auth!.role === 'admin') return res.json({ role: 'admin' })
  const row = getAccountById(req.auth!.accountId!)
  if (!row || !row.enabled || row.auth_until <= Date.now()) return res.status(403).json({ error: '账号授权不可用' })
  return res.json({ role: 'user', account: publicAccount(row) })
}))
app.post('/api/auth/logout', session, asyncRoute((req, res) => { db.prepare('DELETE FROM sessions WHERE token=?').run(req.auth!.token); res.clearCookie('life798_session'); res.json({ ok: true }) }))

app.get('/api/dashboard', user, asyncRoute((req, res) => {
  const account = getAccountById(req.auth!.accountId!)!
  const devices = db.prepare('SELECT id,device_id AS deviceId,official_name AS officialName,alias,is_default AS isDefault FROM devices WHERE account_id=? ORDER BY is_default DESC,id').all(account.id)
  const now = new Date(), day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(), month = new Date(now.getFullYear(), now.getMonth(), 1).getTime(), year = new Date(now.getFullYear(), 0, 1).getTime()
  const totals = (since: number) => db.prepare(`SELECT COALESCE(SUM(amount_yuan),0) amount,COALESCE(SUM(water_ml),0) water FROM ledger WHERE account_id=? AND kind='water' AND occurred_at>=?`).get(account.id, since) as any
  const running = db.prepare(`SELECT * FROM water_sessions WHERE account_id=? AND status='running' ORDER BY started_at DESC LIMIT 1`).get(account.id) as any
  const task = db.prepare('SELECT * FROM task_runs WHERE account_id=? ORDER BY started_at DESC LIMIT 1').get(account.id) as any
  return res.json({ account: publicAccount(account), devices, usage: { today: totals(day), month: totals(month), year: totals(year) }, running, task: task ? { ...task, log: JSON.parse(task.log || '[]') } : null, demo: upstream.demo })
}))

app.post('/api/devices', user, asyncRoute(async (req, res) => {
  const body = z.object({ raw: z.string().min(1), alias: z.string().max(40).optional() }).parse(req.body)
  const account = accountFor(req), candidate = normalizeDeviceId(body.raw)
  let id = candidate
  if (!upstream.demo && account.appToken) {
    try {
      const resolved = await upstream.resolveQrDevice(account, candidate)
      const upstreamId = resolved?.data?.dev?.id
      if (resolved?.code === 0 && upstreamId) id = normalizeDeviceId(String(upstreamId))
    } catch { /* 手动设备编号并不一定是二维码引用，解析失败时直接保存原编号。 */ }
  }
  const accountId = account.id, now = Date.now()
  const count = Number((db.prepare('SELECT COUNT(*) n FROM devices WHERE account_id=?').get(accountId) as any).n)
  db.prepare(`INSERT INTO devices(account_id,device_id,alias,is_default,created_at) VALUES(?,?,?,?,?) ON CONFLICT(account_id,device_id) DO UPDATE SET alias=excluded.alias`).run(accountId, id, body.alias || '', count ? 0 : 1, now)
  res.json({ ok: true, deviceId: id })
}))
app.post('/api/devices/sync', user, asyncRoute(async (req, res) => {
  const account = accountFor(req)
  const response = await upstream.master(account)
  const devices = collectDevices(response?.data)
  const upsert = db.prepare(`INSERT INTO devices(account_id,device_id,official_name,is_default,created_at) VALUES(?,?,?,?,?) ON CONFLICT(account_id,device_id) DO UPDATE SET official_name=excluded.official_name`)
  let count = Number((db.prepare('SELECT COUNT(*) n FROM devices WHERE account_id=?').get(account.id) as any).n)
  for (const [id, name] of devices) { upsert.run(account.id, id, name, count++ ? 0 : 1, Date.now()) }
  res.json({ ok: true, count: devices.size })
}))
app.patch('/api/devices/:id', user, asyncRoute((req, res) => {
  const body = z.object({ alias: z.string().max(40).optional(), isDefault: z.boolean().optional() }).parse(req.body), accountId = req.auth!.accountId!
  if (body.isDefault) db.transaction(() => { db.prepare('UPDATE devices SET is_default=0 WHERE account_id=?').run(accountId); db.prepare('UPDATE devices SET is_default=1 WHERE account_id=? AND device_id=?').run(accountId, req.params.id) })()
  if (body.alias !== undefined) db.prepare('UPDATE devices SET alias=? WHERE account_id=? AND device_id=?').run(body.alias, accountId, req.params.id)
  res.json({ ok: true })
}))
app.delete('/api/devices/:id', user, asyncRoute((req, res) => { db.prepare('DELETE FROM devices WHERE account_id=? AND device_id=?').run(req.auth!.accountId, req.params.id); res.json({ ok: true }) }))

app.post('/api/water/start', user, asyncRoute(async (req, res) => {
  const deviceId = normalizeDeviceId(z.object({ deviceId: z.string() }).parse(req.body).deviceId), account = accountFor(req)
  if (!upstream.demo && !account.appToken) return res.status(409).json({ error: '用水登录未验证，请联系管理员重新验证' })
  const owned = db.prepare('SELECT 1 FROM devices WHERE account_id=? AND device_id=?').get(account.id, deviceId)
  if (!owned) return res.status(404).json({ error: '设备不属于当前账号' })
  let sessionId: number
  try {
    const result = db.prepare(`INSERT INTO water_sessions(account_id,device_id,status,started_at) VALUES(?,?,'starting',?)`).run(account.id, deviceId, Date.now())
    sessionId = Number(result.lastInsertRowid)
  } catch {
    return res.status(409).json({ error: '已有正在启动或运行的取水作业' })
  }
  try {
    const statusResponse = await upstream.deviceStatus(account, deviceId)
    if (statusResponse?.code === -99) {
      db.prepare(`UPDATE water_sessions SET status='failed',finished_at=? WHERE id=?`).run(Date.now(), sessionId)
      return res.status(409).json({ error: '用水登录已过期，请联系管理员重新验证' })
    }
    const status = parseDeviceStatus(statusResponse)
    if (status && !status.online) {
      db.prepare(`UPDATE water_sessions SET status='failed',finished_at=? WHERE id=?`).run(Date.now(), sessionId)
      return res.status(409).json({ error: '设备当前离线，请稍后重试' })
    }
    if (status?.disabled) {
      db.prepare(`UPDATE water_sessions SET status='failed',finished_at=? WHERE id=?`).run(Date.now(), sessionId)
      return res.status(409).json({ error: '设备已被禁用，请联系设备管理方' })
    }
    if (status && !status.available) {
      db.prepare(`UPDATE water_sessions SET status='failed',finished_at=? WHERE id=?`).run(Date.now(), sessionId)
      return res.status(409).json({ error: '设备正在使用中，不能重复启动' })
    }
    const deduction = await upstream.setUseScore(account, !!account.auto_deduct)
    if (deduction?.code !== 0) {
      db.prepare(`UPDATE water_sessions SET status='failed',finished_at=? WHERE id=?`).run(Date.now(), sessionId)
      return res.status(502).json({ error: deduction?.msg || '积分自动抵扣设置同步失败' })
    }
    let paymentType: 91 | 21 = 91
    let response = await upstream.startWater(account, deviceId, paymentType)
    if (response?.code !== 0 && response?.code !== -99) {
      paymentType = 21
      response = await upstream.startWater(account, deviceId, paymentType)
    }
    if (response?.code !== 0) {
      db.prepare(`UPDATE water_sessions SET status='failed',finished_at=?,result=? WHERE id=?`).run(Date.now(), JSON.stringify({ code: response?.code, message: response?.msg }), sessionId)
      return res.status(502).json({ error: response?.msg || '设备启动失败，请检查账户余额或免密支付状态' })
    }
    db.prepare(`UPDATE water_sessions SET status='running' WHERE id=?`).run(sessionId)
    return res.json({ ok: true, sessionId, paymentType, message: `设备已启动${account.auto_deduct ? '，积分自动抵扣已开启' : ''}${paymentType === 21 ? '，已切换免密支付' : ''}` })
  } catch (error) {
    db.prepare(`UPDATE water_sessions SET status='failed',finished_at=?,result=? WHERE id=?`).run(Date.now(), JSON.stringify({ message: (error as Error).message }), sessionId)
    throw error
  }
}))
app.patch('/api/account/preferences', user, asyncRoute(async (req, res) => {
  const body = z.object({ autoDeduct: z.boolean() }).parse(req.body), account = accountFor(req)
  if (!upstream.demo && !account.appToken) return res.status(409).json({ error: '用水登录未验证，无法同步自动抵扣' })
  const response = await upstream.setUseScore(account, body.autoDeduct)
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || '自动抵扣设置失败' })
  db.prepare('UPDATE accounts SET auto_deduct=?,updated_at=? WHERE id=?').run(Number(body.autoDeduct), Date.now(), account.id)
  return res.json({ ok: true, autoDeduct: body.autoDeduct })
}))
app.post('/api/water/stop', user, asyncRoute(async (req, res) => {
  const account = accountFor(req), running = db.prepare(`SELECT * FROM water_sessions WHERE account_id=? AND status='running' ORDER BY started_at DESC LIMIT 1`).get(account.id) as any
  if (!running) return res.status(404).json({ error: '没有正在进行的取水作业' })
  const response = await upstream.stopWater(account, running.device_id)
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || '停止设备失败' })
  const seconds = Math.max(1, Math.round((Date.now() - running.started_at) / 1000))
  const amount = Number(response?.data?.payment ?? Math.min(2, seconds * .003).toFixed(2)), score = Number(response?.data?.score ?? Math.round(amount * 1000)), waterMl = Number(response?.data?.waterMl ?? Math.round(amount / .25 * 1000))
  const result = { amount, score, waterMl, seconds, deviceId: running.device_id }
  const now = Date.now()
  db.transaction(() => {
    db.prepare(`UPDATE water_sessions SET status='finished',finished_at=?,result=? WHERE id=?`).run(now, JSON.stringify(result), running.id)
    db.prepare(`INSERT INTO ledger(account_id,external_id,kind,title,amount_yuan,score_change,water_ml,occurred_at,details) VALUES(?,?,?,?,?,?,?,?,?)`).run(account.id, `water-${running.id}`, 'water', '接水消费', amount, -score, waterMl, now, JSON.stringify(result))
    db.prepare('UPDATE accounts SET available_score=MAX(0,available_score-?),updated_at=? WHERE id=?').run(score, now, account.id)
  })()
  res.json({ ok: true, result })
}))

app.get('/api/ledger', user, asyncRoute((req, res) => {
  const page = Math.max(0, Number(req.query.page || 0)), type = req.query.type === 'score' ? 'score' : req.query.type === 'water' ? 'water' : null, accountId = req.auth!.accountId!
  const where = type ? 'account_id=? AND kind=?' : 'account_id=?', args = type ? [accountId, type, 21, page * 20] : [accountId, 21, page * 20]
  const rows = db.prepare(`SELECT * FROM ledger WHERE ${where} ORDER BY occurred_at DESC LIMIT ? OFFSET ?`).all(...args) as any[]
  res.json({ items: rows.slice(0, 20).map(row => ({ ...row, details: JSON.parse(row.details || '{}') })), hasMore: rows.length > 20, page })
}))
app.get('/api/tasks', user, asyncRoute((req, res) => { const rows = db.prepare('SELECT * FROM task_runs WHERE account_id=? ORDER BY started_at DESC LIMIT 20').all(req.auth!.accountId) as any[]; res.json({ items: rows.map(r => ({ ...r, log: JSON.parse(r.log || '[]') })), active: activeTaskIds().has(req.auth!.accountId!) }) }))
app.post('/api/tasks/run', user, asyncRoute((req, res) => {
  const accountId = req.auth!.accountId!
  if (activeTaskIds().has(accountId)) return res.status(409).json({ error: '该账号的任务正在执行' })
  void runTasks(accountId, 'manual').catch(error => console.error('manual task failed', error))
  return res.status(202).json({ ok: true, message: '积分任务已进入后台执行' })
}))

app.get('/api/admin/accounts', admin, asyncRoute((_req, res) => res.json({ items: allAccounts().map(publicAccount), demo: upstream.demo })))
app.post('/api/admin/accounts', admin, asyncRoute((req, res) => {
  const body = z.object({ phone: phoneSchema, name: z.string().max(40).optional(), days: z.number().int().min(1).max(3650).default(30), enabled: z.boolean().default(true), autoTasks: z.boolean().default(true), userToken: z.string().optional(), appToken: z.string().optional() }).parse(req.body)
  const row = upsertAccount({ ...body, authUntil: Date.now() + body.days * 86400000 })
  res.json({ account: publicAccount(row) })
}))
app.patch('/api/admin/accounts/:id', admin, asyncRoute((req, res) => {
  const body = z.object({ name: z.string().max(40).optional(), days: z.number().int().min(1).max(3650).optional(), enabled: z.boolean().optional(), autoTasks: z.boolean().optional() }).parse(req.body), row = getAccountById(Number(req.params.id))
  if (!row) return res.status(404).json({ error: '账号不存在' })
  db.prepare('UPDATE accounts SET name=?,auth_until=?,enabled=?,auto_tasks=?,updated_at=? WHERE id=?').run(body.name ?? row.name, body.days ? Date.now() + body.days * 86400000 : row.auth_until, Number(body.enabled ?? !!row.enabled), Number(body.autoTasks ?? !!row.auto_tasks), Date.now(), row.id)
  return res.json({ account: publicAccount(getAccountById(row.id)!) })
}))
app.delete('/api/admin/accounts/:id', admin, asyncRoute((req, res) => { db.prepare('DELETE FROM accounts WHERE id=?').run(Number(req.params.id)); res.json({ ok: true }) }))
app.get('/api/admin/captcha', admin, asyncRoute(async (_req, res) => { const key = randomBytes(8).toString('hex'), image = await upstream.captcha(key); res.json({ key, image: `data:${image.mime};base64,${image.bytes.toString('base64')}` }) }))
app.post('/api/admin/sms', admin, asyncRoute(async (req, res) => {
  const body = z.object({ phone: phoneSchema, graphCode: z.string().min(1), key: z.string().min(1), platform: z.enum(['main', 'app']) }).parse(req.body)
  const response = await upstream.sendSms(body.phone, body.graphCode, body.key, body.platform === 'app')
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || '短信发送失败' })
  return res.json({ ok: true, platform: body.platform, message: response?.msg || '短信已发送' })
}))
app.post('/api/admin/verify', admin, asyncRoute(async (req, res) => {
  const body = z.object({ phone: phoneSchema, smsCode: z.string().min(4), name: z.string().max(40).optional(), days: z.number().int().min(1).max(3650).default(30), platform: z.enum(['main', 'app']) }).parse(req.body)
  const useApp = body.platform === 'app', response = await upstream.login(body.phone, body.smsCode, useApp)
  if (response?.code !== 0) return res.status(502).json({ error: response?.msg || `${useApp ? '用水端' : '积分端'}登录失败` })
  const data = normalizeLoginResponse(response), token = data.token, prior = getAccountByPhone(body.phone)
  if (!token) return res.status(502).json({ error: '登录成功响应缺少令牌' })
  const row = upsertAccount({ phone: body.phone, name: body.name || data.name || prior?.name || '', userToken: useApp ? undefined : token, appToken: useApp ? token : undefined, uid: data.uid || prior?.uid || '', eid: data.eid || prior?.eid || '', authUntil: Date.now() + body.days * 86400000 })
  res.json({ account: publicAccount(row), platform: body.platform })
}))
app.post('/api/admin/accounts/:id/tasks', admin, asyncRoute((req, res) => {
  const accountId = Number(req.params.id)
  if (activeTaskIds().has(accountId)) return res.status(409).json({ error: '该账号的任务正在执行' })
  if (!getAccountById(accountId)) return res.status(404).json({ error: '账号不存在' })
  void runTasks(accountId, 'manual').catch(error => console.error('admin task failed', error))
  return res.status(202).json({ ok: true, message: '积分任务已进入后台执行' })
}))

const client = resolve('dist/client')
app.use('/api', (_req, res) => res.status(404).json({ error: '接口不存在' }))
if (existsSync(client)) { app.use(express.static(client)); app.get('*splat', (_req, res) => res.sendFile(resolve(client, 'index.html'))) }
app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
  const message = error instanceof z.ZodError ? error.issues[0]?.message : error?.message
  console.error(error)
  res.status(error instanceof z.ZodError ? 400 : 500).json({ error: message || '服务器内部错误' })
})

const cronExpression = startScheduler()
app.listen(port, '0.0.0.0', () => console.log(`Life798 web listening on :${port}; task cron=${cronExpression}; demo=${upstream.demo}`))
