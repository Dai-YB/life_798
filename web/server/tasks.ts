import cron from 'node-cron'
import { accountSecret, allAccounts, db, getAccountById, refreshScoreExchangeReminder, setScoreLoginValidity, type AccountRow } from './db.js'
import { hasScoreAccess, scoreSources } from './login-state.js'
import { availableScore, ScoreThrottleError, SSV_VIDEO_MISSION_ID, shanghaiWeekday, upstream } from './upstream.js'
import { planMissions, type PlatformData } from './task-plan.js'
import { ScoreGatePauseError, ScoreSubmissionGate } from './score-rate-gate.js'
import { claimJournal, confirmedRounds, pendingCheck, shanghaiDay, verifyCheck, type Claim } from './task-evidence.js'

const active = new Set<number>()
const activeControls = new Map<number, { runId: number; pauseController: AbortController; forceController: AbortController }>()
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

export function runTasks(accountId: number, source: TaskSource = 'manual', verifyRunId?: number) {
  if (active.has(accountId)) throw new Error('该账号的任务正在执行')
  if (active.size > 0) throw new Error('另一个账号的积分任务正在执行；多账号按顺序串行处理')
  const row = getAccountById(accountId)
  if (!row || !row.enabled) throw new Error('账号不可用')
  if (row.auth_until < Date.now()) throw new Error('账号授权已到期')
  const now = Date.now()
  let cooldown = db.prepare('SELECT retry_after,resume_count,resume_day FROM task_rate_cooldowns WHERE account_id=?').get(accountId) as { retry_after: number; resume_count: number; resume_day: string } | undefined
  const today = shanghaiDay(now)
  const check = pendingCheck(accountId, today)
  if (verifyRunId !== undefined && check?.run_id !== verifyRunId) throw new Error('该记录已核验、已跨日或缺少提交基线，未重新发送任务')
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
  const runId = db.transaction(() => {
    const tokenRefresh = db.prepare('SELECT 1 FROM token_refresh_locks l JOIN accounts a ON a.phone=l.phone WHERE a.id=?').get(accountId)
    if (tokenRefresh) throw new Error('该账号正在更新登录状态，请稍后运行积分任务')
    const waterActive = db.prepare(`SELECT 1 FROM water_sessions WHERE account_id=? AND status IN ('starting','running','stopping','reconciling','settlement_pending')`).get(accountId)
    if (waterActive) throw new Error('该账号正在取水或核验账单，请稍后运行积分任务')
    const exchangeActive = db.prepare("SELECT 1 FROM score_exchanges WHERE account_id=? AND status IN ('preparing','pending')").get(accountId)
    if (exchangeActive) throw new Error('该账号正在兑换积分或核验兑换账单，请稍后运行积分任务')
    if (check) {
      const result = db.prepare(`UPDATE task_runs SET status='running',progress=90,message='仅核验已发送的请求，不重复领取',pause_requested=0,finished_at=NULL
        WHERE id=? AND account_id=? AND status<>'running'`).run(check.run_id, accountId)
      if (!result.changes) throw new Error('任务状态已变化，请刷新后重试')
      return check.run_id
    }
    return Number(db.prepare(`INSERT INTO task_runs(account_id,status,source,progress,message,log,pause_requested,started_at) VALUES(?,?,?,?,?,?,0,?)`).run(accountId, 'running', source, 2, '正在读取任务', '[]', now).lastInsertRowid)
  })()
  const pauseController = new AbortController()
  const forceController = new AbortController()
  active.add(accountId)
  activeControls.set(accountId, { runId, pauseController, forceController })
  return executeTasks(row, runId, today, pauseController, forceController, check)
}

class TaskPauseError extends Error {
  constructor() {
    super('任务已安全暂停')
    this.name = 'TaskPauseError'
  }
}

async function executeTasks(row: AccountRow, runId: number, day: string, pauseController: AbortController, forceController: AbortController, check: ReturnType<typeof pendingCheck>) {
  const accountId = row.id
  const logs: string[] = []
  const update = (progress: number, message: string) => db.prepare("UPDATE task_runs SET progress=?,message=?,log=? WHERE id=? AND status='running'").run(progress, message, JSON.stringify(logs), runId)
  let gained = 0
  let accepted = 0, rejected = 0, skipped = 0, unresolved = 0
  let rateLimitedUntil = 0
  let rateLimitResumeCount = 0
  let pauseRequested = false
  let pauseLogged = false
  const deadline = Date.now() + taskDeadlineMs
  // useApp flags of platforms whose token upstream rejected (-99) during this run.
  const expiredPlatforms = new Set<boolean>()
  const isPauseRequested = () => pauseController.signal.aborted || forceController.signal.aborted || !!(db.prepare('SELECT pause_requested FROM task_runs WHERE id=?').get(runId) as { pause_requested: number } | undefined)?.pause_requested
  const notePause = () => {
    forceController.signal.throwIfAborted()
    if (!pauseLogged) logs.push('已收到安全暂停请求；停止后续领取，并核验已经提交的结果')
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
  const finish = db.transaction((status: string, message: string, confirmed: number) => {
    forceController.signal.throwIfAborted()
    logs.push(message)
    const changed = db.prepare(`UPDATE task_runs SET status=?,progress=CASE WHEN ?='paused' THEN progress ELSE 100 END,gained=?,message=?,log=?,finished_at=? WHERE id=? AND status='running'`)
      .run(status, status, confirmed, message, JSON.stringify(logs), Date.now(), runId)
    if (changed.changes && confirmed > 0 && !upstream.demo) {
      db.prepare('UPDATE task_score_checks SET confirmed_at=? WHERE run_id=? AND confirmed_at IS NULL').run(Date.now(), runId)
    }
  })
  try {
    if (check) {
      const prior = db.prepare('SELECT log FROM task_runs WHERE id=?').pluck().get(runId)
      try { logs.push(...JSON.parse(String(prior)).slice(-150)) } catch { /* Historical logs are not proof. */ }
      logs.push('只读核验原任务，未发送领取请求')
      const confirmed = await verifyCheck(check, forceController.signal, logs)
      forceController.signal.throwIfAborted()
      if (isPauseRequested()) notePause()
      if (!confirmed) db.prepare('UPDATE task_rate_cooldowns SET auto_resume=0 WHERE account_id=?').run(accountId)
      if (pauseRequested) finish('paused', confirmed ? '已安全暂停，已发请求已核对' : '已安全暂停，已发请求待核验', confirmed)
      else if (!confirmed) finish('pending', '进度、对应流水或余额仍待核验，不重复提交', 0)
      else if (check.partial) finish('partial', '已核对已发请求，本轮未全部完成', confirmed)
      else finish('success', '进度、对应流水和余额已核对', confirmed)
      return db.prepare('SELECT * FROM task_runs WHERE id=?').get(runId)
    }
    const account = accountSecret(row)
    const platforms: PlatformData[] = []
    const sources = upstream.demo ? [true] : scoreSources(account)
    const labelFor = (useApp: boolean) => useApp ? 'App 积分' : '旧积分'
    const markPlatformExpired = (useApp: boolean, checkedAt: number) => {
      if (expiredPlatforms.has(useApp) || forceController.signal.aborted) return
      setScoreLoginValidity(account, useApp, false, checkedAt)
      expiredPlatforms.add(useApp)
      logs.push(`${labelFor(useApp)}登录已失效，跳过该端剩余任务，请先核验登录状态`)
    }
    if (!sources.length) throw new Error('没有可用的积分登录，请先核验登录状态')
    // A safe pause may cancel preflight reads, never a claim already in flight.
    const preflight = AbortSignal.any([pauseController.signal, forceController.signal])
    for (const useApp of sources) {
      stopBeforeFirstWrite()
      const checkedAt = Date.now(), label = labelFor(useApp)
      try {
        const rsp = await upstream.taskData(account, useApp, preflight)
        stopBeforeFirstWrite()
        checkReadThrottle(rsp)
        if (rsp?.code === 0) {
          setScoreLoginValidity(account, useApp, true, checkedAt)
          platforms.push({ useApp, label, data: rsp.data })
        } else if (rsp?.code === -99) markPlatformExpired(useApp, checkedAt)
        else logs.push(`${label}：${rsp?.msg || `读取任务失败（${rsp?.code}）`}`)
      } catch (e) {
        if (e instanceof ScoreThrottleError || e instanceof TaskPauseError) throw e
        logs.push(`${label}：${String((e as Error).message)}`)
      }
    }
    stopBeforeFirstWrite()
    if (!platforms.length) throw new Error('没有可读取的任务列表，请查看各端错误')
    const unavailable = sources.length - platforms.length
    const knownScores = new Set(platforms.map(platform => availableScore(platform.data)).filter(value => value !== null))
    if (knownScores.size !== 1 || platforms.some(platform => availableScore(platform.data) === null)) {
      const reason = knownScores.size > 1 ? '双端可用积分不一致' : '无法确认执行前的可用积分'
      logs.push(`${reason}，未提交任务，等待核验`)
      db.prepare("UPDATE task_runs SET status='pending',message=?,log=?,finished_at=? WHERE id=? AND status='running'")
        .run(reason, JSON.stringify(logs), Date.now(), runId)
      return db.prepare('SELECT * FROM task_runs WHERE id=?').get(runId)
    }
    const before = [...knownScores][0]
    const journal = claimJournal(runId, accountId, day, before, platforms)
    const verifiedRounds = confirmedRounds(accountId, day)
    const submit = async (claim: Claim) => {
      forceController.signal.throwIfAborted()
      if (isPauseRequested()) throw new TaskPauseError()
      if (claim.at >= deadline || claim.at >= row.auth_until) throw new Error('已达到任务或授权时限，停止提交')
      journal.beforeSend(claim)
      const response = await upstream.sendScore(account, claim.refId, claim.parts?.[0] ?? claim.score, claim.useApp, !!claim.dailyBit, forceController.signal)
      forceController.signal.throwIfAborted()
      if (!Number.isInteger(response?.code)) throw new Error('积分响应不完整')
      if (response.code !== 0) journal.rejected()
      return response
    }
    const signedMask = platforms.reduce((mask, platform) => mask | Number(platform.data?.accScoreRsp?.daily?.week || 0), 0)
    const dailySource = platforms.find(platform => String(platform.data?.dailyRSP?.adId || '').trim())
    const daily = dailySource?.data?.dailyRSP
    const weekday = shanghaiWeekday()
    const dailyAdId = String(daily?.adId || '').trim()
    const signedToday = verifiedRounds.has(dailyAdId) || platforms.some(platform => Number(platform.data?.__todayDone?.[dailyAdId] || 0) > 0)
    const dailyKnown = dailySource?.data?.__historyComplete === true || /^\d+$/.test(String(dailySource?.data?.accScoreRsp?.daily?.week))
    if (dailyAdId === SSV_VIDEO_MISSION_ID) {
      skipped++
      logs.push('签到条目要求广告平台确认，已跳过')
    } else if (dailySource && !signedToday && row.last_sign_date !== shanghaiDay() && !dailyKnown) {
      unresolved++
      logs.push('签到状态未知，暂不提交')
    } else if (dailySource && dailyAdId && !signedToday && (signedMask & (1 << (weekday - 1))) === 0 && row.last_sign_date !== shanghaiDay()) {
      update(10, '正在签到')
      const planned = dailyReward(dailySource.data, signedMask, weekday)
      const parts: number[] = [planned.base, ...planned.rewards.map((reward: { score: number }) => reward.score)]
      if (!parts.every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('签到奖励分值无效，未提交')
      const points = parts.reduce((sum, score) => sum + score, 0)
      let submittedAt = 0
      const rsp = await sendWithAdaptiveRateLimit(
        () => {
          submittedAt = Date.now()
          return submit({ refId: dailyAdId, useApp: dailySource.useApp, score: points, parts, round: 1, at: submittedAt, dailyBit: 1 << (weekday - 1) })
        },
        logs,
        '每日签到',
        0,
        pauseController.signal
      )
      forceController.signal.throwIfAborted()
      if (rsp.code === 0) {
        accepted++
        gained += points; logs.push(`每日签到请求成功，预计 +${points} 分，等待最终核验`)
        planned.rewards.forEach((reward: any) => logs.push(`连签奖励 +${reward.score} 分${reward.description ? `（${reward.description}）` : ''}`))
        db.prepare('UPDATE accounts SET last_sign_date=? WHERE id=?').run(day, accountId)
      } else {
        rejected++
        logs.push(`每日签到失败：${rsp?.msg || rsp?.code}`)
        if (rsp?.code === -99) markPlatformExpired(dailySource.useApp, submittedAt)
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
    const plan = planMissions(platforms, verifiedRounds, dailyAdId)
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
        update(15 + Math.round((finishedRounds / Math.max(1, totalRounds)) * 70), label)
        // All score writes, including check-in and missions, share one dynamic
        // global gate because every account leaves through the same server IP.
        let rsp: any, submittedAt = 0
        try {
          rsp = await sendWithAdaptiveRateLimit(
            () => {
              submittedAt = Date.now()
              return submit({ refId: item.refId, useApp: item.useApp, round, score: item.score, at: submittedAt })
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
        forceController.signal.throwIfAborted()
        finishedRounds++
        if (rsp.code === 0) {
          accepted++
          gained += item.score
          logs.push(`${label}请求成功，预计 +${item.score} 分`)
        } else {
          rejected++
          logs.push(`${label}失败：${rsp?.msg || rsp?.code}`)
          if (rsp?.code === -99) markPlatformExpired(item.useApp, submittedAt)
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
    forceController.signal.throwIfAborted()
    let confirmed = 0
    logs.push(`请求受理 ${accepted}，拒绝 ${rejected}，平台跳过 ${skipped} 项，进度待核验 ${unresolved} 项，读取失败 ${unavailable} 端`)
    if (upstream.demo && accepted) {
      const now = Date.now(), verified = before + gained
      confirmed = gained
      const current = getAccountById(accountId)
      const prior = current?.last_score_sync && shanghaiDay(current.last_score_sync) === shanghaiDay(now) ? current.today_gained : 0
      db.prepare('UPDATE accounts SET available_score=?,today_gained=?,last_score_sync=?,updated_at=? WHERE id=?').run(verified, prior + confirmed, now, now, accountId)
      refreshScoreExchangeReminder(accountId, verified)
      db.prepare(`INSERT OR IGNORE INTO ledger(account_id,external_id,kind,title,score_change,occurred_at,details) VALUES(?,?,?,?,?,?,?)`).run(accountId, `task-${runId}`, 'score', '每日积分任务（演示）', confirmed, now, JSON.stringify({ runId, demo: true }))
    } else if (accepted) {
      update(90, '正在核验任务进度、对应流水和可用余额')
      db.prepare('UPDATE task_score_checks SET partial=? WHERE run_id=?').run(Number(!!(pauseRequested || rejected || unresolved || unavailable)), runId)
      const intent = pendingCheck(accountId, day)
      if (!intent || intent.run_id !== runId) throw new Error('缺少本轮核验基线')
      confirmed = await verifyCheck(intent, forceController.signal, logs)
    }
    if (forceController.signal.aborted) throw new TaskPauseError()
    if (isPauseRequested()) notePause()
    if (!pauseRequested && !rateLimitedUntil) db.prepare('DELETE FROM task_rate_cooldowns WHERE account_id=?').run(accountId)
    const [status, message] = pauseRequested ? ['paused', accepted && !confirmed ? '已安全暂停，已发请求待核验' : '已安全暂停']
      : rateLimitedUntil ? ['pending', '受到频控，等待冷却']
      : !accepted && rejected ? ['failed', '本轮提交全部被拒绝']
      : accepted && !confirmed ? ['pending', '进度、对应流水或余额待核验，不重复提交']
      : !accepted && (unresolved || unavailable) ? ['pending', '任务进度不完整，暂不重复提交']
      : rejected || unresolved || unavailable ? ['partial', '部分完成，请查看未完成原因']
      : accepted ? ['success', upstream.demo ? '演示任务完成' : '进度、对应流水和余额已核对']
      : skipped ? ['skipped', '无其他可执行任务，视频需平台确认']
      : ['success', '今日无待执行任务']
    finish(status, message, confirmed)
  } catch (error) {
    // A stopped run can already be under read-only verification by a new controller.
    if (forceController.signal.aborted) return db.prepare('SELECT * FROM task_runs WHERE id=?').get(runId)
    const paused = error instanceof TaskPauseError || error instanceof ScoreGatePauseError || isPauseRequested()
    const throttled = error instanceof ScoreThrottleError
    if (throttled) scoreGate.deferFor(rateLimitRetryMs)
    const submitted = !!pendingCheck(accountId, day)
    const pending = throttled || submitted || accepted > 0
    if (submitted) db.prepare('UPDATE task_rate_cooldowns SET auto_resume=0 WHERE account_id=?').run(accountId)
    const message = paused ? (submitted ? '已安全暂停，已发请求待核验' : '已安全暂停') : (error as Error).message + (pending ? '；请先核验，勿重复提交' : '')
    if (paused) notePause()
    else logs.push(message)
    db.prepare(`UPDATE task_runs SET status=?,gained=0,message=?,log=?,finished_at=? WHERE id=? AND status='running'`).run(paused ? 'paused' : pending ? 'pending' : 'failed', message, JSON.stringify(logs), Date.now(), runId)
  } finally {
    if (activeControls.get(accountId)?.forceController === forceController) {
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
  const accounts = allAccounts().filter(account => account.enabled && account.auto_tasks && account.auth_until > startedAt && (upstream.demo || hasScoreAccess(account)))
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
  const accounts = allAccounts().filter(account => ids.has(account.id) && account.enabled && account.auto_tasks && account.auth_until > now && (upstream.demo || hasScoreAccess(account)))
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
