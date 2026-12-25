import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

describe('积分执行、核验及接水版本隔离（离线）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life798-outcomes-'))
  let database: typeof import('../server/db.js')
  let tasks: typeof import('../server/tasks.js')
  let upstream: typeof import('../server/upstream.js')['upstream']
  let id: number
  let balance: number | undefined
  let otherBalance: number | undefined
  let missions: { refId: string; score: number; limit: number }[]
  let embedded: boolean, historyFails: boolean, progress: number | undefined
  let submit: () => Response
  const calls: { path: string; version: string | null; applicationType: string | null; userAgent: string | null; accept: string | null }[] = []
  const writes = () => calls.filter(call => call.path === '/acc/score/score-send')
  const run = async () => {
    const result = tasks.runTasks(id)
    await vi.runAllTimersAsync()
    return await result as { status: string; gained: number; log: string }
  }

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    for (const [name, value] of Object.entries({
      DATABASE_PATH: join(dir, 'test.db'), MASTER_KEY: 'not-a-real-key-test-outcomes-2026',
      DEMO_MODE: 'false', API_GATEWAY: 'https://offline.invalid', UPSTREAM_PROTOCOL: 'latest',
      UPSTREAM_VERSION: '3.1.9', SCORE_TASK_GAP_SECONDS: '90', TASK_SCHEDULER_ENABLED: 'false'
    })) vi.stubEnv(name, value)
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const url = new URL(input)
      if (url.origin !== 'https://offline.invalid') throw new Error('本测试禁止联网')
      const headers = new Headers(init.headers)
      calls.push({ path: url.pathname, version: headers.get('VersionCode'), applicationType: headers.get('ApplicationType'), userAgent: headers.get('User-Agent'), accept: headers.get('Accept') })
      const value = new Headers(init.headers).get('Authorization') === 'other-fixture' ? otherBalance : balance
      const score = { validScore: value, totalScore: 999, limits: progress === undefined ? undefined : [{ refId: 'TEST', limit: progress }] }
      switch (url.pathname) {
        case '/acc/score/mission-lst': return Response.json({ code: 0, data: { missions, accScoreRsp: embedded ? score : undefined } })
        case '/acc/score/acc-score': return Response.json({ code: 0, data: score })
        case '/acc/score/score-lst': return Response.json(historyFails ? { code: -1 } : { code: 0, data: [] })
        case '/acc/score/score-send': return submit()
        default: return Response.json({ code: 0, data: {} })
      }
    })
    database = await import('../server/db.js')
    database.db.exec(`CREATE TABLE task_settings(id INTEGER PRIMARY KEY,cron TEXT NOT NULL,enabled INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      INSERT INTO task_settings VALUES(1,'0 8 * * *',0,1)`)
    tasks = await import('../server/tasks.js')
    upstream = (await import('../server/upstream.js')).upstream
    id = database.upsertAccount({ phone: '13800000007', appToken: 'offline-fixture', uid: 'only-for-tests', authUntil: Date.now() + 86400000, autoTasks: true }).id
  })
  beforeEach(() => {
    // A batch intentionally excludes runs completed at or after its start time.
    vi.advanceTimersByTime(1000)
    calls.length = 0
    balance = 100
    embedded = true
    progress = 0
    historyFails = false
    missions = [{ refId: 'TEST', score: 10, limit: 5 }]
    submit = () => Response.json({ code: -1, msg: '版本过低，请更新APP版本' })
  })
  afterAll(() => {
    database?.db.close()
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(dir, { recursive: true, force: true })
  })

  it('迁移保留旧调度并采用原间隔，修改后读取持久化值', () => {
    expect(tasks.getTaskSchedule()).toEqual({ cron: '0 8 * * *', enabled: false, intervalSeconds: 90 })
    tasks.updateTaskSchedule('0 8 * * *', false, 75)
    expect(tasks.getTaskSchedule().intervalSeconds).toBe(75)
    expect(() => tasks.updateTaskSchedule('0 8 * * *', false, 4)).toThrow()
  })
  it('五轮任务首次明确拒绝即停止，读到余额也不算成功', async () => {
    const result = await run()
    expect(result).toMatchObject({ status: 'failed', gained: 0 })
    expect(result.log).toContain('停止剩余 4 轮')
    expect(writes()).toHaveLength(1)
  })
  it('另一项正常到账，批次单独统计部分完成', async () => {
    missions.push({ refId: 'SECOND', score: 7, limit: 1 })
    submit = () => {
      if (writes().length === 1) return Response.json({ code: -1, msg: '版本过低' })
      balance = 107
      return Response.json({ code: 0 })
    }
    const result = tasks.runAllTasks()
    await vi.runAllTimersAsync()
    expect(await result).toMatchObject({ completed: 0, failed: 0, partial: 1, pending: 0 })
    expect(database.db.prepare('SELECT status,gained FROM task_runs ORDER BY id DESC LIMIT 1').get()).toEqual({ status: 'partial', gained: 7 })
    expect(writes()).toHaveLength(2)
  })
  it('请求已受理但余额未变：不把预计数当作到账', async () => {
    missions[0].limit = 1
    submit = () => Response.json({ code: 0 })
    expect(await run()).toMatchObject({ status: 'pending', gained: 0 })
  })
  it('任务列表缺失时补读详情，已完成不重发', async () => {
    embedded = false
    progress = 5
    historyFails = true
    expect(await run()).toMatchObject({ status: 'success', gained: 0 })
    expect(calls.some(c => c.path === '/acc/score/acc-score')).toBe(true)
    expect(writes()).toHaveLength(0)
  })
  it('进度与流水同时不可用：不重复提交、不误判过期', async () => {
    progress = undefined
    historyFails = true
    expect(await run()).toMatchObject({ status: 'pending', gained: 0 })
    expect(writes()).toHaveLength(0)
    expect(database.getAccountById(id)?.app_login_valid).toBe(1)
  })
  it('仅平台回调任务显示跳过', async () => {
    missions[0].refId = ' 1705776998 '
    expect(await run()).toMatchObject({ status: 'skipped', gained: 0 })
    expect(writes()).toHaveLength(0)
  })
  it('不能以累计积分或旧缓存替代当前可用积分', async () => {
    balance = undefined
    expect(await run()).toMatchObject({ status: 'pending', gained: 0 })
    expect(writes()).toHaveLength(0)
  })
  it('双端可用余额不同，不选择较大的数字作为核验依据', async () => {
    otherBalance = 150
    const account = { ...database.accountSecret(database.getAccountById(id)!), userToken: 'other-fixture' }
    expect(await upstream.accountScore(account)).toMatchObject({ code: -1, msg: expect.stringContaining('不一致') })
  })
  it('写请求超时后停止本轮，并保留待核验状态', async () => {
    submit = () => { throw new Error('timeout') }
    expect(await run()).toMatchObject({ status: 'pending', gained: 0 })
    expect(writes()).toHaveLength(1)
  })
  it.each([202, 429])('HTTP %i 不自动重发或宣称成功', async status => {
    submit = () => new Response('busy', { status })
    expect(await run()).toMatchObject({ status: 'pending', gained: 0 })
    expect(writes()).toHaveLength(1)
  })
  it('积分查询与接水、抵扣、钱包、兑换版本独立', async () => {
    const account = database.accountSecret(database.getAccountById(id)!)
    await upstream.accountScore(account)
    await upstream.sendSms('13800000007', '7988', 'captcha-key', true)
    await upstream.login('13800000007', '123456', true)
    await upstream.setUseScore(account, true)
    await upstream.startWater(account, 'TEST001')
    await upstream.stopWater(account, 'TEST001')
    await upstream.wallet(account)
    await upstream.exchangeScore(account, 'test', 100)
    expect(calls.map(c => [c.path, c.version])).toEqual([
      ['/acc/score/acc-score', '3.1.11'], ['/acc/login/code', '3.1.11'], ['/acc/login', '3.1.11'],
      ['/acc/upt', '3.1.11'], ['/acc/view-info', '3.1.11'], ['/dev/start', '3.1.11'],
      ['/acc/view-info', '3.1.11'], ['/dev/end', '3.1.11'],
      ['/acc/wallet/owner', '3.1.11'], ['/acc/score/score-use', '3.1.11']
    ])
    expect(calls.every(call => call.applicationType === '1,1' && call.version === '3.1.11' && call.userAgent === 'Android_ilife798_3.1.11' && call.accept === 'application/json, text/plain, */*')).toBe(true)
  })
})
