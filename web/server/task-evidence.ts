import { accountSecret, db, getAccountById, setScoreLoginValidity } from './db.js'
import { readTaskEvidence, scoreEntries } from './sync.js'
import type { PlatformData } from './task-plan.js'
import { availableScore, ScoreThrottleError, upstream } from './upstream.js'

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' })
export const shanghaiDay = (time = Date.now()) => dayFormat.format(time)

export type Claim = {
  refId: string; useApp: boolean; round: number; score: number; at: number
  dailyBit?: number; parts?: number[]
}
type CheckRow = {
  run_id: number; account_id: number; day: string; opening_balance: number
  baseline: string; claims: string; partial: number
}

export function pendingCheck(accountId: number, day = shanghaiDay()) {
  return db.prepare('SELECT * FROM task_score_checks WHERE account_id=? AND day=? AND confirmed_at IS NULL')
    .get(accountId, day) as CheckRow | undefined
}

// Once a round has been verified, a stale mission list must not reopen it.
export function confirmedRounds(accountId: number, day: string) {
  const rounds = new Map<string, number>()
  const rows = db.prepare('SELECT claims FROM task_score_checks WHERE account_id=? AND day=? AND confirmed_at IS NOT NULL').all(accountId, day) as { claims: string }[]
  for (const row of rows) {
    for (const claim of JSON.parse(row.claims) as Claim[]) {
      rounds.set(claim.refId, Math.max(rounds.get(claim.refId) ?? 0, claim.round))
    }
  }
  return rounds
}

// Synchronous write-ahead intent: a process exit or lost response must never
// turn a possibly accepted write into a new claim on the next run.
export function claimJournal(runId: number, accountId: number, day: string, opening: number, platforms: PlatformData[]) {
  const baseline = new Set<string>()
  for (const platform of platforms) {
    for (const entry of scoreEntries({ data: platform.data.__scoreHistory })) baseline.add(entry.externalId)
  }
  const known = db.prepare("SELECT external_id FROM ledger WHERE account_id=? AND kind='score' AND occurred_at>=?")
    .all(accountId, Date.now() - 86400000) as { external_id: string }[]
  for (const item of known) baseline.add(item.external_id)
  const ids = JSON.stringify([...baseline])
  const claims: Claim[] = []
  const save = () => {
    if (upstream.demo) return
    if (!claims.length) {
      db.prepare('DELETE FROM task_score_checks WHERE run_id=? AND confirmed_at IS NULL').run(runId)
      return
    }
    db.prepare(`INSERT INTO task_score_checks(run_id,account_id,day,opening_balance,baseline,claims) VALUES(?,?,?,?,?,?)
      ON CONFLICT(run_id) DO UPDATE SET claims=excluded.claims`).run(runId, accountId, day, opening, ids, JSON.stringify(claims))
  }
  return {
    beforeSend(claim: Claim) {
      if (shanghaiDay(claim.at) !== day) throw new Error('已跨上海自然日，本轮停止提交')
      if (!Number.isSafeInteger(claim.score) || claim.score <= 0) throw new Error('任务分值无效，本轮停止提交')
      claims.push(claim)
      save()
    },
    rejected() {
      // Only a definite upstream refusal (including -98 before a backoff)
      // releases the last intent. Exceptions and malformed replies keep it.
      claims.pop()
      save()
    }
  }
}

// null means this source did not report progress. A reported zero is not
// missing and may not be overridden using ledger counts or a different login.
function progressReached(data: any, claim: Claim): boolean | null {
  if (claim.dailyBit) {
    const mask = data?.daily?.week
    return /^\d+$/.test(String(mask)) && Number.isSafeInteger(Number(mask)) && Number(mask) <= 127
      ? (Number(mask) & claim.dailyBit) !== 0 : null
  }
  const item = Array.isArray(data?.limits) && data.limits.find((item: any) => String(item?.refId ?? '').trim() === claim.refId)
  const count = Number(item?.limit)
  if (!/^-?\d+$/.test(String(item?.limit)) || !Number.isSafeInteger(count)) return null
  return count < 0 || count >= claim.round
}

export async function verifyCheck(check: CheckRow, force: AbortSignal, logs: string[]) {
  // A slow ledger must not hold the account for minutes across multiple pages.
  // Only read calls are timed out here; the durable intent remains pending.
  const signal = AbortSignal.any([force, AbortSignal.timeout(15000)])
  const claims = JSON.parse(check.claims) as Claim[]
  const expected = claims.reduce((sum, item) => sum + item.score, 0)
  const prior = new Set<string>(JSON.parse(check.baseline))
  const { balance, entries, progress } = await readTaskEvidence(check.account_id, signal)
  signal.throwIfAborted()
  const missing = new Set(claims.filter(c => progress.has(c.useApp) && progressReached(progress.get(c.useApp), c) === null).map(c => c.useApp))
  const supplemental = new Map<boolean, any>()
  for (const useApp of missing) {
    const row = getAccountById(check.account_id)
    if (!row || balance === null) break
    const account = accountSecret(row), checkedAt = Date.now()
    const response = await upstream.missionList(account, useApp, signal)
    signal.throwIfAborted()
    if (response?.code === -98) throw new ScoreThrottleError('积分进度查询受限')
    if (response?.code === -99) setScoreLoginValidity(account, useApp, false, checkedAt)
    if (response?.code === 0 && availableScore(response.data) === balance) supplemental.set(useApp, response.data?.accScoreRsp)
  }
  const now = Date.now()
  const progressOk = shanghaiDay(now) === check.day && claims.every(c =>
    progressReached(progress.get(c.useApp), c) ?? progressReached(supplemental.get(c.useApp), c))
  const fresh = [...entries].filter(([id, r]) => !prior.has(id) && !r.isExpense && r.score > 0 &&
    r.time !== null && r.time <= now && shanghaiDay(r.time) === check.day).map(([, r]) => r)
  // Match the most constrained (latest) requests first. Each ledger identity
  // can pay for one round only, even if it showed up on two pages or logins.
  const ledgerOk = claims.reverse().every(c => {
    const take = (score: number) => {
      const index = fresh.findIndex(r => r.adId === c.refId && r.score === score && r.time !== null &&
        (r.time >= c.at || r.time === Math.floor(c.at / 1000) * 1000))
      if (index < 0) return false
      fresh.splice(index, 1)
      return true
    }
    return take(c.score) || (c.parts && c.parts.length > 1 && c.parts.every(take))
  })
  const balanceOk = balance !== null && balance - check.opening_balance === expected
  logs.push(`预计 +${expected} 分；可用积分 ${check.opening_balance} → ${balance ?? '未知'}；进度${progressOk ? '一致' : '待核验'}，对应流水${ledgerOk ? '一致' : '待核验'}，余额变化${balanceOk ? '一致' : '待核验'}`)
  return progressOk && ledgerOk && balanceOk ? expected : 0
}
