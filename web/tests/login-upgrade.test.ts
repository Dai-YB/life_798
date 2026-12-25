import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Run real login, snapshot and SQLite code. Only the remote service is stubbed.
describe('升级后的单次登录与独立核验', () => {
  const http = globalThis.fetch
  const directory = mkdtempSync(join(tmpdir(), 'life798-upgrade-'))
  const admin = { username: 'upgrade-fixture', password: 'Local!Test2026' }
  const calls: string[] = []
  let base: string, server: Server, cookie = ''
  let database: typeof import('../server/db.js')
  let refuseAt = ''
  let service: (path: string, token: string) => Response | Promise<Response> | undefined
  const inspected: string[] = []
  async function request(path: string, body?: object) {
    const response = await http(`${base}/api${path}`, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Cookie: cookie }
    })
    const incoming = response.headers.get('set-cookie')
    if (incoming) cookie = incoming.split(';')[0]
    return { status: response.status, body: await response.json() as any }
  }
  async function sms(phone: string, platform = 'unified') {
    const captcha = await request('/admin/captcha')
    expect(captcha.body).toMatchObject({ loginVersion: '3.1.11', image: expect.stringMatching(/^data:image\/png;base64,/) })
    return request('/admin/sms', { phone, platform, key: captcha.body.key, graphCode: 'ABCD' })
  }
  async function verify(phone: string, smsCode = '222222') {
    const sent = await sms(phone)
    expect(sent.status).toBe(200)
    return request('/admin/verify', { phone, platform: 'unified', smsCode, challengeId: sent.body.challengeId })
  }
  beforeAll(async () => {
    for (const [key, value] of Object.entries({
      DATABASE_PATH: join(directory, 'test.db'), DOTENV_CONFIG_PATH: join(directory, 'unused.env'),
      DEMO_MODE: 'false', API_GATEWAY: 'https://upgrade.invalid/api/v1', PUBLIC_ORIGIN: 'https://portal.invalid',
      UPSTREAM_VERSION: '3.1.9', UPSTREAM_PROTOCOL: 'latest', API_CID: 'old-fixture', SIGN_SALT: 'old-fixture',
      ADMIN_USERNAME: admin.username, ADMIN_PASSWORD: admin.password, COOKIE_SECURE: 'true',
      MASTER_KEY: 'upgrade-test-key-0123456789-abcdefgh', TASK_SCHEDULER_ENABLED: 'false'
    })) vi.stubEnv(key, value)
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const url = new URL(input), headers = new Headers(init.headers)
      if (url.origin !== 'https://upgrade.invalid') throw new Error('禁止外部网络请求')
      const path = url.pathname.slice('/api/v1'.length)
      calls.push(path)
      if (headers.get('VersionCode') !== '3.1.11' || headers.get('ApplicationType') !== '1,1' ||
          headers.get('User-Agent') !== 'Android_ilife798_3.1.11') return new Response('', { status: 426 })
      if (path === refuseAt) return Response.json({ code: -1, msg: '当前版本太低，请升级至最新版' })
      if (path === '/captcha/') return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' }, status: refuseAt === 'limited' ? 202 : 200 })
      if (path === '/acc/login/code') return Response.json({ code: '0' })
      const token = headers.get('Authorization') || ''
      if (token) inspected.push(token)
      const result = service(path, token)
      if (result) return result
      if (path === '/acc/wallet/owner') return Response.json({ code: 0, data: { aw: { total: 3.5 } } })
      if (path === '/bill/lst-owner' || path === '/acc/score/score-lst') return Response.json({ code: 0, data: [] })
      if (path === '/acc/score/acc-score') return Response.json({ code: 0, data: { validScore: 500 } })
      if (path !== '/acc/login') throw new Error(`未预期的上游路径: ${path}`)
      const { authCode } = JSON.parse(String(init.body))
      return Response.json({ code: '0', data: { al: { uid: 'fixture-uid', token: `test-only-${authCode}` } } })
    })
    database = await import('../server/db.js')
    const { app } = await import('../server/index.js')
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('本地启动失败')
    base = `http://127.0.0.1:${address.port}`
    expect((await request('/auth/admin', admin)).status).toBe(200)
  })
  beforeEach(() => { calls.length = 0; inspected.length = 0; refuseAt = ''; service = () => undefined })
  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()))
    database?.db.close()
    vi.unstubAllGlobals(); vi.unstubAllEnvs()
    rmSync(directory, { recursive: true, force: true })
  })

  it('只发一次短信、只建立一次上游登录，分别确认用水和积分；重放不能轮换凭据', async () => {
    expect((await request('/health')).body).toMatchObject({ demo: false, loginVersion: '3.1.11', webVersion: '1.1.2' })
    const phone = '13800000011'
    const sent = await sms(phone)
    const body = { phone, platform: 'unified', smsCode: '222222', challengeId: sent.body.challengeId }
    const verified = await request('/admin/verify', body)
    expect(verified).toMatchObject({ status: 200, body: { account: { appLoginState: 'valid', userLoginState: 'valid' } } })
    expect(JSON.stringify(verified.body)).not.toContain('test-only-')
    expect((await request('/admin/verify', body)).status).toBe(409)
    expect(calls).toEqual(['/captcha/', '/acc/login/code', '/acc/login', '/acc/wallet/owner', '/bill/lst-owner', '/acc/score/score-lst', '/acc/score/acc-score'])
    expect(new Set(inspected)).toEqual(new Set(['test-only-222222']))
    expect(database.accountSecret(database.getAccountByPhone(phone)!)).toMatchObject({ userToken: '', appToken: 'test-only-222222' })
    expect((await sms(phone)).status).toBe(429)
    expect(calls.filter(path => path === '/acc/login/code')).toHaveLength(1)
  })

  it.each(['main', 'app'])('旧页面 %s 不能再触发另一轮短信或登录', async platform => {
    const phone = '13800000015'
    expect(await sms(phone, platform)).toMatchObject({ status: 409, body: { code: 'LOGIN_FLOW_UPDATED' } })
    expect((await request('/admin/verify', { phone, platform, smsCode: '222222', challengeId: 'a'.repeat(32) })).status).toBe(409)
    expect(calls).toEqual(['/captcha/'])
  })

  it('已有双凭据账号只在验证成功后换成一个登录，不影响别名、口令、授权和已保存的设备', async () => {
    const phone = '13800000016'
    const old = database.upsertAccount({ phone, name: '原别名', accessCode: 'fixture-local', appToken: 'old-app', userToken: 'old-points', authUntil: Date.now()+86400000 })
    database.db.prepare('INSERT INTO devices(account_id,device_id,created_at) VALUES(?,?,?)').run(old.id,'device-123',Date.now())
    service = (_path, token) => token.startsWith('old-') ? Response.json({ code: -99 }) : undefined
    expect(await verify(phone)).toMatchObject({ status: 200, body: { account: { appLoginState: 'valid', userLoginState: 'valid' } } })
    expect(database.getAccountById(old.id)).toMatchObject({ phone, name: old.name, access_code_hash: old.access_code_hash, auth_until: old.auth_until, user_token: '' })
    expect(database.db.prepare('SELECT device_id FROM devices WHERE account_id=?').pluck().get(old.id)).toBe('device-123')
    expect(inspected.some(token => token.startsWith('old-'))).toBe(false)
  })

  it.each([
    ['13800000017', '/acc/score/acc-score', 'valid', 'expired'],
    ['13800000018', '/acc/score/score-lst', 'valid', 'expired'],
    ['13800000019', '/acc/wallet/owner', 'expired', 'valid']
  ])('%s 单项接口 %s 拒绝时不污染另一项，核验可恢复而不轮换登录', async (phone, rejected, appLoginState, userLoginState) => {
    service = path => path === rejected ? Response.json({ code: '-99' }) : undefined
    const verified = await verify(phone)
    expect(verified.body.account).toMatchObject({ appLoginState, userLoginState })
    const { id } = verified.body.account
    const before = database.getAccountById(id)!.app_token
    service = () => undefined; calls.length = 0
    expect((await request(`/admin/accounts/${id}/login-check`, {})).body.complete).toBe(true)
    expect((await request(`/admin/accounts/${id}/login-check`, {})).status).toBe(429)
    expect(calls.sort()).toEqual(['/acc/score/acc-score','/acc/wallet/owner'])
    expect(database.getAccountById(id)!.app_token).toBe(before)
    expect(database.publicAccount(database.getAccountById(id)!)).toMatchObject({ appLoginState: 'valid', userLoginState: 'valid' })
  })

  it('旧积分登录失效但 App 仍能读取积分时显示有效，不再让旧登录反复参与同步', async () => {
    const old = database.upsertAccount({ phone:'13800000020', appToken:'working-app', userToken:'old-points', authUntil:Date.now()+86400000 })
    service = (_path, token) => token === 'old-points' ? Response.json({code:-99}) : undefined
    const { syncAccountSnapshot } = await import('../server/sync.js')
    await syncAccountSnapshot(old.id)
    const row = database.getAccountById(old.id)!
    expect(row).toMatchObject({ app_login_valid:1, app_score_valid:1, user_login_valid:0, user_token:old.user_token })
    expect(database.publicAccount(row)).toMatchObject({ appLoginState:'valid', userLoginState:'valid' })
    inspected.length=0
    await syncAccountSnapshot(old.id)
    expect(inspected).not.toContain('old-points')
  })

  it('旧积分凭据不会被提升为用水登录，核验不请求钱包或设备', async () => {
    const old = database.upsertAccount({ phone:'13800000021', userToken:'points-only', authUntil:Date.now()+86400000 })
    await request(`/admin/accounts/${old.id}/login-check`, {})
    const { upstream } = await import('../server/upstream.js')
    await expect(upstream.master(database.accountSecret(old))).rejects.toThrow('用水登录')
    expect(calls).toEqual(['/acc/score/acc-score'])
    expect(database.publicAccount(database.getAccountById(old.id)!)).toMatchObject({ appLoginState:'missing', userLoginState:'valid' })
  })

  it('历史账号两份密文对应同一登录时只查询一次，失效也不会被另一份旧状态掩盖', async () => {
    const old = database.upsertAccount({ phone: '13800000025', appToken: 'same-session', userToken: 'same-session', authUntil: Date.now()+86400000 })
    expect(old.app_token).not.toBe(old.user_token)
    service = path => path === '/acc/score/acc-score' ? Response.json({ code: -99 }) : undefined
    await request(`/admin/accounts/${old.id}/login-check`, {})
    expect(calls.filter(path => path === '/acc/score/acc-score')).toHaveLength(1)
    expect(database.publicAccount(database.getAccountById(old.id)!)).toMatchObject({ appLoginState: 'valid', userLoginState: 'expired' })
  })

  it('有取水作业时在发送短信前阻止轮换，不能打断旧登录', async () => {
    const old = database.upsertAccount({ phone: '13800000026', appToken: 'water-session', authUntil: Date.now()+86400000 })
    database.db.prepare("INSERT INTO water_sessions(account_id,device_id,status,started_at) VALUES(?,?,'running',?)").run(old.id,'device-456',Date.now())
    expect((await sms(old.phone)).status).toBe(409)
    expect(calls).toEqual(['/captcha/'])
    expect(database.getAccountById(old.id)!.app_token).toBe(old.app_token)
  })

  it('钱包与积分各有独立时序，旧请求不得覆盖新一轮核验，也不能跨凭据写入', () => {
    const phone = '13800000022', authUntil = Date.now()+86400000
    const old = database.upsertAccount({ phone, appToken:'prior', authUntil })
    const t = Date.now()+10
    database.setLoginValidity(old.id, 'app', true, t+2, old.app_token)
    database.setLoginValidity(old.id, 'appScore', false, t+1, old.app_token)
    database.setLoginValidity(old.id, 'appScore', true, t, old.app_token)
    expect(database.getAccountById(old.id)).toMatchObject({ app_login_valid:1, app_score_valid:0, last_auth_check:t+2 })
    database.upsertAccount({ phone, appToken:'current', authUntil })
    database.setLoginValidity(old.id, 'app', false, t+3, old.app_token)
    database.setLoginValidity(old.id, 'appScore', false, t+3, old.app_token)
    expect(database.getAccountById(old.id)).toMatchObject({ app_login_valid:1, app_score_valid:null })
  })

  it('旧同步仍在等待时，新登录启动自己的同步；旧返回 -99 不能污染新登录', async () => {
    const phone = '13800000023'
    const old = database.upsertAccount({ phone, appToken:'slow-old', authUntil:Date.now()+86400000 })
    const { syncAccountSnapshot } = await import('../server/sync.js')
    let release!: () => void
    const waiting = new Promise<void>(resolve=>{ release=resolve })
    service = (_path, token) => token === 'slow-old' ? waiting.then(()=>Response.json({code:-99})) : undefined
    const pending = syncAccountSnapshot(old.id)
    try {
      expect((await verify(phone)).body.account).toMatchObject({ appLoginState:'valid', userLoginState:'valid' })
    } finally { release(); await pending }
    expect(database.getAccountById(old.id)).toMatchObject({ app_login_valid:1, app_score_valid:1 })
  })

  it('登录超时或状态核验受限时不替换或误判原登录', async () => {
    const phone = '13800000024'
    const old = database.upsertAccount({ phone, appToken:'app-current', userToken:'points-current', authUntil:Date.now()+86400000 })
    service = path => {
      if(path==='/acc/login' || path==='/acc/wallet/owner') throw new Error('timeout')
      return new Response('',{status:429})
    }
    expect((await verify(phone)).status).toBe(502)
    expect((await request(`/admin/accounts/${old.id}/login-check`,{})).body.complete).toBe(false)
    expect(database.getAccountById(old.id)).toMatchObject({ app_login_valid:1, user_login_valid:1, app_token:old.app_token, user_token:old.user_token })
  })

  it('图形验证码 HTTP 202 即使带图片也不能继续发送短信', async () => {
    refuseAt = 'limited'
    expect(await request('/admin/captcha')).toMatchObject({ status: 429, body: { code: 'UPSTREAM_LOGIN_LIMITED' } })
    expect(calls).toEqual(['/captcha/'])
  })

  it.each(['/captcha/', '/acc/login/code', '/acc/login'])('在 %s 要求升级时明确提示阶段，不覆盖已有登录', async path => {
    const phone = path === '/captcha/' ? '13800000012' : path === '/acc/login/code' ? '13800000013' : '13800000014'
    const account = database.upsertAccount({ phone, appToken: 'old-test-token', authUntil: Date.now() + 86400000 })
    database.setLoginValidity(account.id, 'app', true, Date.now(), account.app_token)
    refuseAt = path
    const sent = path === '/captcha/' ? await request('/admin/captcha') : await sms(phone)
    const result = path === '/acc/login' ? await request('/admin/verify', { phone, platform: 'unified', smsCode: '222222', challengeId: sent.body.challengeId }) : sent
    expect(result).toMatchObject({ status: 502, body: { code: 'UPSTREAM_VERSION_REJECTED', error: expect.stringContaining('3.1.11') } })
    expect(calls.at(-1)).toBe(path)
    expect(database.accountSecret(database.getAccountByPhone(phone)!)).toMatchObject({ appToken: 'old-test-token', app_login_valid: 1 })
    expect(database.db.prepare('SELECT COUNT(*) n FROM sms_challenges WHERE phone=? AND consumed_at IS NULL').get(phone)).toEqual({ n: 0 })
  })
})
