import cron from 'node-cron'
import { accountSecret, allAccounts, db, getAccountById, setLoginValidity, type AccountRow } from './db.js'
import { shanghaiWeekday, upstream } from './upstream.js'
import { mergedMissionList, type PlatformData } from './task-plan.js'
import { syncAccountSnapshot } from './sync.js'

const active = new Set<number>()
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const shanghaiDay = (value = Date.now()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(value))
const missionGapMs = 30_000
const retryDelayMs = 60_000

async function sendWithSingleRateLimitRetry(send: () => Promise<any>, logs: string[], label: string) {
  let response = await send()
  if (response?.code === -98) {
    logs.push(`${label}：请求受限，60 秒后重试一次`)
    await wait(retryDelayMs)
    response = await send()
  }
  return response
}

function dailyReward(data: any, signedMask: number, weekday: number) {
  const daily = data?.dailyRSP
  const todayBit = 1 << (weekday - 1)
  const nextMask = signedMask | todayBit
  const rewards = (Array.isArray(daily?.config) ? daily.config : []).flatMap((rule: any) => {
    const mask = Number(rule?.rule || 0), score = Number(rule?.score || 0)
    const newlySatisfied = mask > 0 && score > 0 && (signedMask & mask) !== mask && (nextMask & mask) === mask
    return newlySatisfied ? [{ score, description: String(rule?.msg || '').trim() }] : []
  })
  return { base: Math.max(0, Number(daily?.score || 5)), rewards }
}

function scoreValue(data: any): number | null {
  const raw = data?.accScoreRsp?.validScore ?? data?.accScoreRsp?.score ?? data?.accScoreRsp?.totalScore
    ?? data?.validScore ?? data?.score ?? data?.totalScore
  if (raw === undefined || raw === null || raw === '') return null
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : null
}

export function runTasks(accountId: number, source: 'manual' | 'schedule' = 'manual') {
  if (active.has(accountId)) throw new Error('该账号的任务正在执行')
  const row = getAccountById(accountId)
  if (!row || !row.enabled) throw new Error('账号不可用')
  if (row.auth_until < Date.now()) throw new Error('账号授权已到期')
  const waterActive = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN ('starting','running','stopping','reconciling','settlement_pending')`).get(accountId)
  if (waterActive) throw new Error('该账号正在取水或核验账单，请稍后运行积分任务')
  const insert = db.prepare(`INSERT INTO task_runs(account_id,status,source,progress,message,log,started_at) VALUES(?,?,?,?,?,?,?)`).run(accountId, 'running', source, 2, '正在读取任务', '[]', Date.now())
  const runId = Number(insert.lastInsertRowid)
  active.add(accountId)
  return executeTasks(row, runId)
}

async function executeTasks(row: AccountRow, runId: number) {
  const accountId = row.id
  const logs: string[] = []
  const update = (progress: number, message: string, gained = 0) => db.prepare('UPDATE task_runs SET progress=?,message=?,gained=?,log=? WHERE id=?').run(progress, message, gained, JSON.stringify(logs), runId)
  let gained = 0
  const deadline = Date.now() + 45 * 60_000
  try {
    const account = accountSecret(row)
    const platforms: PlatformData[] = []
    // 与客户端一致：优先使用用水端 token，再以积分端 token 补充任务与完成状态。
    if (account.appToken || upstream.demo) {
      try {
        const rsp = await upstream.taskData(account, true)
        if (rsp?.code === 0) {
          setLoginValidity(accountId, 'app', true)
          platforms.push({ useApp: true, label: '用水端', data: rsp.data })
        } else if (rsp?.code === -99) {
          setLoginValidity(accountId, 'app', false)
          logs.push('用水端：登录已过期')
        } else logs.push(`用水端：${rsp?.msg || `读取任务失败（${rsp?.code}）`}`)
      } catch (e) { logs.push(`用水端：${String((e as Error).message)}`) }
    }
    if (account.userToken || upstream.demo) {
      try {
        const rsp = await upstream.taskData(account, false)
        if (rsp?.code === 0) {
          setLoginValidity(accountId, 'user', true)
          platforms.push({ useApp: false, label: '积分端', data: rsp.data })
        } else if (rsp?.code === -99) {
          setLoginValidity(accountId, 'user', false)
          logs.push('积分端：登录已过期')
        } else logs.push(`积分端：${rsp?.msg || `读取任务失败（${rsp?.code}）`}`)
      } catch (e) { logs.push(`积分端：${String((e as Error).message)}`) }
    }
    if (!platforms.length) throw new Error('两个登录端都无法读取任务，请重新验证')
    const knownScores = platforms.map(platform => scoreValue(platform.data)).filter((value): value is number => value !== null)
    const before = knownScores.length ? Math.max(...knownScores) : row.available_score
    const signedMask = platforms.reduce((mask, platform) => mask | Number(platform.data?.accScoreRsp?.daily?.week || 0), 0)
    const dailySource = platforms.find(platform => String(platform.data?.dailyRSP?.adId || '').trim())
    const daily = dailySource?.data?.dailyRSP
    const weekday = shanghaiWeekday()
    const dailyAdId = String(daily?.adId || '')
    const signedToday = platforms.some(platform => Number(platform.data?.__todayDone?.[dailyAdId] || 0) > 0)
    if (dailySource && dailyAdId && !signedToday && (signedMask & (1 << (weekday - 1))) === 0 && row.last_sign_date !== shanghaiDay()) {
      update(10, '正在签到', gained)
      const planned = dailyReward(dailySource.data, signedMask, weekday)
      const rsp = await sendWithSingleRateLimitRetry(
        () => upstream.sendScore(account, dailyAdId, planned.base, dailySource.useApp, true),
        logs,
        '每日签到'
      )
      if (rsp?.code === 0) {
        const points = planned.base + planned.rewards.reduce((sum: number, reward: any) => sum + reward.score, 0)
        gained += points; logs.push(`每日签到请求成功，预计 +${points} 分，等待最终核验`)
        planned.rewards.forEach((reward: any) => logs.push(`连签奖励 +${reward.score} 分${reward.description ? `（${reward.description}）` : ''}`))
        db.prepare('UPDATE accounts SET last_sign_date=? WHERE id=?').run(shanghaiDay(), accountId)
      } else {
        if (rsp?.code === -99) setLoginValidity(accountId, dailySource.useApp ? 'app' : 'user', false)
        logs.push(`每日签到失败：${rsp?.msg || rsp?.code}`)
      }
      if (!upstream.demo) await wait(missionGapMs)
    } else if (dailySource) logs.push('每日签到：今日已完成')
    else logs.push('每日签到：当前任务列表未返回签到任务')
    const work = mergedMissionList(platforms)
    const totalRounds = work.reduce((sum, item) => sum + Math.max(0, item.total - item.completed), 0)
    let finishedRounds = 0
    for (let index = 0; index < work.length; index++) {
      const item = work[index]
      for (let round = item.completed + 1; round <= item.total; round++) {
        if (Date.now() >= deadline) throw new Error('任务执行已达到 45 分钟安全上限')
        const label = `${item.platform} · ${item.name}（${round}/${item.total}）`
        update(15 + Math.round((finishedRounds / Math.max(1, totalRounds)) * 70), label, gained)
        const rsp = await sendWithSingleRateLimitRetry(
          () => upstream.sendScore(account, item.refId, item.score, item.useApp),
          logs,
          label
        )
        finishedRounds++
        if (rsp?.code === 0) {
          gained += item.score
          logs.push(`${label}请求成功，预计 +${item.score} 分`)
        } else {
          if (rsp?.code === -99) setLoginValidity(accountId, item.useApp ? 'app' : 'user', false)
          logs.push(`${label}失败：${rsp?.msg || rsp?.code}`)
        }
        if (!upstream.demo) await wait(missionGapMs)
        if (rsp?.code === -98) {
          logs.push(`${item.platform} · ${item.name}仍受频控，跳过该任务剩余次数`)
          break
        }
      }
    }
    let verified: number | null = upstream.demo ? before + gained : null
    if (!upstream.demo) {
      try {
        const score = await upstream.accountScore(account)
        if (score?.code === 0) verified = scoreValue(score?.data)
        if (verified === null) logs.push(`积分核验暂不可用${score?.msg ? `：${score.msg}` : ''}`)
      } catch (error) {
        logs.push(`积分核验暂不可用：${String((error as Error).message)}`)
      }
    }
    const now = Date.now()
    if (verified !== null) {
      const verifiedGained = Math.max(0, verified - before)
      const current = getAccountById(accountId)
      const priorTodayGained = current?.last_score_sync && shanghaiDay(current.last_score_sync) === shanghaiDay(now) ? current.today_gained : 0
      const todayGained = priorTodayGained + verifiedGained
      db.prepare('UPDATE accounts SET available_score=?,today_gained=?,last_score_sync=?,updated_at=? WHERE id=?').run(verified, todayGained, now, now, accountId)
      if (verifiedGained > 0 && upstream.demo) db.prepare(`INSERT OR IGNORE INTO ledger(account_id,external_id,kind,title,score_change,occurred_at,details) VALUES(?,?,?,?,?,?,?)`).run(accountId, `task-${runId}`, 'score', '每日积分任务（演示）', verifiedGained, now, JSON.stringify({ runId, demo: true }))
      if (!upstream.demo) {
        try { await syncAccountSnapshot(accountId, { wallet: false, bills: false, scores: true }) }
        catch (error) { logs.push(`积分流水同步待重试：${String((error as Error).message)}`) }
      }
      logs.push(`已核验，本次增加 ${verifiedGained} 分`)
      db.prepare(`UPDATE task_runs SET status='success',progress=100,gained=?,message=?,log=?,finished_at=? WHERE id=?`).run(verifiedGained, '执行完成，积分已核验', JSON.stringify(logs), now, runId)
    } else {
      const current = getAccountById(accountId)
      if (!current?.last_score_sync || shanghaiDay(current.last_score_sync) !== shanghaiDay(now)) {
        db.prepare('UPDATE accounts SET today_gained=0,updated_at=? WHERE id=?').run(now, accountId)
      }
      logs.push(`执行完成，核验待确认${gained > 0 ? `；任务响应预计 +${gained} 分` : ''}`)
      db.prepare(`UPDATE task_runs SET status='pending',progress=100,gained=0,message=?,log=?,finished_at=? WHERE id=?`).run('执行完成，核验待确认', JSON.stringify(logs), now, runId)
    }
  } catch (error) {
    logs.push((error as Error).message)
    db.prepare(`UPDATE task_runs SET status='failed',message=?,log=?,finished_at=? WHERE id=?`).run((error as Error).message, JSON.stringify(logs), Date.now(), runId)
  } finally { active.delete(accountId) }
  return db.prepare('SELECT * FROM task_runs WHERE id=?').get(runId)
}

export function startScheduler() {
  const expression = process.env.TASK_CRON || '15 9 * * *'
  const configuredConcurrency = Number.parseInt(process.env.TASK_CONCURRENCY || '2', 10)
  const concurrency = Number.isFinite(configuredConcurrency) ? Math.min(8, Math.max(1, configuredConcurrency)) : 2
  let batchRunning = false
  const task = cron.schedule(expression, () => {
    if (batchRunning) return
    const accounts = allAccounts().filter(account => account.enabled && account.auto_tasks && account.auth_until > Date.now())
    batchRunning = true
    void runScheduledAccounts(accounts, concurrency).finally(() => { batchRunning = false })
  }, { timezone: 'Asia/Shanghai' })
  return { expression, stop: () => task.stop() }
}

async function runScheduledAccounts(accounts: AccountRow[], concurrency: number) {
  let cursor = 0
  const worker = async () => {
    while (cursor < accounts.length) {
      const account = accounts[cursor++]
      try { await runTasks(account.id, 'schedule') } catch { /* 单个账号失败不阻断其他账号。 */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, accounts.length) }, () => worker()))
}

export function activeTaskIds() { return new Set(active) }
