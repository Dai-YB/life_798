import cron from 'node-cron'
import { accountSecret, allAccounts, db, getAccountById, refreshScoreExchangeReminder, setLoginValidity, type AccountRow } from './db.js'
import { availableScore, ScoreThrottleError, SSV_VIDEO_MISSION_ID, shanghaiWeekday, upstream } from './upstream.js'
import { planMissions, type PlatformData } from './task-plan.js'
import { ScoreGatePauseError, ScoreSubmissionGate } from './score-rate-gate.js'
import { syncAccountSnapshot } from './sync.js'

const active = new Set<number>()
const activeControls = new Map<number, { runId: number; pauseController: AbortController; forceController: AbortController }>()
const shanghaiDay = (value = Date.now()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(value))
const defaultTaskCron = '15 9 * * *'
const taskTimezone = 'Asia/Shanghai'
type TaskSource = 'manual' | 'schedule' | 'recovery'
type ScheduledTask = ReturnType<typeof cron.schedule>

let schedulerTask: ScheduledTask | null = null
let schedulerStarted = false
let batchPromise: Promise<TaskBatchResult> | null = null
let batchSource: TaskSource | null = null
let scheduleDeferred = false
let cooldownRecoveryTimer: NodeJS.Timeout | null = null

function boundedMinutes(name: string, fallback: number, minimum: number, maximum: number) {
  const parsed = Number.parseInt(process.env[name] || String(fallback), 10)
  return (Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback) * 60_000
}

function boundedSeconds(name: string, fallback: number, minimum: number, maximum: number) {
  const parsed = Number.parseInt(process.env[name] || String(fallback), 10)
  return (Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback) * 1000
}

const defaultIntervalSeconds = boundedSeconds('SCORE_TASK_GAP_SECONDS', 60, 5, 300) / 1000
const rateLimitRetryMs = boundedMinutes('SCORE_RATE_LIMIT_RETRY_MINUTES', 10, 1, 60)
const rateLimitFinalRetryMs = boundedMinutes('SCORE_RATE_LIMIT_FINAL_RETRY_MINUTES', 30, 5, 120)
const accountCooldownMs = boundedMinutes('SCORE_ACCOUNT_COOLDOWN_MINUTES', 60, 15, 360)
const taskDeadlineMs = boundedMinutes('SCORE_TASK_DEADLINE_MINUTES', 240, 60, 720)
const maxAutomaticResumesPerDay = 2
const scoreGate = new ScoreSubmissionGate({
  minIntervalMs: upstream.demo ? 0 : defaultIntervalSeconds * 1000,
  rateLimitBackoffMs: upstream.demo ? [] : [rateLimitRetryMs, rateLimitFinalRetryMs]
})

export type TaskSchedule = { cron: string; enabled: boolean; intervalSeconds: number }
export type TaskBatchResult = {
  source: TaskSource
  eligible: number
  completed: number
  failed: number
  partial: number
  pending: number
  startedAt: number
  finishedAt: number
}

db.exec(`CREATE TABLE IF NOT EXISTS task_settings (
  id INTEGER PRIMARY KEY CHECK(id=1),
  cron TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  interval_seconds INTEGER NOT NULL DEFAULT ${defaultIntervalSeconds},
  updated_at INTEGER NOT NULL
)`)

const taskSettingsColumns = db.pragma('table_info(task_settings)') as Array<{ name: string }>
if (!taskSettingsColumns.some(column => column.name === 'interval_seconds')) {
  db.exec(`ALTER TABLE task_settings ADD COLUMN interval_seconds INTEGER NOT NULL DEFAULT ${defaultIntervalSeconds}`)
}

function validateTaskCron(expression: string) {
  const normalized = String(expression || '').trim().replace(/\s+/g, ' ')
  if (!cron.validate(normalized)) throw new Error('无效的积分任务定时表达式')
  const fields = normalized.split(' ')
  // 管理页面配置的是“每天几点”。拒绝秒级、每分钟或复杂表达式，避免误配置压垮上游。
  if (fields.length !== 5 || !/^\d{1,2}$/.test(fields[0]) || !/^\d{1,2}$/.test(fields[1]) || fields.slice(2).some(field => field !== '*')) {
    throw new Error('积分任务定时仅支持每天固定时间，格式为“分 时 * * *”')
  }
  const minute = Number(fields[0]), hour = Number(fields[1])
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) throw new Error('积分任务定时时间超出范围')
  return `${minute} ${hour} * * *`
}

function initialSchedule(): TaskSchedule {
  const expression = validateTaskCron(process.env.TASK_CRON || defaultTaskCron)
  const rawEnabled = String(process.env.TASK_SCHEDULER_ENABLED ?? 'true').trim().toLowerCase()
  if (!['true', 'false', '1', '0'].includes(rawEnabled)) throw new Error('TASK_SCHEDULER_ENABLED 必须为 true 或 false')
  return { cron: expression, enabled: rawEnabled === 'true' || rawEnabled === '1', intervalSeconds: defaultIntervalSeconds }
}

function ensureTaskSettings() {
  if (db.prepare('SELECT 1 FROM task_settings WHERE id=1').get()) return
  const initial = initialSchedule()
  db.prepare('INSERT INTO task_settings(id,cron,enabled,interval_seconds,updated_at) VALUES(1,?,?,?,?)')
    .run(initial.cron, Number(initial.enabled), defaultIntervalSeconds, Date.now())
}

ensureTaskSettings()
const persistedInterval = db.prepare('SELECT interval_seconds FROM task_settings WHERE id=1').get() as { interval_seconds: number } | undefined
if (persistedInterval) scoreGate.setMinIntervalMs(upstream.demo ? 0 : Number(persistedInterval.interval_seconds) * 1000)

async function sendWithAdaptiveRateLimit(
  send: () => Promise<any>,
  logs: string[],
  label: string,
  initialDelayMs = 0,
  signal?: AbortSignal
) {
  return scoreGate.run(send, event => {
    if (event.type === 'spacing') {
      logs.push(`${label}：按安全间隔等待 ${Math.ceil(event.waitMs / 1000)} 秒`)
    } else {
      logs.push(`${label}：请求受限，进入 ${Math.ceil(event.waitMs / 60_000)} 分钟保护冷却后进行第 ${event.retry}/${event.maxRetries} 次恢复重试`)
    }
  }, initialDelayMs, signal)
}

function validateTaskInterval(seconds: number) {
  if (!Number.isSafeInteger(seconds) || seconds < 5 || seconds > 300) {
    throw new Error('积分任务间隔必须是 5 到 300 秒之间的整数')
  }
  return seconds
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

function checkReadThrottle(response: any) {
  if (response?.code === -98) throw new ScoreThrottleError('读取任务时受到频控，暂不提交')
}

export function runTasks(accountId: number, source: TaskSource = 'manual') {
  if (active.has(accountId)) throw new Error('该账号的任务正在执行')
  if (active.size > 0) throw new Error('另一个账号的积分任务正在执行；多账号按顺序串行处理')
  const row = getAccountById(accountId)
  if (!row || !row.enabled) throw new Error('账号不可用')
  if (row.auth_until < Date.now()) throw new Error('账号授权已到期')
  const now = Date.now()
  let cooldown = db.prepare('SELECT retry_after,resume_count,resume_day FROM task_rate_cooldowns WHERE account_id=?').get(accountId) as { retry_after: number; resume_count: number; resume_day: string } | undefined
  const today = shanghaiDay(now)
  if (cooldown && cooldown.resume_day !== today) {
    db.prepare('DELETE FROM task_rate_cooldowns WHERE account_id=?').run(accountId)
    cooldown = undefined
  } else if (cooldown && cooldown.resume_count > maxAutomaticResumesPerDay) {
    throw new Error('该账号今日多次受到上游频控，已停止继续尝试，将在次日计划中从未完成进度继续')
  }
  if (cooldown?.retry_after && cooldown.retry_after > now) {
    const minutes = Math.max(1, Math.ceil((cooldown.retry_after - now) / 60_000))
    throw new Error(`上游频控保护中，请约 ${minutes} 分钟后再试`)
  }
  const insert = db.transaction(() => {
    const tokenRefresh = db.prepare('SELECT 1 FROM token_refresh_locks l JOIN accounts a ON a.phone=l.phone WHERE a.id=?').get(accountId)
    if (tokenRefresh) throw new Error('该账号正在更新登录状态，请稍后运行积分任务')
    const waterActive = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN ('starting','running','stopping','reconciling','settlement_pending')`).get(accountId)
    if (waterActive) throw new Error('该账号正在取水或核验账单，请稍后运行积分任务')
    const exchangeActive = db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(accountId)
    if (exchangeActive) throw new Error('该账号正在兑换积分或核验兑换账单，请稍后运行积分任务')
    return db.prepare(`INSERT INTO task_runs(account_id,status,source,progress,message,log,pause_requested,started_at) VALUES(?,?,?,?,?,?,0,?)`).run(accountId, 'running', source, 2, '正在读取任务', '[]', Date.now())
  })()
  const runId = Number(insert.lastInsertRowid)
  const pauseController = new AbortController()
  const forceController = new AbortController()
  active.add(accountId)
  activeControls.set(accountId, { runId, pauseController, forceController })
  return executeTasks(row, runId, pauseController, forceController)
}

class TaskPauseError extends Error {
  constructor() {
    super('任务已安全暂停')
    this.name = 'TaskPauseError'
  }
}

async function executeTasks(row: AccountRow, runId: number, pauseController: AbortController, forceController: AbortController) {
  const accountId = row.id
  const logs: string[] = []
  const update = (progress: number, message: string, gained = 0) => db.prepare("UPDATE task_runs SET progress=?,message=?,gained=?,log=? WHERE id=? AND status='running'").run(progress, message, gained, JSON.stringify(logs), runId)
  let gained = 0
  let accepted = 0, rejected = 0, skipped = 0, unresolved = 0
  let writeUncertain = false
  let rateLimitedUntil = 0
  let rateLimitResumeCount = 0
  let pauseRequested = false
  let pauseLogged = false
  const deadline = Date.now() + taskDeadlineMs
  // useApp flags of platforms whose token upstream rejected (-99) during this run.
  const expiredPlatforms = new Set<boolean>()
  const markPlatformExpired = (useApp: boolean) => {
    setLoginValidity(accountId, useApp ? 'app' : 'user', false)
    if (expiredPlatforms.has(useApp)) return
    expiredPlatforms.add(useApp)
    logs.push(`${useApp ? '用水端' : '积分端'}登录已失效，跳过该端剩余任务，请重新验证`)
  }
  const isPauseRequested = () => pauseController.signal.aborted || forceController.signal.aborted || !!(db.prepare('SELECT pause_requested FROM task_runs WHERE id=?').get(runId) as { pause_requested: number } | undefined)?.pause_requested
  const notePause = () => {
    if (!pauseLogged) logs.push('管理员已请求暂停；停止后续领取，并核验已经提交的结果')
    pauseLogged = true
    pauseRequested = true
    db.prepare('UPDATE task_rate_cooldowns SET auto_resume=0,updated_at=? WHERE account_id=?').run(Date.now(), accountId)
  }
  const stopBeforeFirstWrite = () => {
    if (!isPauseRequested()) return
    notePause()
    throw new TaskPauseError()
  }
  const enterAccountCooldown = (reason: string) => {
    const day = shanghaiDay()
    const previous = db.prepare('SELECT resume_count,resume_day FROM task_rate_cooldowns WHERE account_id=?').get(accountId) as { resume_count: number; resume_day: string } | undefined
    rateLimitResumeCount = previous?.resume_day === day ? previous.resume_count + 1 : 1
    const cooldownMs = accountCooldownMs * Math.min(rateLimitResumeCount, maxAutomaticResumesPerDay)
    rateLimitedUntil = Date.now() + cooldownMs
    const autoResume = isPauseRequested() ? 0 : 1
    db.prepare(`INSERT INTO task_rate_cooldowns(account_id,retry_after,reason,resume_count,resume_day,auto_resume,updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(account_id) DO UPDATE SET retry_after=excluded.retry_after,reason=excluded.reason,resume_count=excluded.resume_count,resume_day=excluded.resume_day,auto_resume=excluded.auto_resume,updated_at=excluded.updated_at`)
      .run(accountId, rateLimitedUntil, reason, rateLimitResumeCount, day, autoResume, Date.now())
    if (rateLimitResumeCount <= maxAutomaticResumesPerDay) {
      logs.push(`上游在两轮长退避后仍限制请求，本轮暂停；约 ${Math.ceil(cooldownMs / 60_000)} 分钟后服务器会自动读取最新进度并续跑`)
    } else {
      logs.push('该账号今日已多次受到上游频控，停止继续请求；次日定时计划会从未完成进度继续')
    }
  }
  try {
    const account = accountSecret(row)
    const platforms: PlatformData[] = []
    // 与客户端一致：优先使用用水端 token，再以积分端 token 补充任务与完成状态。
    if (account.appToken || upstream.demo) {
      try {
        const rsp = await upstream.taskData(account, true, forceController.signal)
        checkReadThrottle(rsp)
        if (rsp?.code === 0) {
          setLoginValidity(accountId, 'app', true)
          platforms.push({ useApp: true, label: '用水端', data: rsp.data })
        } else if (rsp?.code === -99) {
          setLoginValidity(accountId, 'app', false)
          logs.push('用水端：登录已过期')
        } else logs.push(`用水端：${rsp?.msg || `读取任务失败（${rsp?.code}）`}`)
      } catch (e) {
        if (e instanceof ScoreThrottleError) throw e
        logs.push(`用水端：${String((e as Error).message)}`)
      }
    }
    stopBeforeFirstWrite()
    if (account.userToken || upstream.demo) {
      try {
        const rsp = await upstream.taskData(account, false, forceController.signal)
        checkReadThrottle(rsp)
        if (rsp?.code === 0) {
          setLoginValidity(accountId, 'user', true)
          platforms.push({ useApp: false, label: '积分端', data: rsp.data })
        } else if (rsp?.code === -99) {
          setLoginValidity(accountId, 'user', false)
          logs.push('积分端：登录已过期')
        } else logs.push(`积分端：${rsp?.msg || `读取任务失败（${rsp?.code}）`}`)
      } catch (e) {
        if (e instanceof ScoreThrottleError) throw e
        logs.push(`积分端：${String((e as Error).message)}`)
      }
    }
    stopBeforeFirstWrite()
    if (!platforms.length) throw new Error('没有可读取的任务列表，请查看各端错误')
    const unavailable = (upstream.demo ? 2 : Number(!!account.appToken) + Number(!!account.userToken)) - platforms.length
    const knownScores = new Set(platforms.map(platform => availableScore(platform.data)).filter(value => value !== null))
    if (knownScores.size !== 1 || platforms.some(platform => availableScore(platform.data) === null)) {
      const reason = knownScores.size > 1 ? '双端可用积分不一致' : '无法确认执行前的可用积分'
      logs.push(`${reason}，未提交任务，等待核验`)
      db.prepare("UPDATE task_runs SET status='pending',message=?,log=?,finished_at=? WHERE id=? AND status='running'")
        .run(reason, JSON.stringify(logs), Date.now(), runId)
      return db.prepare('SELECT * FROM task_runs WHERE id=?').get(runId)
    }
    const before = [...knownScores][0]
    const signedMask = platforms.reduce((mask, platform) => mask | Number(platform.data?.accScoreRsp?.daily?.week || 0), 0)
    const dailySource = platforms.find(platform => String(platform.data?.dailyRSP?.adId || '').trim())
    const daily = dailySource?.data?.dailyRSP
    const weekday = shanghaiWeekday()
    const dailyAdId = String(daily?.adId || '').trim()
    const signedToday = platforms.some(platform => Number(platform.data?.__todayDone?.[dailyAdId] || 0) > 0)
    const dailyKnown = dailySource?.data?.__historyComplete === true || /^\d+$/.test(String(dailySource?.data?.accScoreRsp?.daily?.week))
    if (dailyAdId === SSV_VIDEO_MISSION_ID) {
      skipped++
      logs.push('签到条目要求广告平台确认，已跳过')
    } else if (dailySource && !signedToday && row.last_sign_date !== shanghaiDay() && !dailyKnown) {
      unresolved++
      logs.push('签到状态未知，暂不提交')
    } else if (dailySource && dailyAdId && !signedToday && (signedMask & (1 << (weekday - 1))) === 0 && row.last_sign_date !== shanghaiDay()) {
      update(10, '正在签到', gained)
      const planned = dailyReward(dailySource.data, signedMask, weekday)
      const rsp = await sendWithAdaptiveRateLimit(
        () => {
          writeUncertain = true
          return upstream.sendScore(account, dailyAdId, planned.base, dailySource.useApp, true, forceController.signal)
        },
        logs,
        '每日签到',
        0,
        pauseController.signal
      )
      if (!Number.isInteger(rsp?.code)) throw new Error('签到响应不完整')
      writeUncertain = false
      if (rsp.code === 0) {
        accepted++
        const points = planned.base + planned.rewards.reduce((sum: number, reward: any) => sum + reward.score, 0)
        gained += points; logs.push(`每日签到请求成功，预计 +${points} 分，等待最终核验`)
        planned.rewards.forEach((reward: any) => logs.push(`连签奖励 +${reward.score} 分${reward.description ? `（${reward.description}）` : ''}`))
        db.prepare('UPDATE accounts SET last_sign_date=? WHERE id=?').run(shanghaiDay(), accountId)
      } else {
        rejected++
        logs.push(`每日签到失败：${rsp?.msg || rsp?.code}`)
        if (rsp?.code === -99) markPlatformExpired(dailySource.useApp)
        if (rsp?.code === -98) enterAccountCooldown('每日签到')
      }
      if (isPauseRequested()) notePause()
    } else if (dailySource) logs.push(signedToday || (signedMask & (1 << (weekday - 1))) ? '每日签到：今日已完成' : '每日签到：今日已有受理记录，不再提交')
    else logs.push('每日签到：当前任务列表未返回签到任务')
    const hasServerSideAdTask = platforms.some(platform =>
      (Array.isArray(platform.data?.missions) ? platform.data.missions : [])
        .some((mission: any) => String(mission?.refId || '').trim() === SSV_VIDEO_MISSION_ID)
    )
    if (hasServerSideAdTask) {
      skipped++
      logs.push(`视频任务 ${SSV_VIDEO_MISSION_ID} 需广告平台回调确认，已跳过，请在官方客户端完成`)
    }
    const plan = planMissions(platforms)
    for (const [id, reason] of plan.deferred) logs.push(`任务 ${id}：${reason}，待核验`)
    unresolved += plan.deferred.size
    const work = rateLimitedUntil || pauseRequested ? [] : plan.work
    const totalRounds = work.reduce((sum, item) => sum + Math.max(0, item.total - item.completed), 0)
    let finishedRounds = 0
    missionLoop: for (let index = 0; index < work.length; index++) {
      const item = work[index]
      for (let round = item.completed + 1; round <= item.total; round++) {
        if (isPauseRequested()) {
          notePause()
          break missionLoop
        }
        if (expiredPlatforms.has(item.useApp)) break
        if (Date.now() >= deadline) throw new Error('任务执行已达到安全时限')
        const label = `${item.platform} · ${item.name} [${item.refId}]（${round}/${item.total}）`
        update(15 + Math.round((finishedRounds / Math.max(1, totalRounds)) * 70), label, gained)
        // All score writes, including check-in and missions, share one dynamic
        // global gate because every account leaves through the same server IP.
        let rsp: any
        try {
          rsp = await sendWithAdaptiveRateLimit(
            () => {
              writeUncertain = true
              return upstream.sendScore(account, item.refId, item.score, item.useApp, false, forceController.signal)
            },
            logs,
            label,
            0,
            pauseController.signal
          )
        } catch (error) {
          if (error instanceof ScoreGatePauseError) {
            notePause()
            break missionLoop
          }
          throw error
        }
        if (!Number.isInteger(rsp?.code)) throw new Error(`${label}响应不完整`)
        writeUncertain = false
        finishedRounds++
        if (rsp.code === 0) {
          accepted++
          gained += item.score
          logs.push(`${label}请求成功，预计 +${item.score} 分`)
        } else {
          rejected++
          logs.push(`${label}失败：${rsp?.msg || rsp?.code}`)
          if (rsp?.code === -99) markPlatformExpired(item.useApp)
        }
        if (rsp?.code === -98) enterAccountCooldown(`${item.platform} · ${item.name}`)
        if (isPauseRequested()) notePause()
        if (rsp?.code === -98 || pauseRequested) break missionLoop
        if (rsp.code !== 0) {
          if (round < item.total) logs.push(`任务 ${item.refId} 已被拒绝，停止剩余 ${item.total - round} 轮`)
          break
        }
      }
    }
    let verified: number | null = upstream.demo ? before + gained : null
    if (!upstream.demo) {
      try {
        const score = await upstream.accountScore(account, forceController.signal)
        checkReadThrottle(score)
        if (score?.code === 0) verified = availableScore(score.data)
        if (verified === null) logs.push(`积分核验暂不可用${score?.msg ? `：${score.msg}` : ''}`)
      } catch (error) {
        if (error instanceof ScoreThrottleError) scoreGate.deferFor(rateLimitRetryMs)
        logs.push(`积分核验暂不可用：${String((error as Error).message)}`)
      }
    }
    const now = Date.now()
    if (forceController.signal.aborted) throw new TaskPauseError()
    if (isPauseRequested()) notePause()
    const delta = verified === null ? null : verified - before
    const confirmed = delta === gained && accepted > 0 ? gained : 0
    logs.push(`请求受理 ${accepted}，拒绝 ${rejected}，平台跳过 ${skipped} 项，进度待核验 ${unresolved} 项，读取失败 ${unavailable} 端`)
    logs.push(`预计 +${gained} 分；可用积分 ${before} → ${verified ?? '未知'}，余额变化 ${delta ?? '未知'}`)
    if (verified !== null) {
      // Real daily totals come from the ledger, not a balance delta which may already be synced.
      const current = getAccountById(accountId)
      const prior = current?.last_score_sync && shanghaiDay(current.last_score_sync) === shanghaiDay(now) ? current.today_gained : 0
      db.prepare('UPDATE accounts SET available_score=?,today_gained=?,last_score_sync=?,updated_at=? WHERE id=?').run(verified, upstream.demo ? prior + confirmed : prior, now, now, accountId)
      refreshScoreExchangeReminder(accountId, verified)
      if (confirmed > 0 && upstream.demo) db.prepare(`INSERT OR IGNORE INTO ledger(account_id,external_id,kind,title,score_change,occurred_at,details) VALUES(?,?,?,?,?,?,?)`).run(accountId, `task-${runId}`, 'score', '每日积分任务（演示）', confirmed, now, JSON.stringify({ runId, demo: true }))
      if (!upstream.demo) {
        try {
          const snapshot = await syncAccountSnapshot(accountId, { wallet: false, bills: false, scores: true, force: true })
          if (snapshot.errors.length) logs.push('部分积分流水同步失败，请稍后核对')
        }
        catch (error) { logs.push(`积分流水同步待重试：${String((error as Error).message)}`) }
      }
    }
    if (forceController.signal.aborted) throw new TaskPauseError()
    if (isPauseRequested()) notePause()
    if (!pauseRequested && !rateLimitedUntil) db.prepare('DELETE FROM task_rate_cooldowns WHERE account_id=?').run(accountId)
    const [status, message] = pauseRequested ? ['paused', '已安全暂停，请核对已提交结果']
      : rateLimitedUntil ? ['pending', '受到频控，等待冷却']
      : !accepted && rejected ? ['failed', '本轮提交全部被拒绝']
      : delta === null || delta !== gained ? ['pending', '预计积分与余额变化尚未核对一致']
      : !accepted && (unresolved || unavailable) ? ['pending', '任务进度不完整，暂不重复提交']
      : rejected || unresolved || unavailable ? ['partial', '部分完成，请查看未完成原因']
      : accepted ? ['success', '可执行任务完成，余额变化已核对']
      : skipped ? ['skipped', '无其他可执行任务，视频需平台确认']
      : ['success', '今日无待执行任务']
    logs.push(message)
    db.prepare(`UPDATE task_runs SET status=?,progress=CASE WHEN ?='paused' THEN progress ELSE 100 END,gained=?,message=?,log=?,finished_at=? WHERE id=? AND status='running'`)
      .run(status, status, confirmed, message, JSON.stringify(logs), Date.now(), runId)
  } catch (error) {
    const paused = error instanceof TaskPauseError || error instanceof ScoreGatePauseError || isPauseRequested()
    const throttled = error instanceof ScoreThrottleError
    if (throttled) scoreGate.deferFor(rateLimitRetryMs)
    const pending = throttled || writeUncertain || accepted > 0
    const message = paused ? '已安全暂停，可从最新进度重新执行' : (error as Error).message + (pending ? '；请先核验，勿重复提交' : '')
    if (paused) notePause()
    else logs.push(message)
    db.prepare(`UPDATE task_runs SET status=?,gained=0,message=?,log=?,finished_at=? WHERE id=? AND status='running'`).run(paused ? 'paused' : pending ? 'pending' : 'failed', message, JSON.stringify(logs), Date.now(), runId)
  } finally {
    if (activeControls.get(accountId)?.runId === runId) {
      activeControls.delete(accountId)
      active.delete(accountId)
    }
  }
  return db.prepare('SELECT * FROM task_runs WHERE id=?').get(runId)
}

export function requestTaskPause(runId: number) {
  const row = db.prepare('SELECT id,account_id,status FROM task_runs WHERE id=?').get(runId) as { id: number; account_id: number; status: string } | undefined
  if (!row) throw new Error('任务记录不存在')
  if (row.status !== 'running') throw new Error('该任务当前不在运行中')
  const changed = db.prepare("UPDATE task_runs SET pause_requested=1,message='正在安全暂停' WHERE id=? AND status='running'").run(runId)
  if (!changed.changes) throw new Error('任务状态已变化，请刷新后重试')
  const control = activeControls.get(row.account_id)
  if (control?.runId === runId) control.pauseController.abort()
  return { runId, accountId: row.account_id, message: '暂停请求已提交；已发出的请求会先记录结果，然后停止后续任务' }
}

export function forceStopTask(runId: number) {
  const row = db.prepare('SELECT id,account_id,status,log FROM task_runs WHERE id=?').get(runId) as { id: number; account_id: number; status: string; log: string } | undefined
  if (!row) throw new Error('任务记录不存在')
  if (row.status !== 'running') throw new Error('该任务当前不在运行中')
  let logs: string[] = []
  try { logs = JSON.parse(row.log || '[]') } catch { /* Keep a valid replacement log. */ }
  logs.push('管理员已强制停止任务；未收到响应的上游请求结果可能需要下次同步确认')
  const stoppedAt = Date.now()
  const changed = db.transaction(() => {
    const result = db.prepare("UPDATE task_runs SET status='stopped',pause_requested=1,message='已强制停止，账号操作已释放',log=?,finished_at=? WHERE id=? AND status='running'").run(JSON.stringify(logs), stoppedAt, runId)
    if (result.changes) db.prepare('UPDATE task_rate_cooldowns SET auto_resume=0,updated_at=? WHERE account_id=?').run(stoppedAt, row.account_id)
    return result.changes
  })()
  if (!changed) throw new Error('任务状态已变化，请刷新后重试')
  const control = activeControls.get(row.account_id)
  if (control?.runId === runId) {
    control.pauseController.abort()
    control.forceController.abort()
    activeControls.delete(row.account_id)
    active.delete(row.account_id)
  }
  return { runId, accountId: row.account_id, message: '任务已强制停止，账号现在可以登录、重新认证或启动取水' }
}

export function taskRunAccount(runId: number) {
  const row = db.prepare('SELECT account_id,status FROM task_runs WHERE id=?').get(runId) as { account_id: number; status: string } | undefined
  if (!row) throw new Error('任务记录不存在')
  if (row.status === 'running') throw new Error('该任务仍在运行，请先暂停或等待完成')
  return row.account_id
}

function taskConcurrency() {
  // All managed accounts share the server's public egress IP. Keep complete
  // account runs serial even if an older environment requests concurrency.
  return 1
}

async function waitForIdleTaskSlot() {
  // A single admin run holds the only task slot; wait for it instead of
  // failing every remaining batch account with "another account is running".
  while (active.size > 0) await new Promise(resolve => setTimeout(resolve, 2_000))
}

async function runScheduledAccounts(accounts: AccountRow[], concurrency: number, source: TaskSource, startedAt: number) {
  let cursor = 0
  let completed = 0
  let failed = 0
  let partial = 0
  let pending = 0
  const count = (status?: string) => {
    if (status === 'failed') failed++
    else if (status === 'partial') partial++
    else if (status === 'success' || status === 'skipped') completed++
    else pending++
  }
  const worker = async () => {
    while (cursor < accounts.length) {
      const account = accounts[cursor++]
      await waitForIdleTaskSlot()
      // A run the admin started, paused or stopped while this batch waited
      // already handled the account; re-running it would undo a pause.
      const prior = db.prepare('SELECT status FROM task_runs WHERE account_id=? AND finished_at>=? ORDER BY id DESC LIMIT 1').get(account.id, startedAt) as { status: string } | undefined
      if (prior) {
        count(prior.status)
        continue
      }
      try {
        const result = await runTasks(account.id, source) as { status?: string } | undefined
        count(result?.status)
      } catch {
        failed++ // 单个账号失败不阻断其他账号。
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, accounts.length) }, () => worker()))
  return { completed, failed, partial, pending }
}

/**
 * 运行所有符合条件的账号。整批账号严格串行，每个账号内部也严格串行。
 * 同一进程最多允许一个批次，防止“立即运行”和定时触发重叠。
 */
export function runAllTasks(source: TaskSource = 'manual'): Promise<TaskBatchResult> {
  if (batchPromise) throw new Error('批量积分任务正在执行')
  const startedAt = Date.now()
  const accounts = allAccounts().filter(account => account.enabled && account.auto_tasks && account.auth_until > startedAt && (
    upstream.demo || (!!account.app_token && account.app_login_valid !== 0) || (!!account.user_token && account.user_login_valid !== 0)
  ))
  const promise = (async () => {
    try {
      const result = await runScheduledAccounts(accounts, taskConcurrency(), source, startedAt)
      return { source, eligible: accounts.length, ...result, startedAt, finishedAt: Date.now() }
    } finally {
      batchPromise = null
      batchSource = null
    }
  })()
  batchPromise = promise
  batchSource = source
  return promise
}

async function resumeCooledAccounts() {
  if (!schedulerStarted || !getTaskSchedule().enabled || batchPromise || active.size > 0) return
  const now = Date.now()
  const today = shanghaiDay(now)
  const ids = new Set((db.prepare(`SELECT account_id FROM task_rate_cooldowns
    WHERE retry_after<=? AND resume_day=? AND resume_count<=? AND auto_resume=1
    ORDER BY retry_after,account_id`).all(now, today, maxAutomaticResumesPerDay) as Array<{ account_id: number }>).map(row => row.account_id))
  if (!ids.size) return
  const accounts = allAccounts().filter(account => ids.has(account.id) && account.enabled && account.auto_tasks && account.auth_until > now)
  if (!accounts.length) return
  const startedAt = Date.now()
  const promise = (async () => {
    try {
      const result = await runScheduledAccounts(accounts, 1, 'recovery', startedAt)
      return { source: 'recovery' as const, eligible: accounts.length, ...result, startedAt, finishedAt: Date.now() }
    } finally {
      batchPromise = null
      batchSource = null
      if (scheduleDeferred) {
        scheduleDeferred = false
        setTimeout(runDeferredSchedule, 0).unref()
      }
    }
  })()
  batchPromise = promise
  batchSource = 'recovery'
  await promise
}

function runDeferredSchedule() {
  try {
    if (!schedulerStarted || !getTaskSchedule().enabled) return
    void runAllTasks('schedule').catch(error => console.error('deferred scheduled task batch failed', error))
  } catch (error) {
    console.warn('deferred scheduled task batch skipped', (error as Error).message)
  }
}

export function getTaskSchedule(): TaskSchedule {
  const row = db.prepare('SELECT cron,enabled,interval_seconds FROM task_settings WHERE id=1').get() as { cron: string; enabled: number; interval_seconds: number } | undefined
  if (!row) throw new Error('积分任务计划配置不存在')
  return {
    cron: validateTaskCron(row.cron),
    enabled: !!row.enabled,
    intervalSeconds: validateTaskInterval(Number(row.interval_seconds))
  }
}

/** 保存后立即重建计划；配置保存在 SQLite 中，容器重启后继续生效。 */
export function updateTaskSchedule(expression: string, enabled: boolean, intervalSeconds = getTaskSchedule().intervalSeconds): TaskSchedule {
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须为布尔值')
  const normalized = validateTaskCron(expression)
  const interval = validateTaskInterval(intervalSeconds)
  db.prepare(`INSERT INTO task_settings(id,cron,enabled,interval_seconds,updated_at) VALUES(1,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET cron=excluded.cron,enabled=excluded.enabled,interval_seconds=excluded.interval_seconds,updated_at=excluded.updated_at`)
    .run(normalized, Number(enabled), interval, Date.now())
  scoreGate.setMinIntervalMs(upstream.demo ? 0 : interval * 1000)
  rebuildScheduler()
  return getTaskSchedule()
}

function rebuildScheduler() {
  schedulerTask?.destroy()
  schedulerTask = null
  if (!schedulerStarted) return
  const schedule = getTaskSchedule()
  if (!schedule.enabled) return
  schedulerTask = cron.schedule(schedule.cron, () => {
    if (batchPromise && batchSource === 'recovery') {
      // The recovery batch only covers cooled-down accounts; run the full daily
      // plan right after it instead of losing it for every other account.
      scheduleDeferred = true
      console.warn('scheduled task batch deferred until the cooldown recovery batch finishes')
      return
    }
    try {
      void runAllTasks('schedule').catch(error => console.error('scheduled task batch failed', error))
    } catch (error) {
      console.warn('scheduled task batch skipped', (error as Error).message)
    }
  }, { timezone: taskTimezone })
}

export function startScheduler() {
  if (schedulerStarted) return {
    get expression() { return getTaskSchedule().cron },
    get enabled() { return getTaskSchedule().enabled },
    stop: stopScheduler
  }
  schedulerStarted = true
  rebuildScheduler()
  cooldownRecoveryTimer = setInterval(() => {
    void resumeCooledAccounts().catch(error => console.error('score cooldown recovery failed', error))
  }, 5 * 60_000)
  cooldownRecoveryTimer.unref()
  void resumeCooledAccounts().catch(error => console.error('initial score cooldown recovery failed', error))
  return {
    get expression() { return getTaskSchedule().cron },
    get enabled() { return getTaskSchedule().enabled },
    stop: stopScheduler
  }
}

function stopScheduler() {
  schedulerStarted = false
  schedulerTask?.destroy()
  schedulerTask = null
  if (cooldownRecoveryTimer) clearInterval(cooldownRecoveryTimer)
  cooldownRecoveryTimer = null
}

export function activeTaskIds() { return new Set(active) }
