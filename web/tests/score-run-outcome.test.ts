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
  let history: Record<string, unknown>[], dailyRSP: Record<string, unknown> | undefined
  let week: number, omitProgress: boolean
  let embedded: boolean, historyFails: boolean, progress: number | undefined
  let submit: () => Response
  const calls: { path: string; version: string | null; applicationType: string | null; userAgent: string | null; accept: string | null }[] = []
  const writes = () => calls.filter(call => call.path === '/acc/score/score-send')
  const run = async () => {
    const result = tasks.runTasks(id)
    await vi.runAllTimersAsync()
    return await result as { id: number; status: string; gained: number; log: string }
  }

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(new Date('2026-12-21T09:00:00+08:00')) // Monday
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
      const score = { validScore: value, totalScore: 999, daily: { week }, limits: progress === undefined ? undefined : [{ refId: 'TEST', limit: progress }, { refId: 'SECOND', limit: value === 107 ? 1 : 0 }] }
      switch (url.pathname) {
        case '/acc/score/mission-lst': return Response.json({ code: 0, data: { missions, dailyRSP, accScoreRsp: embedded ? score : undefined } })
        case '/acc/score/acc-score': return Response.json({ code: 0, data: omitProgress ? { validScore: value } : score })
        case '/acc/score/score-lst': return Response.json(historyFails ? { code: -1 } : { code: 0, data: history })
        case '/acc/score/score-send': return submit()
        default: return Response.json({ code: 0, data: {} })
      }
    })
    database = await import('../server/db.js')
    database.db.exec(`CREATE TABLE task_settings(id INTEGER PRIMARY KEY,cron TEXT NOT NULL,enabled INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      INSERT INTO task_settings VALUES(1,'0 8 * * *',0,1)`)
    tasks = await import('../server/tasks.js')
    upstream = (await import('../server/upstream.js')).upstream
    id = database.upsertAccount({ phone: '13800000007', appToken: 'offline-fixture', uid: 'only-for-tests', authUntil: Date.now() + 3 * 86400000, autoTasks: true }).id
  })
  beforeEach(() => {
    // A batch intentionally excludes runs completed at or after its start time.
    vi.advanceTimersByTime(1000)
    database.db.exec('DELETE FROM task_runs; DELETE FROM task_rate_cooldowns; DELETE FROM ledger; UPDATE accounts SET last_sign_date=NULL, today_gained=0, last_score_sync=NULL')
    calls.length = 0
    history = []
    dailyRSP = undefined
    week = 0
    omitProgress = false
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
      history.push({ id: 'second', ctime: Date.now(), data: { adId: 'SECOND', score: 7 } })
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
  it('其他活动同额增加不能冒认任务成功，单号、批量和定时均只核验原请求', async () => {
    missions[0].limit = 1
    submit = () => {
      balance = 110; progress = 1
      history.push({ id: 'other', adId: 'OTHER_EVENT', score: 10, ctime: Date.now() })
      return Response.json({ code: 0 })
    }
    const first = await run()
    expect(first).toMatchObject({ status: 'pending', gained: 0 })
    expect(first.log).toContain('对应流水待核验')
    expect(database.getAccountById(id)).toMatchObject({ today_gained: 10, available_score: 110 })
    progress = 0
    expect(await run()).toMatchObject({ id: first.id, status: 'pending', gained: 0 })
    for (const source of ['manual', 'schedule'] as const) {
      vi.advanceTimersByTime(1000)
      expect(await tasks.runAllTasks(source)).toMatchObject({ pending: 1 })
    }
    expect(writes()).toHaveLength(1)
    expect(database.db.prepare('SELECT COUNT(*) FROM task_runs').pluck().get()).toBe(1)
  })
  it.each(['缺少进度', '尚未完成', '余额不变', '旧流水', '缺少时间', '非法时间', '负向消费', '分值不同'])('核验不充分时保持待核验：%s', async reason => {
    missions[0].limit = 1
    submit = () => {
      balance = reason === '余额不变' ? 100 : 110
      progress = reason === '缺少进度' ? undefined : reason === '尚未完成' ? 0 : 1
      const ctime = reason === '缺少时间' ? undefined : reason === '非法时间' ? 9e18 : reason === '旧流水' ? Date.now() - 5000 : Date.now()
      history.push({ id: 'test', adId: 'TEST', score: reason === '分值不同' ? 5 : 10, type: reason === '负向消费' ? 107 : 3, ctime })
      return Response.json({ code: 0 })
    }
    expect(await run()).toMatchObject({ status: 'pending', gained: 0 })
    expect(writes()).toHaveLength(1)
  })
  it('基线中的流水即使时间改变也不能再次用于核验', async () => {
    history.push({ id: 'old', adId: 'TEST', score: 10, ctime: Date.now() - 86400000 })
    missions[0].limit = 1
    submit = () => {
      balance = 110; progress = 1; history[0].ctime = Date.now()
      return Response.json({ code: 0 })
    }
    expect(await run()).toMatchObject({ status: 'pending', gained: 0 })
  })
  it('一笔流水不能认领两轮，迟到补齐后只核验一次，历史按钮不会重新领取', async () => {
    missions[0].limit = 2
    let firstAt = 0
    submit = () => {
      if (!firstAt) firstAt = Date.now()
      balance = 120; progress = 2
      const item = { recordId: 'latest', createdAt: Math.trunc(Date.now() / 1000), data: { adId: 'TEST', addScore: 10 } }
      history = [item, item]
      return Response.json({ code: 0 })
    }
    const first = await run()
    expect(first).toMatchObject({ status: 'pending', gained: 0 })
    history.push({ id: 'first', ctime: firstAt, score: 10, adId: 'TEST' })
    omitProgress = true
    expect(await tasks.runTasks(id, 'manual', first.id)).toMatchObject({ id: first.id, status: 'success', gained: 20 })
    expect(database.getAccountById(id)?.today_gained).toBe(20)
    expect(() => tasks.runTasks(id, 'manual', first.id)).toThrow(/已核验/)
    history = []; progress = 0
    expect(await run()).toMatchObject({ status: 'success', gained: 0 })
    expect(writes()).toHaveLength(2)
  })
  it('签到与普通任务共用一次凭据和余额核验；周掩码迟到时不重新签到', async () => {
    missions = [{ refId: 'DAILY', score: 5, limit: 1 }, { refId: 'TEST', score: 10, limit: 1 }]
    dailyRSP = { adId: 'DAILY', score: 5, config: [{ rule: 1, score: 2 }] }
    submit = () => {
      if (writes().length === 1) {
        history.push(...[5, 2].map(score => ({ id: `sign-${score}`, score, adId: 'DAILY', ctime: Date.now() })))
      } else {
        balance = 117; progress = -1
        history.push({ id: 'task', score: 10, adId: 'TEST', ctime: Date.now() })
      }
      return Response.json({ code: 0 })
    }
    const first = await run()
    expect(first).toMatchObject({ status: 'pending', gained: 0 })
    expect(first.log).toContain('进度待核验')
    week = 1
    expect(await run()).toMatchObject({ status: 'success', gained: 17 })
    expect(database.getAccountById(id)?.today_gained).toBe(17)
    expect(writes()).toHaveLength(2)
  })
  it('明确频控后恢复重试只保留一个请求意图', async () => {
    missions[0].limit = 1
    submit = () => {
      if (writes().length === 1) return Response.json({ code: -98 })
      balance = 110; progress = 1
      history.push({ id: 'task', score: 10, adId: 'TEST', ctime: Date.now() })
      return Response.json({ code: 0 })
    }
    expect(await run()).toMatchObject({ status: 'success', gained: 10 })
    expect(writes()).toHaveLength(2)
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
    expect(await run()).toMatchObject({ status: 'pending', gained: 0 })
    balance = 110; progress = 1
    history.push({ id: 'late', ctime: Date.now(), score: 10, adId: 'TEST' })
    expect(await run()).toMatchObject({ status: 'partial', gained: 10 })
    expect(writes()).toHaveLength(1)
  })
  it.each([202, 429])('HTTP %i 不自动重发或宣称成功', async status => {
    submit = () => new Response('busy', { status })
    expect(await run()).toMatchObject({ status: 'pending', gained: 0 })
    expect(await run()).toMatchObject({ status: 'pending', gained: 0 })
    expect(writes()).toHaveLength(1)
  })
  it('强停已发请求后立即核验，旧执行器不能释放新锁或覆盖结果', async () => {
    let releaseWrite!: () => void, releaseRead!: () => void
    const heldWrite = new Promise<void>(resolve => { releaseWrite = resolve })
    const heldRead = new Promise<void>(resolve => { releaseRead = resolve })
    const send = vi.spyOn(upstream, 'sendScore').mockImplementationOnce(async () => {
      await heldWrite
      return { code: 0 }
    })
    const original = tasks.runTasks(id)
    await vi.runAllTimersAsync()
    expect(send).toHaveBeenCalledTimes(1)
    const runId = database.db.prepare('SELECT id FROM task_runs').pluck().get() as number
    expect(database.db.prepare('SELECT claims FROM task_score_checks').pluck().get()).not.toContain('offline-fixture')
    tasks.forceStopTask(runId)
    const read = vi.spyOn(upstream, 'scoreHistory').mockImplementationOnce(async () => {
      await heldRead
      return { code: 0, data: [] }
    })
    const verification = tasks.runTasks(id, 'manual', runId)
    try {
      releaseWrite()
      await original
      expect(tasks.activeTaskIds().has(id)).toBe(true)
      expect(() => tasks.runTasks(id)).toThrow(/正在执行/)
      expect(database.db.prepare('SELECT status,gained FROM task_runs').get()).toEqual({ status: 'running', gained: 0 })
    } finally { releaseRead(); send.mockRestore(); read.mockRestore() }
    expect(await verification).toMatchObject({ status: 'pending', gained: 0 })
    expect(tasks.activeTaskIds().size).toBe(0)
  })
  it('不允许通过旧版本无核验基线的任务记录发起新一轮提交', () => {
    const old = database.db.prepare("INSERT INTO task_runs(account_id,status,source,started_at) VALUES(?,'pending','manual',?)").run(id, Date.now())
    expect(() => tasks.runTasks(id, 'manual', Number(old.lastInsertRowid))).toThrow(/基线/)
    expect(calls).toHaveLength(0)
  })
  it('重启后恢复未决意图，上海零点后旧记录不触发新任务也不阻塞新的一天', async () => {
    missions[0].limit = 1
    submit = () => { throw new Error('timeout') }
    const first = await run()
    database.db.prepare("UPDATE task_runs SET status='running',finished_at=NULL WHERE id=?").run(first.id)
    database.db.close(); vi.resetModules()
    database = await import('../server/db.js')
    tasks = await import('../server/tasks.js')
    upstream = (await import('../server/upstream.js')).upstream
    expect(database.db.prepare('SELECT status,gained FROM task_runs WHERE id=?').get(first.id)).toEqual({ status: 'pending', gained: 0 })
    expect(await run()).toMatchObject({ id: first.id, status: 'pending' })
    vi.setSystemTime(new Date('2026-12-21T16:00:01Z'))
    expect(() => tasks.runTasks(id, 'manual', first.id)).toThrow(/跨日/)
    expect(writes()).toHaveLength(1)
    await run()
    expect(writes()).toHaveLength(2)
  })
  it('积分查询与接水、抵扣、钱包、兑换版本独立', async () => {
    const account = database.accountSecret(database.getAccountById(id)!)
    await upstream.accountScore(account)
    await upstream.sendSms('13800000007', '7988', 'captcha-key')
    await upstream.login('13800000007', '123456')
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
