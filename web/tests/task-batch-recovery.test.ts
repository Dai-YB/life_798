import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

describe('积分任务批次与登录失效', () => {
  let server: Server
  let temporaryDirectory = ''
  const requests: Array<{ path: string; token: string }> = []
  const deadTokens = new Set<string>()
  let holdToken = ''
  let notifyHeld: (() => void) | null = null
  let releaseHeld: (() => void) | null = null
  let expiredAccountId = 0

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = request.url || '', token = String(request.headers.authorization || '')
      requests.push({ path, token })
      const reply = (body: unknown) => {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      request.resume()
      request.on('end', () => {
        if (deadTokens.has(token)) return reply({ code: -99, msg: '登录已过期' })
        if (path.startsWith('/acc/score/score-send')) {
          deadTokens.add(token)
          return reply({ code: -99, msg: '登录已过期' })
        }
        if (path.startsWith('/acc/score/score-lst')) return reply({ code: 0, data: [] })
        if (path.startsWith('/acc/score/acc-score')) return reply({ code: 0, data: { validScore: token === 'expired-app-token' ? 100 : 50, totalScore: token === 'expired-app-token' ? 100 : 50, limits: [] } })
        if (path.startsWith('/acc/score/mission-lst')) {
          const body = token === 'expired-app-token'
            ? { missions: [{ refId: 'R1', name: '浏览任务', score: 10, limit: 3 }], dailyRSP: { adId: 'DAILY', score: 5 }, accScoreRsp: { validScore: 100, totalScore: 100, limits: [], daily: { week: 0 } } }
            : { missions: [], accScoreRsp: { validScore: 50, totalScore: 50, limits: [], daily: { week: 0 } } }
          if (token === holdToken) {
            holdToken = ''
            notifyHeld?.()
            return void new Promise<void>(resolve => { releaseHeld = resolve }).then(() => reply({ code: 0, data: body }))
          }
          return reply({ code: 0, data: body })
        }
        return reply({ code: 0, data: {} })
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('测试服务器启动失败')
    temporaryDirectory = mkdtempSync(join(tmpdir(), 'life798-batch-'))
    process.env.DATABASE_PATH = join(temporaryDirectory, 'life798.db')
    process.env.MASTER_KEY = 'batch-recovery-test-master-key-2026'
    process.env.API_GATEWAY = `http://127.0.0.1:${address.port}`
    process.env.DEMO_MODE = 'false'
    process.env.SIGN_SALT = 'test-sign-salt'
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    const { db } = await import('../server/db.js')
    if (db.open) db.close()
    rmSync(temporaryDirectory, { recursive: true, force: true })
  })

  it('某一端返回 -99 后跳过该端剩余任务，不再按间隔重复提交', async () => {
    const database = await import('../server/db.js')
    const tasks = await import('../server/tasks.js')
    const account = database.upsertAccount({ phone: '13800000001', name: '登录失效测试', appToken: 'expired-app-token', userToken: '', uid: 'test-uid', authUntil: Date.now() + 86_400_000, autoTasks: true })
    expiredAccountId = account.id

    const run = await tasks.runTasks(account.id) as { status: string; log: string }

    expect(requests.filter(item => item.path.startsWith('/acc/score/score-send'))).toHaveLength(1)
    expect(JSON.parse(run.log).some((line: string) => line.includes('App 积分登录已失效，跳过该端剩余任务'))).toBe(true)
    expect(database.getAccountById(account.id)).toMatchObject({app_score_valid:0,app_login_valid:1})
    expect(await tasks.runAllTasks('schedule')).toMatchObject({eligible:0})
    expect(tasks.activeTaskIds().has(account.id)).toBe(false)
  }, 20_000)

  it('批次等待管理员单独运行的账号结束，不把整批计为失败，也不重复执行该账号', async () => {
    const database = await import('../server/db.js')
    const tasks = await import('../server/tasks.js')
    database.db.prepare('UPDATE accounts SET enabled=0 WHERE id=?').run(expiredAccountId)
    const single = database.upsertAccount({ phone: '13800000002', name: '单独运行', appToken: 'slow-app-token', uid: 'uid-2', authUntil: Date.now() + 86_400_000, autoTasks: true })
    const other = database.upsertAccount({ phone: '13800000003', name: '批次账号', appToken: 'other-app-token', uid: 'uid-3', authUntil: Date.now() + 86_400_000, autoTasks: true })
    holdToken = 'slow-app-token'
    const arrived = new Promise<void>(resolve => { notifyHeld = resolve })

    const singleRun = tasks.runTasks(single.id)
    await arrived
    const batch = tasks.runAllTasks('schedule')
    await new Promise(resolve => setTimeout(resolve, 300))
    releaseHeld?.()
    await singleRun
    const result = await batch

    expect(result).toMatchObject({ eligible: 2, completed: 2, failed: 0 })
    const runs = (accountId: number) => database.db.prepare('SELECT source,status FROM task_runs WHERE account_id=? ORDER BY id').all(accountId)
    expect(runs(single.id)).toEqual([{ source: 'manual', status: 'success' }])
    expect(runs(other.id)).toEqual([{ source: 'schedule', status: 'success' }])
  }, 20_000)
})
