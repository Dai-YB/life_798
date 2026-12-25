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
  let deferredPath = '', deviceState = 99, busyAfterWallet = false
  let holdNextStatus: Promise<void> | null = null
  let alipayResult: { code: number; msg?: string } | Error = { code: 0 }
  let waterBill: Record<string, unknown> | null = null
  let scoreHistory: Record<string, unknown>[] = []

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
  const startWithBackup = () => request('/water/start', { deviceId, allowAlipayFallback: true })
  const stop = (sessionId: number) => request('/water/stop', { deviceId, sessionId })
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
        case '/acc/score/acc-score': result = { code: 0, data: { validScore: score, totalScore: 2000, limits: [] } }; break
        case '/acc/view-info': result = { code: 0, data: { id: 'offline-user-id', name: '测试用户' } }; break
        case '/acc/score/score-lst': result = { code: 0, data: scoreHistory }; break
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
        case '/ui/app/dev/status': {
          result = { code: 0, data: { device: { status: 1, gene: { status: deviceState } } } }
          const wait = holdNextStatus
          holdNextStatus = null
          if (wait) await wait
          break
        }
        case '/acc/upt': result = preferenceResult; break
        case '/dev/start':
          if (url.searchParams.get('ptype') === '21') {
            if (alipayResult instanceof Error) throw alipayResult
            result = alipayResult
            break
          }
          if (startError) throw startError
          if (busyAfterWallet) deviceState = 1
          result = startResult
          break
        case '/dev/end': result = { code: 0 }; break
        default: throw new Error('Unexpected upstream endpoint: ' + path)
      }
      return Response.json(result, { status: path === deferredPath ? 202 : 200 })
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
    waterBill = null; walletResult = null; deferredPath = ''; deviceState = 99; scoreHistory = []
    alipayResult = { code: 0 }; busyAfterWallet = false; holdNextStatus = null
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
    const walletRequest = calls.find(call => call.path === '/acc/wallet/owner')
    expect(walletRequest?.query.get('all')).toBe('true')
    const billsRequest = calls.find(call => call.path === '/bill/lst-owner')
    expect(billsRequest?.query.get('page')).toBe('0')
    expect(billsRequest?.query.get('size')).toBe('50')
    expect(billsRequest?.query.get('hasCount')).toBe('true')
    expect(billsRequest?.query.get('status')).toBe('3')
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

  it('积分兑换拒绝只标记积分，阻止使用缓存积分重试，但用水仍可继续', async () => {
    exchangeResult = { code: -99, msg: '登录过期' }
    expect((await exchange('campus-wallet')).status).toBe(409)
    expect(database.getAccountById(accountId)).toMatchObject({ app_login_valid: 1, app_score_valid: 0 })
    const retry = await request('/account/score-exchange', { score: 1000, confirmNew: true, requestId: 'different-exchange-intent', merchantId: 'campus-wallet' })
    expect(retry.data.error).toContain('未提交兑换')
    expect(exchanges()).toHaveLength(1)
    expect((await start()).status).toBe(200)
    expect(database.getAccountById(accountId)?.app_score_valid).toBe(0)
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
    expect(JSON.parse(session().result)).toMatchObject({ billId: waterBill.id, paymentType: 91, score: 200, amount: 0.2, pendingSettlement: false })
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

  it.each([{ code: -52, msg: '钱包余额不足' }, { code: -88, msg: '该设备要求签约代扣' }, { code: -99, msg: '登录过期' }])('未开启备选支付时保留钱包原始拒绝 $code，不发送第二次免密启动', async rejection => {
    startResult = rejection
    const result = await start()
    expect(result.status).toBe(rejection.code === -99 ? 409 : 502)
    expect(result.data.upstreamCode).toBe(rejection.code)
    if (rejection.code !== -99) expect(result.data.error).toBe(rejection.msg)
    expect(starts()).toHaveLength(1)
    expect(session().status).toBe('failed')
    expect(JSON.parse(session().result).code).toBe(rejection.code)
  })

  it.each([-88, -87, -82, -52])('已允许免密且钱包明确拒绝 %i，复查设备后只尝试一次支付宝', async code => {
    startResult = { code, msg: code === -52 ? '钱包余额不足' : '钱包拒绝' }
    const result = await startWithBackup()
    expect(result).toMatchObject({ status: 200, data: { paymentType: 21 } })
    expect(starts().map(call => call.query.get('ptype'))).toEqual(['91', '21'])
    expect(starts().every(call => call.token === 'offline-app-token' && call.query.get('did') === deviceId)).toBe(true)
    expect(calls.filter(c => ['/acc/upt', '/ui/app/dev/status', '/dev/start'].includes(c.path)).map(c => c.path))
      .toEqual(['/ui/app/dev/status', '/acc/upt', '/dev/start', '/ui/app/dev/status', '/dev/start'])
    expect(JSON.parse(session().result)).toMatchObject({ paymentType: 21, walletRejectionCode: code, scoreDeductionConfirmed: true })
    expect(exchanges()).toHaveLength(0)
    expect((await startWithBackup()).status).toBe(409)
    expect(starts()).toHaveLength(2)
  })

  it('支付宝取水仅用 21 通道的完成账单核验实付和积分，不匹配同时到达的钱包账单', async () => {
    startResult = { code: '-82' }
    const { sessionId } = (await startWithBackup()).data
    expect((await stop(sessionId)).status).toBe(202)
    const now = Date.now()
    waterBill = { id: 'other-wallet', cata: 6, type: 91, dir: 1, status: 3, ctime: now, utime: now,
      dev: { id: deviceId, bm: { dtype: 3 } }, payment: 0.15, discount: 0.05, promo: { type: 4 } }
    await reconcileWaterSession(sessionId)
    await reconcileWaterSession(sessionId)
    expect(session().status).toBe('settlement_pending')
    waterBill = { ...waterBill, id: 'alipay-water', type: 21, payment: null }
    await reconcileWaterSession(sessionId)
    expect(session().status).toBe('settlement_pending')
    expect((await request('/ledger?type=water')).data.items).toEqual([])
    waterBill.payment = 0.15
    score = 1950
    await reconcileWaterSession(sessionId)
    expect(session().status).toBe('finished')
    expect(JSON.parse(session().result)).toMatchObject({ billId: 'alipay-water', paymentType: 21, amount: 0.2, paidAmount: 0.15, score: 50 })
    expect((await request('/ledger?type=water')).data.items).toMatchObject([{ details: { bill: { type: 21, payment: 0.15, scoreDiscount: 0.05 } } }])
    expect((await request('/dashboard')).data.account).toMatchObject({ availableScore: 1950, walletBalance: 0 })
    expect(calls.filter(call => call.path === '/dev/end')).toHaveLength(1)
  })

  it('两个接水口同时走免密，停一个立即再接，旧停止和迟到账单不打断新一轮或另一个口', async () => {
    const other = '460088696946'
    expect((await request('/devices', { raw: other })).status).toBe(200)
    startResult = { code: -82 }
    const [a, b] = await Promise.all([startWithBackup(), request('/water/start', { deviceId: other, allowAlipayFallback: true })])
    for (const result of [a, b]) expect(result).toMatchObject({ status: 200, data: { paymentType: 21 } })
    expect((await request('/dashboard')).data.runningSessions).toHaveLength(2)
    const firstId = a.data.sessionId
    expect((await stop(firstId)).status).toBe(202)
    startResult = { code: 0 }
    // No explicit reconciliation or delay before the next click. No bills yet.
    const repeat = await startWithBackup()
    expect(repeat).toMatchObject({ status: 200, data: { paymentType: 91 } })
    expect(repeat.data.sessionId).not.toBe(firstId)
    expect((await stop(firstId)).status).toBe(200)
    expect(calls.filter(c => c.path === '/dev/end').map(c => c.query.get('did'))).toEqual([deviceId])
    const now = Date.now()
    waterBill = { id: 'late-21', cata: 6, type: 21, dir: 1, status: 3, ctime: now, utime: now,
      dev: { id: deviceId, bm: { dtype: 3 } }, payment: 0.15, discount: 0.05, promo: { type: 4 } }
    await reconcileWaterSession(firstId)
    const dashboard = (await request('/dashboard')).data
    expect(dashboard.recentWater.find((row: any) => row.id === firstId)).toMatchObject({ status: 'finished', result: { billId: 'late-21', paymentType: 21 } })
    expect(dashboard.runningSessions).toHaveLength(2)
    expect(dashboard.runningSessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: repeat.data.sessionId, device_id: deviceId, canStop: true }),
      expect.objectContaining({ id: b.data.sessionId, device_id: other, canStop: true })
    ]))
    expect(starts().filter(c => c.query.get('did') === deviceId).map(c => c.query.get('ptype'))).toEqual(['91', '21', '91'])
    expect(starts().filter(c => c.query.get('did') === other).map(c => c.query.get('ptype'))).toEqual(['91', '21'])
    const ended = await Promise.all([stop(repeat.data.sessionId), request('/water/stop', { deviceId: other, sessionId: b.data.sessionId })])
    expect(ended.map(item => item.status)).toEqual([202, 202])
    expect((await request('/dashboard')).data.runningSessions).toEqual([])
  })

  it('同一接水口连续两次用钱包，第二次启动前已有的账单只核销第一次', async () => {
    const first = (await start()).data.sessionId
    expect((await stop(first)).status).toBe(202)
    const now = Date.now()
    waterBill = { id: 'first-91', cata: 6, type: 91, dir: 1, status: 3, ctime: now, utime: now,
      dev: { id: deviceId, bm: { dtype: 3 } }, payment: 0, discount: 0.1, promo: { type: 4 } }
    const second = (await start()).data.sessionId
    expect(second).toBeGreaterThan(first)
    expect((await stop(second)).status).toBe(202)
    await reconcileWaterSession(second)
    expect(session().status).toBe('settlement_pending')
    await reconcileWaterSession(first)
    const row = (id: number) => database.db.prepare(`SELECT status,json_extract(result,'$.billId') bill FROM water_sessions WHERE id=?`).get(id)
    expect(row(first)).toEqual({ status: 'finished', bill: 'first-91' })
    waterBill = { ...waterBill, id: 'second-91', discount: 0.2, ctime: Date.now(), utime: Date.now() }
    await reconcileWaterSession(second)
    expect(row(second)).toEqual({ status: 'finished', bill: 'second-91' })
    expect((await request('/ledger?type=water')).data.items).toHaveLength(2)
  })

  it('旧的停止确认仍在返回忙状态时，二次接水按点击时的最新空闲状态启动', async () => {
    const first = (await start()).data.sessionId
    deviceState = 1
    let release!: () => void
    holdNextStatus = new Promise<void>(resolve => { release = resolve })
    // A watchdog avoids blocking the suite if the route reuses the old poll.
    const watchdog = setTimeout(() => release(), 1500)
    try {
      expect((await stop(first)).status).toBe(202)
      expect(holdNextStatus).toBeNull()
      expect((await request('/dashboard')).data.runningSessions[0]).toMatchObject({ id: first, canRestart: true })
      deviceState = 99
      const next = await start()
      expect(next.status).toBe(200)
      release()
      await reconcileWaterSession(first)
      expect(next.data.sessionId).not.toBe(first)
      expect(starts()).toHaveLength(2)
      expect(database.db.prepare('SELECT status FROM water_sessions WHERE id=?').get(first)).toEqual({ status: 'settlement_pending' })
    } finally { clearTimeout(watchdog); release() }
  })

  it('停止已受理但同一接水口仍忙时绝不二次启动，恢复空闲后可立即再接', async () => {
    const first = (await start()).data.sessionId
    deviceState = 1
    expect((await stop(first)).status).toBe(202)
    expect((await startWithBackup()).status).toBe(409)
    expect(starts()).toHaveLength(1)
    deviceState = 99
    const results = await Promise.all([start(), start()])
    expect(results.map(r => r.status).sort()).toEqual([200, 409])
    expect(starts()).toHaveLength(2)
  })

  it.each([0, -99, -98, -21, -52, -20, -19, -500])('开启免密也不对成功、欠费、限流或非支付错误 %i 再次启动', async code => {
    startResult = { code, msg: '非钱包余额不足' }
    const result = await startWithBackup()
    expect(result.status).toBe(code === 0 ? 200 : code === -99 ? 409 : 502)
    expect(starts().map(c => c.query.get('ptype'))).toEqual(['91'])
  })

  it('钱包明确拒绝后设备已被占用，取消备选启动，不接管他人设备', async () => {
    startResult = { code: -82 }; busyAfterWallet = true
    expect((await startWithBackup()).status).toBe(409)
    expect(starts()).toHaveLength(1)
    expect(session().status).toBe('failed')
  })

  it.each([1, 98])('预检设备占用或禁用（%i）时不发送任何支付与偏好请求', async state => {
    deviceState = state
    expect((await startWithBackup()).status).toBe(409)
    expect(calls.map(c => c.path)).toEqual(['/ui/app/dev/status'])
  })

  it('未指定账号不允许使用当前浏览器的默认账号尝试免密', async () => {
    const response = await httpFetch(base + '/api/water/start', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ deviceId, allowAlipayFallback: true }) })
    expect(response.status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  it('支付宝也拒绝时保留两次原因且不循环重试', async () => {
    startResult = { code: -82 }; alipayResult = { code: -88, msg: '未签约' }
    expect(await startWithBackup()).toMatchObject({ status: 502, data: { walletRejectionCode: -82, upstreamCode: -88, error: expect.stringContaining('未签约') } })
    expect(session().status).toBe('failed')
    expect(starts()).toHaveLength(2)
  })

  it('免密请求超时保留 21 通道和设备锁，不再启动', async () => {
    startResult = { code: -87 }; alipayResult = new Error('timeout')
    expect(await startWithBackup()).toMatchObject({ status: 202, data: { paymentType: 21, pending: true } })
    expect(JSON.parse(session().result)).toMatchObject({ paymentType: 21, uncertainStart: true })
    expect((await startWithBackup()).status).toBe(409)
    expect(starts()).toHaveLength(2)
  })

  it('积分抵扣开关被拒时不启动设备', async () => {
    preferenceResult = { code: -88, msg: '上游拒绝修改积分抵扣设置' }
    const result = await start()
    expect(result.status).toBe(502)
    expect(result.data.error).toBe(preferenceResult.msg)
    expect(starts()).toHaveLength(0)
    expect(session().status).toBe('failed')
  })

  it.each(['deferred', 'disabled'])('抵扣设置返回 code=0 但状态为 %s 时仍禁止启动', async mode => {
    if (mode === 'deferred') deferredPath = '/acc/upt'
    else preferenceResult = { code: 0, data: { useScore: 0 } }
    expect((await start()).status).toBe(502)
    expect(starts()).toHaveLength(0)
    expect(session().status).toBe('failed')
  })

  it('上游 HTTP 202 不是启动成功，不会再次发启动请求', async () => {
    deferredPath = '/dev/start'
    expect(await startWithBackup()).toMatchObject({ status: 202, data: { pending: true } })
    expect(session().status).toBe('reconciling')
    expect((await start()).status).toBe(409)
    expect(starts()).toHaveLength(1)
  })

  it('启动响应丢失后手动停止，设备空闲后按迟到的混合抵扣账单结算一次', async () => {
    startError = new Error('offline timeout')
    const started = await start()
    expect(started.data.pending).toBe(true)
    const id = started.data.sessionId
    expect((await stop(id)).status).toBe(202)
    await reconcileWaterSession(id)
    expect(session().status).toBe('settlement_pending')
    expect((await stop(id)).status).toBe(200)
    const now = Date.now()
    waterBill = { id: 'mixed-bill', cata: 6, type: 91, dir: 1, status: 2, ctime: now, utime: now,
      dev: { id: deviceId, bm: { dtype: 3 } }, payment: 0.12, discount: 0.08, promo: { type: 4 } }
    await reconcileWaterSession(id)
    expect(session().status).toBe('settlement_pending')
    expect(JSON.parse(session().result)).not.toHaveProperty('amount')
    waterBill.status = 3
    score = 1920
    scoreHistory = [{ id: 'score-mixed', ctime: now, type: 107, data: { spend: 80 } }]
    await Promise.all([reconcileWaterSession(id), reconcileWaterSession(id)])
    expect(session().status).toBe('finished')
    expect(JSON.parse(session().result)).toMatchObject({ billId: 'mixed-bill', score: 80, amount: 0.2, pendingSettlement: false })
    const dashboard = (await request('/dashboard')).data
    expect(dashboard.account.availableScore).toBe(1920)
    expect(dashboard.runningSessions).toHaveLength(0)
    expect(database.db.prepare('SELECT kind,amount_yuan,score_change FROM ledger WHERE account_id=? ORDER BY kind').all(accountId)).toEqual([
      { kind: 'score', amount_yuan: 0, score_change: -80 }, { kind: 'water', amount_yuan: 0.2, score_change: 0 }
    ])
    expect(calls.filter(call => call.path.startsWith('/dev/')).map(call => call.path)).toEqual(['/dev/start', '/dev/end'])
    expect(exchanges()).toHaveLength(0)
  })

  it('停止响应未确认且设备仍忙，保留停止入口，不把 HTTP 202 当作停机', async () => {
    const { sessionId } = (await start()).data
    deviceState = 1
    deferredPath = '/dev/end'
    expect((await stop(sessionId)).status).toBe(502)
    expect(session().status).toBe('running')
    expect((await request('/dashboard')).data.runningSessions[0].canStop).toBe(true)
    deviceState = 99
    deferredPath = ''
    expect((await stop(sessionId)).status).toBe(202)
    await reconcileWaterSession(sessionId)
    expect(session().status).toBe('settlement_pending')
    expect(starts()).toHaveLength(1)
  })

  it.each(['timeout', 'malformed'])('启动响应 %s 时保留待核验锁且不切换支付方式', async mode => {
    if (mode === 'timeout') startError = new Error('offline timeout')
    else startResult = { msg: 'missing outcome' }
    const result = await startWithBackup()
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

  it('积分兑换响应缺少结果码时保留待核验锁，不把未知结果当成拒绝后重新扣分', async () => {
    exchangeResult = { msg: '响应不完整' }
    expect(await exchange()).toMatchObject({ status: 502, data: { code: 'EXCHANGE_REVIEW_REQUIRED' } })
    const retry = await request('/account/score-exchange', { score: 1000, confirmNew: true, requestId: 'different-request-id' })
    expect(retry.status).toBe(409)
    expect(exchanges()).toHaveLength(1)
    expect((await start()).status).toBe(409)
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
