import cron from 'node-cron'
import { accountSecret, allAccounts, db, getAccountById, type AccountRow } from './db.js'
import { upstream } from './upstream.js'

const active = new Set<number>()
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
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

function missionList(data: any, platform: '积分端' | '用水端') {
  const done = new Map<string, number>()
  for (const item of data?.accScoreRsp?.limits || []) done.set(String(item.refId), Number(item.limit) === -1 ? Infinity : Number(item.limit || 0))
  return (data?.missions || []).flatMap((mission: any) => {
    const refId = String(mission.refId || '')
    const name = String(mission.name || mission.title || '积分任务')
    const completed = Math.max(done.get(refId) || 0, Number(data?.__todayDone?.[refId] || 0))
    const limit = Math.max(0, Number(mission.limit || 0) - completed)
    if (!refId || Number(mission.score) <= 0 || limit <= 0 || /免费权益|借贷|贷款/.test(name)) return []
    return Array.from({ length: Math.min(limit, 10) }, (_, index) => ({ refId, name, score: Number(mission.score), platform, index: index + 1, total: limit }))
  })
}

export async function runTasks(accountId: number, source: 'manual' | 'schedule' = 'manual') {
  if (active.has(accountId)) throw new Error('该账号的任务正在执行')
  const row = getAccountById(accountId)
  if (!row || !row.enabled) throw new Error('账号不可用')
  if (row.auth_until < Date.now()) throw new Error('账号授权已到期')
  active.add(accountId)
  const insert = db.prepare(`INSERT INTO task_runs(account_id,status,source,progress,message,log,started_at) VALUES(?,?,?,?,?,?,?)`).run(accountId, 'running', source, 2, '正在读取任务', '[]', Date.now())
  const runId = Number(insert.lastInsertRowid)
  const logs: string[] = []
  const update = (progress: number, message: string, gained = 0) => db.prepare('UPDATE task_runs SET progress=?,message=?,gained=?,log=? WHERE id=?').run(progress, message, gained, JSON.stringify(logs), runId)
  let gained = 0
  try {
    const account = accountSecret(row)
    const platforms: Array<{ useApp: boolean; label: '积分端' | '用水端'; data: any }> = []
    if (account.userToken || upstream.demo) {
      try { const rsp = await upstream.taskData(account, false); if (rsp?.code === 0) platforms.push({ useApp: false, label: '积分端', data: rsp.data }) } catch (e) { logs.push(`积分端：${String((e as Error).message)}`) }
    }
    if (account.appToken || upstream.demo) {
      try { const rsp = await upstream.taskData(account, true); if (rsp?.code === 0) platforms.push({ useApp: true, label: '用水端', data: rsp.data }) } catch (e) { logs.push(`用水端：${String((e as Error).message)}`) }
    }
    if (!platforms.length) throw new Error('两个登录端都无法读取任务，请重新验证')
    const before = Math.max(...platforms.map(p => Number(
      p.data?.accScoreRsp?.validScore ?? p.data?.accScoreRsp?.score ?? p.data?.accScoreRsp?.totalScore ?? 0
    )), row.available_score)
    const primary = platforms[0]
    const daily = primary.data?.dailyRSP
    const weekday = ((new Date().getDay() + 6) % 7) + 1
    const signedMask = Number(primary.data?.accScoreRsp?.daily?.week || 0)
    const signedToday = Number(primary.data?.__todayDone?.[String(daily?.adId || '')] || 0) > 0
    if (daily?.adId && !signedToday && (signedMask & (1 << (weekday - 1))) === 0 && row.last_sign_date !== today()) {
      update(10, '正在签到', gained)
      const planned = dailyReward(primary.data, signedMask, weekday)
      const rsp = await sendWithSingleRateLimitRetry(
        () => upstream.sendScore(account, String(daily.adId), planned.base, primary.useApp, true),
        logs,
        '每日签到'
      )
      if (rsp?.code === 0) {
        const points = planned.base + planned.rewards.reduce((sum: number, reward: any) => sum + reward.score, 0)
        gained += points; logs.push(`每日签到请求成功，预计 +${points} 分，等待最终核验`)
        planned.rewards.forEach((reward: any) => logs.push(`连签奖励 +${reward.score} 分${reward.description ? `（${reward.description}）` : ''}`))
        db.prepare('UPDATE accounts SET last_sign_date=? WHERE id=?').run(today(), accountId)
      } else logs.push(`每日签到失败：${rsp?.msg || rsp?.code}`)
      if (!upstream.demo) await wait(missionGapMs)
    } else logs.push('每日签到：今日已完成')
    const seen = new Set<string>()
    const work = platforms.flatMap(p => missionList(p.data, p.label)).filter(item => !seen.has(item.refId) && seen.add(item.refId)).slice(0, 30)
    for (let index = 0; index < work.length; index++) {
      const item = work[index]
      const useApp = item.platform === '用水端'
      update(15 + Math.round((index / Math.max(1, work.length)) * 70), `${item.platform} · ${item.name}`, gained)
      const rsp = await sendWithSingleRateLimitRetry(
        () => upstream.sendScore(account, item.refId, item.score, useApp),
        logs,
        `${item.platform} · ${item.name}`
      )
      if (rsp?.code === 0) { gained += item.score; logs.push(`${item.platform} · ${item.name} 请求成功，预计 +${item.score} 分`) }
      else logs.push(`${item.platform} · ${item.name} 失败：${rsp?.msg || rsp?.code}`)
      if (!upstream.demo) await wait(missionGapMs)
    }
    let verified = before + gained
    try {
      if (upstream.demo) throw new Error('demo-local-verification')
      const score = await upstream.accountScore(account)
      verified = Number(score?.data?.validScore ?? score?.data?.totalScore ?? verified)
      gained = Math.max(0, verified - before)
    } catch { if (!upstream.demo) logs.push('积分核验暂不可用，保留任务响应结果') }
    const now = Date.now()
    db.prepare('UPDATE accounts SET available_score=?,today_gained=?,last_score_sync=?,updated_at=? WHERE id=?').run(verified, gained, now, now, accountId)
    if (gained > 0) db.prepare(`INSERT OR IGNORE INTO ledger(account_id,external_id,kind,title,score_change,occurred_at,details) VALUES(?,?,?,?,?,?,?)`).run(accountId, `task-${runId}`, 'score', '每日积分任务', gained, now, JSON.stringify({ runId }))
    logs.push(`已核验，本次增加 ${gained} 分`)
    db.prepare(`UPDATE task_runs SET status='success',progress=100,gained=?,message=?,log=?,finished_at=? WHERE id=?`).run(gained, '全部任务已完成', JSON.stringify(logs), now, runId)
  } catch (error) {
    logs.push((error as Error).message)
    db.prepare(`UPDATE task_runs SET status='failed',message=?,log=?,finished_at=? WHERE id=?`).run((error as Error).message, JSON.stringify(logs), Date.now(), runId)
  } finally { active.delete(accountId) }
  return db.prepare('SELECT * FROM task_runs WHERE id=?').get(runId)
}

export function startScheduler() {
  const expression = process.env.TASK_CRON || '15 9 * * *'
  cron.schedule(expression, () => {
    for (const account of allAccounts()) {
      if (account.enabled && account.auto_tasks && account.auth_until > Date.now()) void runTasks(account.id, 'schedule').catch(() => {})
    }
  }, { timezone: 'Asia/Shanghai' })
  return expression
}

export function activeTaskIds() { return new Set(active) }
