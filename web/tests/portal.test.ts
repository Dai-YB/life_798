import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server } from 'node:http'
import { CookieJar } from 'jsdom'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ busy: new Set<string>(), stopped: [] as string[], delayBills: false, holdSettlement: null as (() => Promise<null>) | null }))
vi.mock('../server/upstream.js', async importOriginal => {
  const original = await importOriginal<typeof import('../server/upstream.js')>()
  return { ...original, upstream: { ...original.upstream, demo: false,
    deviceStatus: async (_account: unknown, id: string) => ({ code: 0, data: { device: { status: 1, gene: { status: state.busy.has(id) ? 1 : 99 } } } }),
    setUseScore: async () => ({ code: 0 }),
    startWater: async (_account: unknown, id: string) => { state.busy.add(id); return { code: 0 } },
    stopWater: async (_account: unknown, id: string) => { state.busy.delete(id); state.stopped.push(id); return { code: 0 } },
    bills: async () => { if (state.delayBills) await new Promise(resolve => setTimeout(resolve, 200)); return { code: 0, data: [] } }
  } }
})
vi.mock('../server/sync.js', () => ({ syncAccountSnapshot: async () => ({}), findSettlementForSession: async () => state.holdSettlement ? state.holdSettlement() : null }))

describe('多账号会话与多接水口 HTTP 流程', () => {
  let server: Server, base = '', directory = ''
  const browser = new CookieJar()
  const adminLogin = { username: 'portal-test', password: 'Fixture!Only2026' }
  let database: typeof import('../server/db.js')
  let application: typeof import('../server/index.js')
  let a = 0, b = 0, c = 0
  const firstDevice = '460088696945', secondDevice = '460088696946'
  async function request(path: string, body?: unknown, accountId?: number, jar = browser) {
    const url = base + '/api' + path
    const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', Cookie: jar.getCookieStringSync(url), ...(accountId ? { 'X-Account-Id': String(accountId) } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    for (const value of response.headers.getSetCookie()) jar.setCookieSync(value, url)
    return { status: response.status, data: await response.json() as any }
  }
  const login = (phone: string) => request('/auth/login', { phone, code: 'life798' })
  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'life798-portal-'))
    process.env.DATABASE_PATH = join(directory, 'test.db')
    process.env.MASTER_KEY = 'portal-test-key-0123456789-abcdefgh'
    process.env.DEMO_MODE = 'true'
    process.env.PUBLIC_ORIGIN = ''
    process.env.COOKIE_SECURE = 'false'
    process.env.ADMIN_USERNAME = adminLogin.username
    process.env.ADMIN_PASSWORD = adminLogin.password
    process.env.TASK_SCHEDULER_ENABLED = 'false'
    database = await import('../server/db.js')
    application = await import('../server/index.js')
    for (const [index, phone] of ['13800000001', '13800000002', '13800000003'].entries()) {
      const account = database.upsertAccount({ phone, name: `测试账号 ${index + 1}`, accessCode: 'life798', appToken: `test-token-${index}`, authUntil: Date.now() + 86400000 })
      if (index === 0) a = account.id
      if (index === 1) b = account.id
      if (index === 2) c = account.id
      database.db.prepare('UPDATE accounts SET available_score=?,wallet_balance=?,last_financial_sync=? WHERE id=?').run((index + 1) * 100, index + 1, Date.now(), account.id)
    }
    server = application.app.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('测试服务启动失败')
    base = `http://127.0.0.1:${address.port}`
  })
  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    database.db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  it('登录后台、刷新和退出后保留双账号、选中账号与独立的用户会话', async () => {
    const jar = new CookieJar()
    const send = (path: string, body?: unknown, id?: number) => request(path, body, id, jar)
    for (const phone of ['13800000001', '13800000002']) {
      expect((await send('/auth/login', { phone, code: 'life798' })).status).toBe(200)
    }
    expect((await send('/auth/switch', { accountId: a })).data.account.id).toBe(a)
    const original = jar.getCookieStringSync(base + '/api/auth/me')
    expect((await send('/admin/accounts')).status).toBe(401)
    expect((await send('/auth/admin', adminLogin)).status).toBe(200)
    expect((await send('/auth/me')).data).toMatchObject({ role: 'user', account: { id: a } })
    expect(jar.getCookieStringSync(base + '/api/auth/me')).toBe(original)
    expect((await send('/admin/me')).data.role).toBe('admin')
    expect((await send('/admin/accounts')).status).toBe(200)
    expect((await send('/dashboard', undefined, b)).data.account.id).toBe(b)
    expect((await send('/admin/logout', {})).status).toBe(200)
    expect((await send('/admin/accounts')).status).toBe(401)
    expect(database.db.prepare("SELECT COUNT(*) n FROM sessions WHERE role='admin'").get()).toEqual({ n: 0 })
    const me = (await send('/auth/me')).data
    expect(me.account.id).toBe(a)
    expect(me.accounts.map((item: any) => item.id).sort()).toEqual([a, b])
    expect((await send('/auth/switch', { accountId: b })).data.account.id).toBe(b)
    expect((await send('/auth/logout', { scope: 'all' })).status).toBe(200)
  })
  it('后台超时、重复退出不注销用户，清空用户登录也不注销后台', async () => {
    const jar = new CookieJar()
    const send = (path: string, body?: unknown) => request(path, body, undefined, jar)
    expect((await send('/auth/admin', adminLogin)).status).toBe(200)
    expect((await send('/auth/me')).status).toBe(401)
    expect((await send('/auth/login', { phone: '13800000001', code: 'life798' })).status).toBe(200)
    expect((await send('/admin/me')).status).toBe(200)
    database.db.prepare("UPDATE sessions SET created_at=? WHERE role='admin'").run(Date.now() - 13 * 3600000)
    expect((await send('/admin/me')).status).toBe(401)
    expect((await send('/admin/logout', {})).status).toBe(200)
    expect((await send('/auth/me')).data.account.id).toBe(a)
    expect((await send('/auth/admin', adminLogin)).status).toBe(200)
    expect((await send('/auth/logout', { scope: 'all' })).status).toBe(200)
    expect((await send('/auth/me')).status).toBe(401)
    expect((await send('/admin/accounts')).status).toBe(200)
    expect((await send('/admin/logout', {})).status).toBe(200)
  })
  it('追加登录保留旧账号并且按请求账号读取积分和钱包', async () => {
    expect((await login('13800000001')).status).toBe(200)
    const originalCookie = browser.getCookieStringSync(base)
    const second = await login('13800000002')
    expect(browser.getCookieStringSync(base)).toBe(originalCookie)
    expect(second.data.accounts.map((item: any) => item.id).sort()).toEqual([a, b])
    expect((await request('/dashboard', undefined, a)).data.account).toMatchObject({ id: a, availableScore: 100, walletBalance: 1 })
    expect((await request('/dashboard', undefined, b)).data.account).toMatchObject({ id: b, availableScore: 200, walletBalance: 2 })
    expect((await request('/dashboard', undefined, c)).status).toBe(401)
    expect((await request('/auth/switch', { accountId: c }, a)).status).toBe(403)
    expect((await request('/auth/switch', { accountId: a }, b)).data.account.id).toBe(a)
    expect((await request('/auth/me')).data.account.id).toBe(a)
  })
  it('退出当前账号只撤销该账号，旧请求不能落到剩余账号', async () => {
    const result = await request('/auth/logout', { scope: 'current', accountId: a })
    expect(result.data.account.id).toBe(b)
    expect((await request('/dashboard', undefined, a)).status).toBe(401)
    expect((await request('/dashboard', undefined, b)).status).toBe(200)
    await login('13800000001')
  })
  it('口令变化仅让对应账号失效，其他账号仍可操作', async () => {
    const { hashAccessCode } = await import('../server/crypto.js')
    database.db.prepare('UPDATE accounts SET access_code_hash=? WHERE id=?').run(hashAccessCode('Updated!Code2026'), a)
    expect((await request('/dashboard', undefined, a)).status).toBe(401)
    expect((await request('/dashboard', undefined, b)).status).toBe(200)
    expect((await request('/auth/login', { phone: '13800000001', code: 'Updated!Code2026' })).status).toBe(200)
  })
  it('同一账号同时启动两个接水口，跨账号不能接管运行设备', async () => {
    for (const deviceId of [firstDevice, secondDevice]) expect((await request('/devices', { raw: deviceId }, a)).status).toBe(200)
    await request('/devices', { raw: firstDevice }, b)
    const results = await Promise.all([firstDevice, secondDevice].map(deviceId => request('/water/start', { deviceId }, a)))
    expect(results.map(result => result.status)).toEqual([200, 200])
    expect((await request('/dashboard', undefined, a)).data.runningSessions).toHaveLength(2)
    expect((await request('/water/start', { deviceId: firstDevice }, a)).status).toBe(409)
    expect((await request('/water/start', { deviceId: firstDevice }, b)).status).toBe(409)
  })
  it('停止只作用于指定作业，账单待核验不阻止同设备立即重启', async () => {
    const dashboard = (await request('/dashboard', undefined, a)).data
    const first = dashboard.runningSessions.find((session: any) => session.device_id === firstDevice)
    expect((await request('/water/stop', { deviceId: firstDevice, sessionId: first.id }, b)).status).toBe(404)
    expect((await request('/water/stop', { deviceId: firstDevice, sessionId: first.id }, a)).status).toBe(202)
    await application.reconcileWaterSession(first.id)
    expect(state.stopped).toEqual([firstDevice])
    expect(state.busy.has(secondDevice)).toBe(true)
    expect(database.db.prepare('SELECT status FROM water_sessions WHERE id=?').get(first.id)).toEqual({ status: 'settlement_pending' })
    expect((await request('/dashboard', undefined, a)).data.runningSessions).toHaveLength(1)
    let releaseSettlement!: (value: null) => void
    state.holdSettlement = () => new Promise(resolve => { releaseSettlement = resolve })
    const settlement = application.reconcileWaterSession(first.id)
    const restart = await request('/water/start', { deviceId: firstDevice }, a)
    expect(restart.status).toBe(200)
    expect(restart.data.sessionId).not.toBe(first.id)
    releaseSettlement(null)
    await settlement
    state.holdSettlement = null
    expect((await request('/water/stop', { deviceId: firstDevice, sessionId: first.id }, a)).status).toBe(200)
    expect(state.stopped).toEqual([firstDevice])
    expect(state.busy.has(firstDevice)).toBe(true)
  })
  it('账号授权到期仍可停止自己的接水口，但不能启动新作业', async () => {
    database.db.prepare('UPDATE accounts SET auth_until=? WHERE id=?').run(Date.now() - 1, a)
    const dashboard = await request('/dashboard', undefined, a)
    expect(dashboard.status).toBe(200)
    const session = dashboard.data.runningSessions.find((item: any) => item.device_id === secondDevice)
    expect((await request('/water/start', { deviceId: secondDevice }, a)).status).toBe(403)
    expect((await request('/water/stop', { deviceId: secondDevice, sessionId: session.id }, a)).status).toBe(202)
    database.db.prepare('UPDATE accounts SET auth_until=? WHERE id=?').run(Date.now() + 86400000, a)
  })
  it('退出前检查本机所有相关账号，二次确认仅撤销登录、不自动停水', async () => {
    expect((await request('/auth/switch', { accountId: b }, a)).status).toBe(200)
    const stopCount = state.stopped.length
    const warning = await request('/auth/logout', { scope: 'all', accountId: b })
    expect(warning).toMatchObject({ status: 409, data: { code: 'WATER_LOGOUT_CONFIRM', error: expect.stringContaining('138****0001') } })
    expect(warning.data.error).not.toContain('13800000001')
    expect((await request('/auth/logout', { scope: 'current', accountId: a })).status).toBe(409)
    expect((await request('/dashboard', undefined, a)).status).toBe(200)
    expect((await request('/dashboard', undefined, b)).status).toBe(200)
    expect((await request('/auth/logout', { scope: 'all', confirmRunning: true })).data.accounts).toEqual([])
    expect(state.stopped).toHaveLength(stopCount)
    expect(state.busy.has(firstDevice)).toBe(true)
    expect((await request('/dashboard', undefined, a)).status).toBe(401)
    expect((await request('/dashboard', undefined, b)).status).toBe(401)
  })
})
