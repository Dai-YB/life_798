import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Exercise the real HTTP login handlers and SQLite challenge lifecycle, without
// sending SMS or scheduling a post-login financial refresh.
vi.mock('../server/sync.js', () => ({ syncAccountSnapshot: async () => ({}), findSettlementForSession: async () => null }))

describe('旧部署配置升级后的双端登录', () => {
  const http = globalThis.fetch
  const directory = mkdtempSync(join(tmpdir(), 'life798-upgrade-'))
  const admin = { username: 'upgrade-fixture', password: 'Local!Test2026' }
  const calls: string[] = []
  let base: string, server: Server, cookie = ''
  let database: typeof import('../server/db.js')
  let refuseAt = ''
  async function request(path: string, body?: object) {
    const response = await http(`${base}/api${path}`, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Cookie: cookie }
    })
    const incoming = response.headers.get('set-cookie')
    if (incoming) cookie = incoming.split(';')[0]
    return { status: response.status, body: await response.json() as any }
  }
  async function sms(phone: string, platform: 'app' | 'main') {
    const captcha = await request('/admin/captcha')
    expect(captcha.body).toMatchObject({ loginVersion: '3.1.11', image: expect.stringMatching(/^data:image\/png;base64,/) })
    return request('/admin/sms', { phone, platform, key: captcha.body.key, graphCode: 'ABCD' })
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
  beforeEach(() => { calls.length = 0; refuseAt = '' })
  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()))
    database?.db.close()
    vi.unstubAllGlobals(); vi.unstubAllEnvs()
    rmSync(directory, { recursive: true, force: true })
  })

  it('旧版本变量不影响实际请求，两端均按新版本登录并分别保存', async () => {
    expect((await request('/health')).body).toMatchObject({ demo: false, loginVersion: '3.1.11' })
    const phone = '13800000011'
    for (const platform of ['main', 'app'] as const) {
      const sent = await sms(phone, platform)
      expect(sent.status).toBe(200)
      const body = { phone, platform, smsCode: platform === 'main' ? '111111' : '222222', challengeId: sent.body.challengeId }
      expect((await request('/admin/verify', body)).status).toBe(200)
      expect((await request('/admin/verify', body)).status).toBe(409)
    }
    expect(calls).toEqual(['/captcha/', '/acc/login/code', '/acc/login', '/captcha/', '/acc/login/code', '/acc/login'])
    expect(database.accountSecret(database.getAccountByPhone(phone)!)).toMatchObject({ userToken: 'test-only-111111', appToken: 'test-only-222222' })
  })

  it('图形验证码 HTTP 202 即使带图片也不能继续发送短信', async () => {
    refuseAt = 'limited'
    expect(await request('/admin/captcha')).toMatchObject({ status: 429, body: { code: 'UPSTREAM_LOGIN_LIMITED' } })
    expect(calls).toEqual(['/captcha/'])
  })

  it.each(['/captcha/', '/acc/login/code', '/acc/login'])('在 %s 要求升级时明确提示阶段，不覆盖已有登录', async path => {
    const phone = path === '/captcha/' ? '13800000012' : path === '/acc/login/code' ? '13800000013' : '13800000014'
    const account = database.upsertAccount({ phone, appToken: 'old-test-token', authUntil: Date.now() + 86400000 })
    database.setLoginValidity(account.id, 'app', true)
    refuseAt = path
    const sent = path === '/captcha/' ? await request('/admin/captcha') : await sms(phone, 'app')
    const result = path === '/acc/login' ? await request('/admin/verify', { phone, platform: 'app', smsCode: '222222', challengeId: sent.body.challengeId }) : sent
    expect(result).toMatchObject({ status: 502, body: { code: 'UPSTREAM_VERSION_REJECTED', error: expect.stringContaining('3.1.11') } })
    expect(calls.at(-1)).toBe(path)
    expect(database.accountSecret(database.getAccountByPhone(phone)!)).toMatchObject({ appToken: 'old-test-token', app_login_valid: 1 })
    expect(database.db.prepare('SELECT COUNT(*) n FROM sms_challenges WHERE phone=? AND consumed_at IS NULL').get(phone)).toEqual({ n: 0 })
  })
})
