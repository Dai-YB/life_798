import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server } from 'node:http'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Exercise the HTTP routes, real upstream request builders and SQLite state.
// Only the upstream transport is replaced; no live account or device is used.
describe('积分与钱包支付独立于支付宝免密', () => {
  const httpFetch = globalThis.fetch
  let server: Server, base = '', directory = '', cookie = '', accountId = 0, sequence = 0
  let database: typeof import('../server/db.js')
  let reconcileWaterSession: typeof import('../server/index.js').reconcileWaterSession
  const deviceId = '460088696945'
  const calls: Array<{ path: string; query: URLSearchParams; body: any; token: string | null }> = []
  let score = 2000, wallet = 0, billStatus = 3
  let startResult: any, preferenceResult: any, exchangeResult: any
  let walletResult: any
  let startError: Error | null = null
  let waterBill: Record<string, unknown> | null = null

  async function request(path: string, body?: unknown) {
    const response = await httpFetch(base + '/api' + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-Account-Id': String(accountId) },
      body: JSON.stringify(body)
    })
    const setCookie = response.headers.get('set-cookie')
    if (setCookie) cookie = setCookie.split(';')[0]
    return { status: response.status, data: await response.json() as any }
  }
  const start = () => request('/water/start', { deviceId })
  const exchange = (merchantId?: string) => request('/account/score-exchange', { score: 1000, confirmNew: true, requestId: 'wallet-payment-test-request', merchantId })
  const preview = () => request('/account/score-exchange/target')
  const starts = () => calls.filter(call => call.path === '/dev/start')
  const exchanges = () => calls.filter(call => call.path === '/acc/score/score-use')
  const session = () => database.db.prepare('SELECT status,result FROM water_sessions WHERE account_id=? ORDER BY id DESC LIMIT 1').get(accountId) as { status: string; result: string }

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'life798-wallet-payment-'))
    for (const [key, value] of Object.entries({
      DATABASE_PATH: join(directory, 'test.db'), DOTENV_CONFIG_PATH: join(directory, 'unused.env'),
      MASTER_KEY: 'wallet-test-key-0123456789-abcdefgh', DEMO_MODE: 'false',
      API_GATEWAY: 'https://payment-fixture.invalid/api/v1', UPSTREAM_PROTOCOL: 'latest',
      API_CID: 'fixture-client', SIGN_SALT: 'fixture-score-salt', ADMIN_USERNAME: 'fixture-operator',
      ADMIN_PASSWORD: 'Valid!Secret2026', PUBLIC_ORIGIN: 'https://portal-fixture.invalid',
      COOKIE_SECURE: 'true', TASK_SCHEDULER_ENABLED: 'false'
    })) vi.stubEnv(key, value)

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.origin !== 'https://payment-fixture.invalid') throw new Error('Unexpected network request: ' + url.origin)
      const path = url.pathname.replace('/api/v1', '')
      const body = init?.body ? JSON.parse(String(init.body)) : null
      calls.push({ path, query: url.searchParams, body, token: new Headers(init?.headers).get('Authorization') })
      let result: unknown
      switch (path) {
        case '/acc/wallet/owner':
          result = walletResult ?? { code: 0, data: { aw: { id: 'wallet-1', ep: { id: 'campus-wallet', name: '校园钱包' }, owner: { id: 'owner-1' }, total: wallet, olGift: wallet, auth: false } } }
          break
        case '/acc/score/mission-lst': result = { code: 0, data: { accScoreRsp: { validScore: score, totalScore: 2000 }, missions: [] } }; break
        case '/acc/score/score-lst': result = { code: 0, data: [] }; break
        case '/bill/lst-owner': result = { code: 0, data: waterBill ? [waterBill] : [] }; break
        case '/acc/score/score-use':
          if (exchangeResult) { result = exchangeResult; break }
          score -= body.score
          wallet += body.score / 1000
          walletResult = null // Model an accepted first exchange opening the user's wallet.
          result = { code: 0, data: { sn: 'exchange-bill' } }
          break
        case '/bill/view-full':
          result = { code: 0, data: { bill: waterBill && url.searchParams.get('id') === waterBill.id ? waterBill : { id: 'exchange-bill', status: billStatus } } }
          break
        case '/ui/app/dev/status': result = { code: 0, data: { device: { status: 1, gene: { status: 99 } } } }; break
        case '/acc/upt': result = preferenceResult; break
        case '/dev/start':
          if (startError) throw startError
          result = startResult
          break
        case '/dev/end': result = { code: 0 }; break
        default: throw new Error('Unexpected upstream endpoint: ' + path)
      }
      return Response.json(result)
    }))
    database = await import('../server/db.js')
    const serverModule = await import('../server/index.js')
    const { app } = serverModule
    reconcileWaterSession = serverModule.reconcileWaterSession
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server failed to start')
    base = `http://127.0.0.1:${address.port}`
  })

  beforeEach(async () => {
    database.db.prepare('DELETE FROM accounts').run()
    score = 2000; wallet = 0; billStatus = 3
    startResult = { code: 0 }; preferenceResult = { code: 0 }; exchangeResult = null; startError = null
    waterBill = null; walletResult = null
    vi.stubEnv('SCORE_EXCHANGE_MERCHANT_ID', 'campus-wallet')
    vi.stubEnv('SCORE_EXCHANGE_MERCHANT_NAME', '校园钱包')
    calls.length = 0; cookie = ''
    const phone = `13800000${String(++sequence).padStart(3, '0')}`
    const account = database.upsertAccount({ phone, appToken: 'offline-app-token', accessCode: 'life798', authUntil: Date.now() + 86400000 })
    accountId = account.id
    database.db.prepare('UPDATE accounts SET available_score=2000,wallet_balance=0 WHERE id=?').run(accountId)
    database.db.prepare('INSERT INTO devices(account_id,device_id,created_at) VALUES(?,?,?)').run(accountId, deviceId, Date.now())
    expect((await request('/auth/login', { phone, code: 'life798' })).status).toBe(200)
  })

  afterAll(async () => {
    if (server) {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
    database?.db.close()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    if (directory) rmSync(directory, { recursive: true, force: true })
  })

  it('仅用水登录即可兑换到零余额钱包，核验后取水且重复兑换请求不重复扣分', async () => {
    const result = await exchange()
    expect(result.status).toBe(200)
    expect(result.data.account).toMatchObject({ availableScore: 1000, walletBalance: 1, userLogin: false })
    expect(exchanges().map(call => call.body)).toEqual([{ ep: { id: 'campus-wallet' }, score: 1000, type: 1 }])
    expect((await exchange()).data.replayed).toBe(true)
    expect(exchanges()).toHaveLength(1)
    expect((await start()).status).toBe(200)
    expect(starts().map(call => call.query.get('ptype'))).toEqual(['91'])
  })

  it('空钱包账号无需设备或免密，先确认商家，再用自己的令牌兑换并核验到账', async () => {
    walletResult = { code: 0 } // Exact shape observed on the unsigned account.
    database.db.prepare('DELETE FROM devices WHERE account_id=?').run(accountId)
    database.db.prepare('UPDATE accounts SET eid=? WHERE id=?').run('saved-eid-is-not-a-merchant', accountId)
    const target = await preview()
    expect(target).toMatchObject({ status: 200, data: { target: { merchantId: 'campus-wallet', name: '校园钱包', source: 'configured' } } })
    expect(exchanges()).toHaveLength(0)
    expect(database.db.prepare('SELECT COUNT(*) n FROM score_exchanges WHERE account_id=?').get(accountId)).toEqual({ n: 0 })
    const result = await exchange(target.data.target.merchantId)
    expect(result.status).toBe(200)
    expect(result.data.account).toMatchObject({ availableScore: 1000, walletBalance: 1, userLogin: false })
    expect(exchanges()).toMatchObject([{ token: 'offline-app-token', body: { ep: { id: 'campus-wallet' }, score: 1000, type: 1 } }])
    expect(starts()).toHaveLength(0)
    expect(calls.some(call => /alipay|sign|recharge/.test(call.path))).toBe(false)
    expect((await exchange('campus-wallet')).data.replayed).toBe(true)
    expect(exchanges()).toHaveLength(1)
  })

  it.each([undefined, 'unconfirmed-other-campus'])('空钱包时缺少或伪造商家确认 %s 不会扣分', async merchantId => {
    walletResult = { code: 0 }
    const result = await exchange(merchantId)
    expect(result).toMatchObject({ status: 409, data: { code: 'EXCHANGE_TARGET_CHANGED' } })
    expect(exchanges()).toHaveLength(0)
    expect(database.getAccountById(accountId)).toMatchObject({ available_score: 2000, wallet_balance: 0 })
  })

  it('预览后商家配置变化会要求重新确认，不向其他商家提交兑换', async () => {
    walletResult = { code: 0 }
    const target = (await preview()).data.target
    vi.stubEnv('SCORE_EXCHANGE_MERCHANT_ID', 'another-campus')
    expect((await exchange(target.merchantId)).data.code).toBe('EXCHANGE_TARGET_CHANGED')
    expect(exchanges()).toHaveLength(0)
  })

  it('没有配置商家时空钱包账号不能绕过确认，已有钱包仍正常兑换', async () => {
    vi.stubEnv('SCORE_EXCHANGE_MERCHANT_ID', '')
    vi.stubEnv('SCORE_EXCHANGE_MERCHANT_NAME', '')
    walletResult = { code: 0 }
    expect((await preview()).status).toBe(409)
    walletResult = null
    expect((await preview()).data.target.source).toBe('wallet')
    expect((await exchange('campus-wallet')).status).toBe(200)
  })

  it.each([{ code: -88, msg: '上游钱包限制' }, { msg: 'missing outcome' }])('钱包查询异常不启用商家备用配置：%j', async rejection => {
    walletResult = rejection
    expect((await preview()).status).toBe(502)
    expect((await exchange('campus-wallet')).status).toBe(502)
    expect(exchanges()).toHaveLength(0)
  })

  it('目标查询发现登录过期时更新登录状态，不能继续兑换', async () => {
    walletResult = { code: -99, msg: '登录过期' }
    expect((await preview()).status).toBe(409)
    expect(database.getAccountById(accountId)?.app_login_valid).toBe(0)
    expect((await exchange('campus-wallet')).status).toBe(409)
    expect(exchanges()).toHaveLength(0)
  })

  it('备用商家兑换仍保留上游拒绝原因，并保持余额和积分不变', async () => {
    walletResult = { code: 0 }
    exchangeResult = { code: -88, msg: '此账号不允许兑换' }
    expect(await exchange('campus-wallet')).toMatchObject({ status: 400, data: { error: '此账号不允许兑换', code: 'EXCHANGE_REJECTED' } })
    expect(database.getAccountById(accountId)).toMatchObject({ available_score: 2000, wallet_balance: 0 })
    expect(starts()).toHaveLength(0)
  })

  it('空钱包兑换账单待核验时仍阻止重复扣分，核验原单无需重新查询钱包', async () => {
    walletResult = { code: 0 }; billStatus = 2
    expect((await exchange('campus-wallet')).status).toBe(202)
    expect((await exchange('campus-wallet')).status).toBe(409)
    walletResult = { code: -88, msg: '钱包暂不可用' }; billStatus = 3
    const result = await request('/account/score-exchange', { score: 1000, reconcileOnly: true, requestId: 'reconcile-configured-wallet' })
    expect(result).toMatchObject({ status: 200, data: { reconciled: true } })
    expect(exchanges()).toHaveLength(1)
  })

  it.each([{ points: 2000, balance: 0 }, { points: 0, balance: 2 }])('积分 $points、钱包 $balance 时不在本地增加免密门槛或自动兑换', async ({ points, balance }) => {
    score = points; wallet = balance
    database.db.prepare('UPDATE accounts SET available_score=?,wallet_balance=? WHERE id=?').run(points, balance, accountId)
    const result = await start()
    expect(result.status).toBe(200)
    expect(calls.filter(call => ['/acc/upt', '/dev/start'].includes(call.path)).map(call => call.path)).toEqual(['/acc/upt', '/dev/start'])
    expect(calls.find(call => call.path === '/acc/upt')?.body).toEqual({ useScore: 1 })
    expect(starts().map(call => call.query.get('ptype'))).toEqual(['91'])
    expect(exchanges()).toHaveLength(0)
    expect(session().status).toBe('running')
  })

  it('积分抵扣默认开启，零钱包余额可直接取水并按完成账单确认抵扣，无需先兑换', async () => {
    expect(database.publicAccount(database.getAccountById(accountId)!)).toMatchObject({ autoDeduct: true, availableScore: 2000, walletBalance: 0, userLogin: false })
    const started = await start()
    expect(started.status).toBe(200)
    expect(calls.find(call => call.path === '/acc/upt')?.body).toEqual({ useScore: 1 })

    // The fixture models upstream accepting a points-funded bill; this does not
    // assert that every live device/account accepts unsigned wallet payments.
    const completedAt = Date.now()
    waterBill = {
      id: 'direct-score-water-bill', cata: 6, type: 91, status: 3, dir: 1,
      payment: 0, discount: 0.2, promo: { type: 4, name: '积分抵扣' },
      ctime: completedAt, utime: completedAt,
      dev: { id: deviceId, name: '测试接水口', bm: { dtype: 3 } }
    }
    score = 1800
    expect((await request('/water/stop', { deviceId, sessionId: started.data.sessionId })).status).toBe(202)
    await reconcileWaterSession(started.data.sessionId)
    await reconcileWaterSession(started.data.sessionId)
    expect(session().status).toBe('finished')
    expect(JSON.parse(session().result)).toMatchObject({ billId: waterBill.id, paymentType: 91, score: 200, amount: 0.2 })
    const synced = await request('/account/sync', {})
    expect(synced.status).toBe(200)
    expect(synced.data.account).toMatchObject({ autoDeduct: true, availableScore: 1800, walletBalance: 0 })
    const ledger = database.db.prepare("SELECT details FROM ledger WHERE account_id=? AND kind='water'").all(accountId) as Array<{ details: string }>
    expect(ledger).toHaveLength(1)
    expect(JSON.parse(ledger[0].details).bill).toMatchObject({ payment: 0, scoreDiscount: 0.2, promo: { type: 4 } })
    expect(calls.filter(call => ['/acc/upt', '/dev/start', '/dev/end'].includes(call.path)).map(call => call.path)).toEqual(['/acc/upt', '/dev/start', '/dev/end'])
    expect(starts().map(call => call.query.get('ptype'))).toEqual(['91'])
    expect(exchanges()).toHaveLength(0)
  })

  it.each([{ code: -52, msg: '钱包余额不足' }, { code: -88, msg: '该设备要求签约代扣' }, { code: -99, msg: '登录过期' }])('保留钱包原始拒绝 $code，不发送第二次免密启动', async rejection => {
    startResult = rejection
    const result = await start()
    expect(result.status).toBe(rejection.code === -99 ? 409 : 502)
    expect(result.data.upstreamCode).toBe(rejection.code)
    if (rejection.code !== -99) expect(result.data.error).toBe(rejection.msg)
    expect(starts()).toHaveLength(1)
    expect(session().status).toBe('failed')
    expect(JSON.parse(session().result).code).toBe(rejection.code)
  })

  it('积分抵扣开关被拒时不启动设备', async () => {
    preferenceResult = { code: -88, msg: '上游拒绝修改积分抵扣设置' }
    const result = await start()
    expect(result.status).toBe(502)
    expect(result.data.error).toBe(preferenceResult.msg)
    expect(starts()).toHaveLength(0)
    expect(session().status).toBe('failed')
  })

  it.each(['timeout', 'malformed'])('启动响应 %s 时保留待核验锁且不切换支付方式', async mode => {
    if (mode === 'timeout') startError = new Error('offline timeout')
    else startResult = { msg: 'missing outcome' }
    const result = await start()
    expect(result.status).toBe(202)
    expect(result.data.pending).toBe(true)
    expect(session().status).toBe('reconciling')
    expect((await start()).status).toBe(409)
    expect(starts()).toHaveLength(1)
  })

  it('兑换上游明确拒绝时保留原因，不发起支付或修改余额', async () => {
    exchangeResult = { code: -88, msg: '上游兑换限制' }
    const result = await exchange()
    expect(result.status).toBe(400)
    expect(result.data.error).toBe(exchangeResult.msg)
    expect(database.getAccountById(accountId)).toMatchObject({ available_score: 2000, wallet_balance: 0 })
    expect(exchanges()).toHaveLength(1)
    expect(starts()).toHaveLength(0)
  })

  it('兑换账单未完成时不宣称到账，也不开始取水或再次扣分', async () => {
    billStatus = 2
    expect((await exchange()).status).toBe(202)
    expect((await start()).status).toBe(409)
    expect((await exchange()).status).toBe(409)
    expect(exchanges()).toHaveLength(1)
    expect(starts()).toHaveLength(0)
  })
})
