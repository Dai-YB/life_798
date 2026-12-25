import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CookieJar } from 'jsdom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Model two browsers behind the same HTTPS site, not two origins sharing cookies.
// Only local HTTP uses native fetch. All upstream calls hit this in-memory fixture.
describe('后台电脑与前台手机：独立会话、统一上游登录和作业互斥', () => {
  const http = globalThis.fetch
  const origin = 'https://portal.invalid'
  const operator = { username: 'session-operator', password: 'Offline!Fixture2026' }
  const directory = mkdtempSync(join(tmpdir(), 'life798-browser-isolation-'))
  const deviceId = '460088696945'
  const calls: { path: string; authorization: string | null }[] = []
  const unexpected: string[] = []
  const traffic = (path: string) => calls.filter(call => call.path === path)
  let server: Server, base: string, desktop: CookieJar, phone: CookieJar
  let storage: typeof import('../server/db.js')
  let application: typeof import('../server/index.js')
  let held: { path: string; wait: Promise<void>; release: () => void } | undefined
  let enableMissions = false

  function hold(path: string) {
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    held = { path, wait, release }
    return release
  }

  async function request(jar: CookieJar, path: string, body?: object, accountId?: number, method = body ? 'POST' : 'GET') {
    const route = `/api${path}`
    const result = await http(base + route, {
      method, redirect: 'manual', body: JSON.stringify(body),
      headers: {
        Origin: origin, 'Content-Type': 'application/json', Cookie: jar.getCookieStringSync(origin + route),
        'X-Forwarded-For': jar === desktop ? '192.0.2.1' : '198.51.100.2',
        ...(accountId === undefined ? {} : { 'X-Account-Id': String(accountId) })
      }
    })
    for (const cookie of result.headers.getSetCookie()) jar.setCookieSync(cookie, origin + route)
    return { status: result.status, data: await result.json() as any }
  }

  const admin = (path: string, body?: object) => request(desktop, `/admin${path}`, body)
  const login = (number: string) => request(phone, '/auth/login', { phone: number, code: 'life798' })
  const start = (id: number) => request(phone, '/water/start', { deviceId }, id)
  const register = async (id: number) => expect((await request(phone, '/devices', { raw: deviceId }, id)).status).toBe(200)
  const challenge = async (number: string) => {
    const { data: { key } } = await admin('/captcha')
    const body = { phone: number, platform: 'unified', graphCode: 'ABCD', key }
    const sent = await admin('/sms', body)
    expect(sent.status).toBe(200)
    return { phone: number, platform: body.platform, challengeId: sent.data.challengeId, smsCode: '123456' }
  }
  const verify = async (number: string) => {
    const response = await admin('/verify', await challenge(number))
    expect(response).toMatchObject({ status: 200, data: { account: { appLoginState: 'valid', userLoginState: 'valid' } } })
    return response.data.account.id as number
  }

  beforeAll(async () => {
    for (const [key, value] of Object.entries({
      DATABASE_PATH: join(directory, 'local.db'), DOTENV_CONFIG_PATH: join(directory, 'unused.env'),
      MASTER_KEY: 'offline-session-isolation-2026-abcdef', ADMIN_USERNAME: operator.username, ADMIN_PASSWORD: operator.password,
      DEMO_MODE: 'false', API_GATEWAY: 'https://offline.invalid', UPSTREAM_PROTOCOL: 'latest', PUBLIC_ORIGIN: origin,
      COOKIE_SECURE: 'true', TRUST_PROXY: '1', TASK_SCHEDULER_ENABLED: 'false', NODE_ENV: 'test'
    })) vi.stubEnv(key, value)
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const { origin: host, pathname: path } = new URL(input)
      if (host !== 'https://offline.invalid') { unexpected.push(host); throw new Error('禁止连接真实上游') }
      calls.push({ path, authorization: new Headers(init.headers).get('Authorization') })
      if (held?.path === path) await held.wait
      const ok = (data: unknown = {}) => Response.json({ code: 0, data })
      switch (path) {
        case '/captcha/': return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } })
        case '/acc/login/code': return ok()
        case '/acc/login': return ok({ al: { token: `fixture-app-${traffic(path).length}`, uid: 'fixture-uid' } })
        case '/acc/wallet/owner': return ok({ aw: { total: 2 } })
        case '/bill/lst-owner': case '/acc/score/score-lst': return ok([])
        case '/acc/score/acc-score': return ok({ validScore: 150 })
        case '/acc/score/mission-lst': return ok({ missions: enableMissions ? [{ refId: 'TASK', score: 10, limit: 3 }] : [], accScoreRsp: { validScore: 150, limits: [] } })
        case '/acc/score/score-send': return ok()
        case '/acc/view-info': return ok({ id: 'fixture-uid' })
        case '/ui/app/dev/status': return ok({ device: { status: 1, gene: { status: 99 } } })
        case '/acc/upt': return ok({ useScore: 1 })
        case '/dev/start': case '/dev/end': return ok()
        default: unexpected.push(path); throw new Error('未预期的上游请求')
      }
    })
    storage = await import('../server/db.js')
    application = await import('../server/index.js')
    server = application.app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('无法启动回环测试服务')
    base = `http://127.0.0.1:${address.port}`
  })

  beforeEach(async () => {
    desktop = new CookieJar(); phone = new CookieJar()
    enableMissions = false
    calls.length = 0; unexpected.length = 0
    expect((await request(desktop, '/auth/admin', operator)).status).toBe(200)
    expect(calls).toHaveLength(0)
  })
  afterEach(() => {
    held?.release(); held = undefined
    vi.useRealTimers()
    expect(unexpected).toEqual([])
  })
  afterAll(async () => {
    if (server) {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
    storage?.db.close()
    vi.unstubAllGlobals(); vi.unstubAllEnvs()
    rmSync(directory, { recursive: true, force: true })
  })

  it('电脑短信登录后，手机口令登录、切换、退出均不重新登录上游，前后台互不注销', async () => {
    const a = await verify('13800000101'), b = await verify('13800000102')
    const original = storage.getAccountById(a)!
    expect(original.user_token).toBe('')
    expect(original.app_token).not.toBe('')
    expect(traffic('/acc/login')).toHaveLength(2)
    const count = calls.length
    const adminCookies = desktop.getCookiesSync(`${origin}/api/admin/me`)
    expect(adminCookies).toMatchObject([{ key: 'life798_admin_session', path: '/api/admin', secure: true, httpOnly: true }])
    expect(desktop.getCookieStringSync(`${origin}/api/auth/me`)).toBe('')
    expect((await request(desktop, '/auth/me')).status).toBe(401)
    expect((await login(original.phone)).data.account.id).toBe(a)
    expect(phone.getCookiesSync(`${origin}/api/auth/me`)).toMatchObject([{ key: 'life798_session', path: '/', secure: true, httpOnly: true }])
    expect((await request(phone, '/admin/me')).status).toBe(401)
    expect((await request(phone, `/admin/accounts/${a}/tasks`, {})).status).toBe(401)
    expect((await login('13800000102')).data.account.id).toBe(b)
    expect((await request(phone, '/auth/switch', { accountId: a }, b)).data.account.id).toBe(a)
    expect((await request(phone, '/auth/logout', { scope: 'current', accountId: b })).data.account.id).toBe(a)
    expect((await request(phone, '/auth/me', undefined, b)).status).toBe(401)
    expect((await admin('/me')).status).toBe(200)
    expect(desktop.getCookiesSync(`${origin}/api/admin/me`)[0].value).toBe(adminCookies[0].value)
    expect((await admin('/logout', {})).status).toBe(200)
    expect((await admin('/me')).status).toBe(401)
    expect((await request(phone, '/auth/me')).data.account.id).toBe(a)
    expect((await request(desktop, '/auth/admin', operator)).status).toBe(200)
    expect((await request(phone, '/auth/me')).data.account.id).toBe(a)
    expect((await request(phone, '/auth/logout', { scope: 'all' })).status).toBe(200)
    expect((await request(phone, '/auth/me')).status).toBe(401)
    expect((await admin('/me')).status).toBe(200)
    expect(calls).toHaveLength(count)
    expect(storage.getAccountById(a)).toMatchObject({ app_token: original.app_token, user_token: original.user_token, uid: original.uid })
  })

  it('后台轮换期间禁止同账号取水和任务；成功后前台原会话继续使用新登录', async () => {
    const number = '13800000103', id = await verify(number)
    const old = storage.getAccountById(id)!
    expect((await login(number)).status).toBe(200)
    await register(id)
    const browserSession = phone.getCookieStringSync(`${origin}/api/auth/me`)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000)
    const proof = await challenge(number)
    const release = hold('/acc/login')
    const rotation = admin('/verify', proof)
    try {
      await vi.waitFor(() => expect(traffic('/acc/login')).toHaveLength(2))
      expect((await start(id)).status).toBe(409)
      expect((await admin(`/accounts/${id}/tasks`, {})).status).toBe(409)
      expect((await request(phone, '/auth/me')).data.account.id).toBe(id)
      expect(traffic('/dev/start')).toHaveLength(0)
      expect(traffic('/acc/score/mission-lst')).toHaveLength(0)
    } finally { release() }
    expect((await rotation).status).toBe(200)
    expect(storage.getAccountById(id)!.app_token).not.toBe(old.app_token)
    expect(storage.getAccountById(id)!.access_code_hash).toBe(old.access_code_hash)
    expect(phone.getCookieStringSync(`${origin}/api/auth/me`)).toBe(browserSession)
    expect((await request(phone, '/account/sync', {}, id)).status).toBe(200)
    expect(traffic('/acc/wallet/owner').at(-1)?.authorization).toBe('fixture-app-2')
    expect(traffic('/acc/score/acc-score').at(-1)?.authorization).toBe('fixture-app-2')
    expect(traffic('/acc/login')).toHaveLength(2)
    expect((await admin('/me')).status).toBe(200)
  })

  it('取水中后台不能轮换、停用、重置、兑换或跑任务；切换账号不改变停水归属', async () => {
    const number = '13800000104', a = await verify(number), b = await verify('13800000105')
    expect((await login(number)).status).toBe(200)
    await register(a)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000)
    const proof = await challenge(number)
    const running = await start(a)
    expect(running.status).toBe(200)
    const stop = { deviceId, sessionId: running.data.sessionId }
    const path = `/accounts/${a}`
    expect((await admin(`${path}/tasks`, {})).status).toBe(409)
    expect((await admin(`${path}/reset-access-code`, {})).status).toBe(409)
    expect((await request(desktop, `/admin${path}`, { enabled: false }, undefined, 'PATCH')).status).toBe(409)
    expect((await admin(`${path}/score-exchange`, { score: 100, confirmNew: true, requestId: 'session-test-exchange' })).status).toBe(409)
    expect((await admin('/verify', proof)).status).toBe(409)
    expect((await admin('/sms', { phone: number, platform: 'unified', key: 'testfixture', graphCode: 'ABCD' })).status).toBe(409)
    expect(traffic('/acc/login')).toHaveLength(2)
    expect(traffic('/acc/login/code')).toHaveLength(3)
    expect(traffic('/acc/score/mission-lst')).toHaveLength(0)
    expect(traffic('/acc/score/score-use')).toHaveLength(0)
    expect((await request(desktop, '/water/stop', stop, a)).status).toBe(401)
    expect((await login('13800000105')).data.account.id).toBe(b)
    expect((await request(phone, '/water/stop', stop, b)).status).toBe(404)
    expect(traffic('/dev/end')).toHaveLength(0)
    expect((await admin('/logout', {})).status).toBe(200)
    expect((await request(phone, '/auth/switch', { accountId: a }, b)).data.account.activeWaterCount).toBe(1)
    expect((await request(phone, '/water/stop', stop, a)).status).toBe(202)
    await application.reconcileWaterSession(stop.sessionId)
    expect(traffic('/dev/start')).toMatchObject([{ authorization: 'fixture-app-1' }])
    expect(traffic('/dev/end')).toMatchObject([{ authorization: 'fixture-app-1' }])
    expect((await request(desktop, '/auth/admin', operator)).status).toBe(200)
    expect(storage.db.prepare('SELECT status FROM water_sessions WHERE id=?').pluck().get(stop.sessionId)).toBe('settlement_pending')
    expect((await admin(`${path}/tasks`, {})).status).toBe(409)
  })

  it('正在读取积分任务时同账号无法启动取水或重登，但前台口令登录不受影响', async () => {
    const number = '13800000106', id = await verify(number)
    const release = hold('/acc/score/mission-lst')
    try {
      expect((await admin(`/accounts/${id}/tasks`, {})).status).toBe(202)
      await vi.waitFor(() => expect(traffic('/acc/score/mission-lst')).toHaveLength(1))
      expect((await login(number)).status).toBe(200)
      await register(id)
      expect(await start(id)).toMatchObject({ status: 409, data: { error: expect.stringContaining('积分任务') } })
      expect((await admin('/sms', { phone: number, platform: 'unified', key: 'testfixture', graphCode: 'ABCD' })).status).toBe(409)
      expect(traffic('/acc/login')).toHaveLength(1)
      expect(traffic('/dev/start')).toHaveLength(0)
    } finally { release() }
    await vi.waitFor(() => expect(storage.db.prepare('SELECT status FROM task_runs WHERE account_id=?').pluck().get(id)).toBe('success'))
    expect((await request(phone, '/auth/me')).data.account.id).toBe(id)
    expect((await admin('/me')).status).toBe(200)
  })

  it('手机主动申请取水优先：等已发请求完成，取消后续领取，不代用户启动或支付', async () => {
    const number = '13800000107', id = await verify(number), other = await verify('13800000108')
    enableMissions = true
    const release = hold('/acc/score/score-send')
    let runId = 0
    try {
      expect((await admin(`/accounts/${id}/tasks`, {})).status).toBe(202)
      await vi.waitFor(() => expect(traffic('/acc/score/score-send')).toHaveLength(1))
      expect((await login(number)).status).toBe(200)
      await register(id)
      const blocked = await start(id)
      expect(blocked).toMatchObject({ status: 409, data: { code: 'SCORE_TASK_ACTIVE' } })
      runId = blocked.data.runId
      expect((await login('13800000108')).status).toBe(200)
      await register(other)
      const pause = (account?: number) => request(phone, '/water/pause-tasks', { deviceId, runId }, account)
      expect((await pause()).status).toBe(403)
      expect((await pause(other)).status).toBe(409)
      expect(storage.db.prepare('SELECT pause_requested FROM task_runs WHERE id=?').pluck().get(runId)).toBe(0)
      expect((await pause(id)).status).toBe(202)
      expect((await request(phone, '/dashboard', undefined, id)).data.pausingTasks).toBe(true)
      expect((await start(id)).status).toBe(409)
      expect(storage.db.prepare('SELECT status,pause_requested,gained FROM task_runs WHERE id=?').get(runId)).toEqual({ status: 'running', pause_requested: 1, gained: 0 })
    } finally { release() }
    await vi.waitFor(() => expect(storage.db.prepare('SELECT status FROM task_runs WHERE id=?').pluck().get(runId)).toBe('paused'))
    expect((await request(phone, '/dashboard', undefined, id)).data.pausingTasks).toBe(false)
    const items = (await admin('/tasks')).data.items
    expect(items.find((r: any) => r.id === runId)).toMatchObject({ canVerify: 1, gained: 0 })
    expect(JSON.stringify(items)).not.toContain('fixture-app')
    expect((await admin(`/tasks/${runId}/retry`, {})).status).toBe(202)
    await vi.waitFor(() => expect(storage.db.prepare('SELECT status FROM task_runs WHERE id=?').pluck().get(runId)).toBe('pending'))
    expect(traffic('/acc/score/score-send')).toHaveLength(1)
    expect(traffic('/dev/start')).toHaveLength(0)
    expect(traffic('/acc/upt')).toHaveLength(0)
    expect((await start(id)).status).toBe(200)
    expect(traffic('/dev/start')).toHaveLength(1)
    expect((await admin(`/tasks/${runId}/retry`, {})).status).toBe(409)
    expect(traffic('/acc/login')).toHaveLength(2)
  })
})
