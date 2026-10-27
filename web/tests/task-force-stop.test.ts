import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

describe('积分任务强制停止', () => {
  let server: Server
  let temporaryDirectory = ''
  let requestStarted!: () => void
  const started = new Promise<void>(resolve => { requestStarted = resolve })

  beforeAll(async () => {
    server = createServer((_request, response) => {
      requestStarted()
      const timer = setTimeout(() => {
        if (!response.writableEnded) {
          response.writeHead(200, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({ code: 0, data: { missions: [] } }))
        }
      }, 10_000)
      response.on('close', () => clearTimeout(timer))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('测试服务器启动失败')
    temporaryDirectory = mkdtempSync(join(tmpdir(), 'life798-force-stop-'))
    process.env.DATABASE_PATH = join(temporaryDirectory, 'life798.db')
    process.env.MASTER_KEY = 'force-stop-test-master-key-2026'
    process.env.API_GATEWAY = `http://127.0.0.1:${address.port}`
    process.env.DEMO_MODE = 'false'
    process.env.SIGN_SALT = 'test-sign-salt'
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(temporaryDirectory, { recursive: true, force: true })
  })

  it('立即撤销运行锁、中止请求，并且旧执行器不能覆盖 stopped 状态', async () => {
    const database = await import('../server/db.js')
    const tasks = await import('../server/tasks.js')
    const account = database.upsertAccount({
      phone: '13800000000',
      name: '强制停止测试',
      appToken: 'app-token',
      userToken: 'user-token',
      uid: 'test-uid',
      authUntil: Date.now() + 86_400_000,
      autoTasks: true
    })

    const running = tasks.runTasks(account.id)
    await started
    const row = database.db.prepare("SELECT id FROM task_runs WHERE account_id=? AND status='running'").get(account.id) as { id: number }
    const result = tasks.forceStopTask(row.id)

    expect(result.accountId).toBe(account.id)
    expect(tasks.activeTaskIds().has(account.id)).toBe(false)
    await expect(running).resolves.toMatchObject({ status: 'stopped' })
    expect(database.db.prepare('SELECT status FROM task_runs WHERE id=?').get(row.id)).toEqual({ status: 'stopped' })
    database.db.close()
  })
})
