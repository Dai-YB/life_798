import { createHash } from 'node:crypto'
import { accountSecret, db, getAccountById, refreshScoreExchangeReminder, setLoginValidity, setScoreLoginValidity, type AccountRow, type AccountSecret } from './db.js'
import {
  estimateWaterMl,
  parseBillDetail,
  parseBillList,
  parseScoreRecords,
  parseWalletOwner,
  type BillDetail,
  type BillListRecord,
  type ScoreRecord
} from './upstream-data.js'
import { availableScore, ScoreThrottleError, upstream } from './upstream.js'
import { scoreChannel, scoreSources, type LoginChannel } from './login-state.js'
import { waterBillOwner, type WaterBillSession } from './water-bill-matching.js'

export interface SyncAccountOptions {
  /** Reserved for callers that bypass an outer freshness cache. In-flight work is still shared. */
  force?: boolean
  wallet?: boolean
  bills?: boolean
  scores?: boolean
  billLimit?: number
  scoreLimit?: number
  now?: number
}

export interface SyncAccountResult {
  accountId: number
  syncedAt: number
  walletBalance: number | null
  availableScore: number | null
  todayGained: number | null
  waterEntriesAdded: number
  scoreEntriesAdded: number
  billIds: string[]
  errors: string[]
}

export interface SettlementResult {
  [key: string]: unknown
  amount: number
  paidAmount: number
  score: number
  waterMl: number
  seconds: number
  deviceId: string
  billId: string
  paymentType?: number
  estimatedWater: true
}

type LoginObservations = Partial<Record<LoginChannel, boolean>>

const snapshotInflight = new Map<string, { app: string; user: string; pending: Promise<SyncAccountResult> }>()
const snapshotConcurrency = Math.min(4, Math.max(1, Number.parseInt(process.env.SYNC_CONCURRENCY || '2', 10) || 2))
let snapshotActive = 0
const snapshotWaiters: Array<() => void> = []
const insertLedger = db.prepare(`
  INSERT OR IGNORE INTO ledger(
    account_id,external_id,kind,title,amount_yuan,score_change,water_ml,occurred_at,details
  ) VALUES(?,?,?,?,?,?,?,?,?)
`)

async function withSnapshotSlot<T>(work: () => Promise<T>, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (snapshotActive >= snapshotConcurrency) await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      const index = snapshotWaiters.indexOf(grant)
      if (index >= 0) snapshotWaiters.splice(index, 1)
      reject(signal?.reason)
    }
    const grant = () => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    snapshotWaiters.push(grant)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  snapshotActive++
  try { return await work() }
  finally {
    snapshotActive--
    snapshotWaiters.shift()?.()
  }
}

function responseCode(response: unknown) {
  if (!response || typeof response !== 'object') return null
  const raw = (response as Record<string, unknown>).code
  const code = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : Number.NaN
  return Number.isFinite(code) ? code : null
}

function observe(observations: LoginObservations, platform: LoginChannel, response: unknown) {
  const code = responseCode(response)
  // An explicit rejection wins, but only within the SAME service and credential.
  if (code === -99) observations[platform] = false
  else if (code === 0 && observations[platform] !== false) observations[platform] = true
}

function applyLoginObservations(account: AccountSecret, observations: LoginObservations, checkedAt: number) {
  if (observations.app !== undefined) setLoginValidity(account.id, 'app', observations.app, checkedAt, account.app_token)
  for (const useApp of [true, false]) {
    const valid = observations[scoreChannel(useApp)]
    if (valid !== undefined) setScoreLoginValidity(account, useApp, valid, checkedAt)
  }
}

// No SMS, login, task submission, payment or device command. Do not turn a
// timeout, throttle or malformed response into a revoked login.
export async function checkLoginAccess(row: AccountRow) {
  const account = accountSecret(row), checkedAt = Date.now()
  const observations: LoginObservations = {}
  const sources = scoreSources(account, true)
  const signal = AbortSignal.timeout(6000)
  await Promise.allSettled([
    account.appToken && upstream.wallet(account, signal).then(response => observe(observations, 'app', response)),
    upstream.accountScore(account, signal, {
      sources, onResponse: (useApp, response) => observe(observations, scoreChannel(useApp), response)
    })
  ])
  if (upstream.demo && sources.length) observations[scoreChannel(sources[0])] = true
  const current = getAccountById(row.id)
  if (!current || current.app_token !== row.app_token || current.user_token !== row.user_token) return false
  applyLoginObservations(account, observations, checkedAt)
  return (!account.appToken || observations.app !== undefined) && sources.every(useApp => observations[scoreChannel(useApp)] !== undefined)
}

function boundedLimit(value: number | undefined, fallback: number) {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(50, Math.max(1, Math.trunc(value)))
}

function positiveEnvironmentNumber(name: string, fallback: number) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function estimateConfig() {
  return {
    priceYuan: positiveEnvironmentNumber('WATER_ESTIMATE_AMOUNT_YUAN', 0.16),
    volumeMl: positiveEnvironmentNumber('WATER_ESTIMATE_VOLUME_ML', 500)
  }
}

function shanghaiDay(value: number) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(value))
}

function scoreRawItems(response: unknown) {
  if (!response || typeof response !== 'object') return [] as Record<string, unknown>[]
  const data = (response as Record<string, unknown>).data
  const values = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && !Array.isArray(data) && Array.isArray((data as Record<string, unknown>).list)
      ? (data as Record<string, unknown>).list as unknown[]
      : data && typeof data === 'object' && !Array.isArray(data) && Array.isArray((data as Record<string, unknown>).records)
        ? (data as Record<string, unknown>).records as unknown[]
        : []
  return values.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item))
}

function upstreamScoreId(raw: Record<string, unknown> | undefined) {
  if (!raw) return ''
  const nested = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
    ? raw.data as Record<string, unknown>
    : null
  for (const source of [raw, nested]) {
    if (!source) continue
    for (const key of ['id', 'scoreId', 'recordId', 'sid', 'billId', 'bill_id', 'orderId', 'order_id', 'serialNo', 'sn']) {
      const value = source[key]
      if ((typeof value === 'string' || typeof value === 'number') && String(value).trim()) return String(value).trim()
    }
  }
  return ''
}

function scoreExternalId(record: ScoreRecord, raw?: Record<string, unknown>) {
  const id = upstreamScoreId(raw)
  if (id) return `score:${id}`
  const canonical = JSON.stringify({
    time: record.time,
    type: record.type,
    adId: record.adId,
    name: record.name,
    score: record.score,
    expense: record.isExpense
  })
  return `score:hash:${createHash('sha256').update(canonical).digest('hex')}`
}

export function scoreEntries(response: unknown) {
  const raw = scoreRawItems(response)
  return parseScoreRecords(response).records.map((record, index) => ({
    record, externalId: scoreExternalId(record, raw[index]), upstreamId: upstreamScoreId(raw[index])
  }))
}

// Private to task reconciliation. Never return raw balance responses or proof
// material from a user-facing account sync.
type TaskEvidence = {
  signal: AbortSignal
  progress: Map<boolean, any>
  entries: Map<string, ScoreRecord>
}

export async function readTaskEvidence(accountId: number, signal: AbortSignal) {
  const proof: TaskEvidence = { signal, progress: new Map(), entries: new Map() }
  // Never join a snapshot which may have started before the last submission.
  const snapshot = await withSnapshotSlot(() => syncSnapshot(accountId, { wallet: false, bills: false }, proof), signal)
  return { balance: snapshot.availableScore, progress: proof.progress, entries: proof.entries }
}

function waterTitle(detail: BillDetail) {
  const deviceName = detail.dev?.name.trim()
  return deviceName ? `${deviceName} · 接水消费` : detail.msg.trim() || '接水消费'
}

function isWaterBillListCandidate(value: { type: number; cata: number; status: number; dir: number }) {
  return (value.type === 91 || value.type === 21) && value.status === 3 && value.dir === 1 && (value.cata === 0 || value.cata === 6)
}

function isCompletedWaterBill(value: { type: number; cata: number; status: number; dir: number }) {
  return (value.type === 91 || value.type === 21) && value.status === 3 && value.dir === 1 && value.cata === 6
}

function persistWaterBill(accountId: number, billId: string, detail: BillDetail, occurredAt: number, sessionId?: number) {
  if (!billId || !isCompletedWaterBill(detail)) return { inserted: false, result: null }
  const amount = Number(Math.max(0, detail.totalConsumption).toFixed(6))
  const score = Math.max(0, Math.round(detail.scoreDiscount * 1000))
  const config = estimateConfig()
  const waterMl = estimateWaterMl(amount, config)
  const deviceId = detail.dev?.id || ''
  const details: Record<string, unknown> = {
    source: 'upstream',
    estimated: true,
    estimatedWater: true,
    estimate: { amountYuan: config.priceYuan, volumeMl: config.volumeMl, basisAmountYuan: amount },
    bill: {
      id: billId,
      cata: detail.cata,
      type: detail.type,
      status: detail.status,
      dir: detail.dir,
      payment: detail.payment,
      discount: detail.discount,
      scoreDiscount: detail.scoreDiscount,
      totalConsumption: detail.totalConsumption,
      ctime: detail.ctime,
      utime: detail.utime,
      enterpriseName: detail.enterpriseName,
      promo: detail.promo,
      dev: detail.dev,
      couponCount: detail.couponCount
    },
    ...(sessionId === undefined ? {} : { sessionId })
  }
  return db.transaction(() => {
    const externalId = `bill:${billId}`
    const existing = db.prepare('SELECT id,details FROM ledger WHERE account_id=? AND external_id=?').get(accountId, externalId) as { id: number; details: string } | undefined
    if (existing) {
      let prior: Record<string, unknown> = {}
      try { prior = JSON.parse(existing.details || '{}') } catch { /* Replace malformed local metadata only. */ }
      const owner = Number(prior.sessionId || 0)
      if (sessionId !== undefined && owner && owner !== sessionId) return { inserted: false, result: null }
      if (sessionId !== undefined && !owner) {
        db.prepare('UPDATE ledger SET details=? WHERE id=?').run(JSON.stringify({ ...prior, ...details, sessionId }), existing.id)
      }
      return { inserted: false, result: { amount, score, waterMl, deviceId } }
    }
    const inserted = insertLedger.run(
      accountId,
      externalId,
      'water',
      waterTitle(detail),
      amount,
      // Point movements are imported independently from scoreHistory. Keeping the
      // water row neutral prevents the same points spend being counted twice.
      0,
      waterMl,
      occurredAt,
      JSON.stringify(details)
    ).changes > 0
    return { inserted, result: inserted ? { amount, score, waterMl, deviceId } : null }
  })()
}

async function syncSnapshot(accountId: number, options: SyncAccountOptions, proof?: TaskEvidence): Promise<SyncAccountResult> {
  proof?.signal.throwIfAborted()
  const row = getAccountById(accountId)
  if (!row) throw new Error('账号不存在')
  const now = options.now ?? Date.now()
  const result: SyncAccountResult = {
    accountId,
    syncedAt: now,
    walletBalance: null,
    availableScore: null,
    todayGained: null,
    waterEntriesAdded: 0,
    scoreEntriesAdded: 0,
    billIds: [],
    errors: []
  }
  if (upstream.demo) return result

  const account = accountSecret(row)
  const observations: LoginObservations = {}
  let financialSynced = false
  let scoreSynced = false

  if ((options.wallet ?? true) && account.appToken) {
    try {
      const response = await upstream.wallet(account)
      observe(observations, 'app', response)
      if (responseCode(response) === 0) {
        financialSynced = true
        const wallet = parseWalletOwner(response)
        if (wallet) result.walletBalance = wallet.total
        else result.errors.push('钱包响应成功但缺少有效钱包数据')
      } else if (responseCode(response) !== -99) {
        result.errors.push(`钱包同步失败（${responseCode(response) ?? '未知响应'}）`)
      }
    } catch (error) {
      result.errors.push(`钱包同步失败：${String((error as Error).message)}`)
    }
  }

  if ((options.bills ?? true) && account.appToken) {
    try {
      const response = await upstream.bills(account, 0, boundedLimit(options.billLimit, 50), 3)
      observe(observations, 'app', response)
      if (responseCode(response) === 0) {
        financialSynced = true
        const records = parseBillList(response).records.filter(record => record.id && isWaterBillListCandidate(record))
        result.billIds = records.map(record => record.id)
        for (const record of records) {
          try {
            const detailResponse = await upstream.billDetail(account, record.id)
            observe(observations, 'app', detailResponse)
            if (responseCode(detailResponse) !== 0) {
              if (responseCode(detailResponse) !== -99) result.errors.push(`账单 ${record.id} 详情同步失败`)
              continue
            }
            const detail = parseBillDetail(detailResponse)
            if (!detail || !isCompletedWaterBill(detail)) continue
            if (detail.id && detail.id !== record.id) continue
            const billId = detail.id || record.id
            const occurredAt = detail.utime ?? detail.ctime ?? record.time ?? now
            if (persistWaterBill(accountId, billId, detail, occurredAt).inserted) result.waterEntriesAdded++
          } catch (error) {
            result.errors.push(`账单 ${record.id} 详情同步失败：${String((error as Error).message)}`)
          }
        }
      } else if (responseCode(response) !== -99) {
        result.errors.push(`账单同步失败（${responseCode(response) ?? '未知响应'}）`)
      }
    } catch (error) {
      result.errors.push(`账单同步失败：${String((error as Error).message)}`)
    }
  }

  const scoreRecords = new Map<string, { record: ScoreRecord; upstreamId: string; platform: 'app' | 'user' }>()
  if (options.scores ?? true) {
    const historyPageSize = boundedLimit(options.scoreLimit, 50)
    const sources = scoreSources(account)
    for (const useApp of sources) {
      const platform = useApp ? 'app' : 'user'
      for (let page = 0; page < 5; page++) {
        try {
          const response = await upstream.scoreHistory(account, useApp, page, historyPageSize, proof?.signal)
          if (proof && responseCode(response) === -98) throw new ScoreThrottleError('积分流水查询受限')
          observe(observations, scoreChannel(useApp), response)
          if (responseCode(response) !== 0) {
            if (responseCode(response) !== -99) {
              result.errors.push(`${useApp ? 'App' : '旧积分登录'}积分流水第 ${page + 1} 页同步失败（${responseCode(response) ?? '未知响应'}）`)
            }
            break
          }
          scoreSynced = true
          const entries = scoreEntries(response)
          for (const { externalId, record, upstreamId } of entries) {
            if (!scoreRecords.has(externalId)) scoreRecords.set(externalId, { record, upstreamId, platform })
          }
          if (entries.length < historyPageSize) break
        } catch (error) {
          if (proof && (error instanceof ScoreThrottleError || proof.signal.aborted)) throw error
          result.errors.push(`${useApp ? 'App' : '旧积分登录'}积分流水第 ${page + 1} 页同步失败：${String((error as Error).message)}`)
          break
        }
      }
    }

    proof?.signal.throwIfAborted()
    for (const [externalId, item] of scoreRecords) {
      proof?.entries.set(externalId, item.record)
      const score = Math.trunc(item.record.score)
      if (!score) continue
      const occurredAt = item.record.time ?? now
      const inserted = insertLedger.run(
        accountId,
        externalId,
        'score',
        item.record.name || '积分变动',
        0,
        score,
        null,
        occurredAt,
        JSON.stringify({
          source: 'upstream',
          upstreamId: item.upstreamId,
          adId: item.record.adId,
          type: item.record.type,
          expense: item.record.isExpense,
          platform: item.platform
        })
      ).changes > 0
      if (inserted) result.scoreEntriesAdded++
    }

    if (scoreSynced) {
      const today = shanghaiDay(now)
      const importedToday = [...scoreRecords.values()].reduce((sum, item) => {
        const score = Math.trunc(item.record.score)
        return item.record.time !== null && score > 0 && shanghaiDay(item.record.time) === today ? sum + score : sum
      }, 0)
      // A later history page can fail independently. Never let a partial refresh
      // reduce an already verified value from another sync in the same day.
      const priorToday = row.last_score_sync && shanghaiDay(row.last_score_sync) === today ? row.today_gained : 0
      result.todayGained = Math.max(priorToday, importedToday)
    }

    const remaining = sources.filter(useApp => observations[scoreChannel(useApp)] !== false)
    if (remaining.length) {
      try {
        const response = await upstream.accountScore(account, proof?.signal, {
          sources: remaining, onResponse: (useApp, result: any) => {
            observe(observations, scoreChannel(useApp), result)
            if (proof && responseCode(result) === 0 && availableScore(result.data) !== null) {
              proof.progress.set(useApp, result.data?.accScoreRsp ?? result.data)
            }
          }
        })
        if (proof && responseCode(response) === -98) throw new ScoreThrottleError('积分余额查询受限')
        const value = responseCode(response) === 0 ? availableScore(response.data) : null
        if (value !== null) {
          result.availableScore = value
          scoreSynced = true
        } else if (responseCode(response) !== -99) {
          result.errors.push('可用积分同步失败或响应缺少积分数据')
        }
      } catch (error) {
        if (proof && (error instanceof ScoreThrottleError || proof.signal.aborted)) throw error
        result.errors.push(`可用积分同步失败：${String((error as Error).message)}`)
      }
    }
  }

  proof?.signal.throwIfAborted()
  db.transaction(() => {
    const current = getAccountById(accountId)
    const appGenerationCurrent = !!current && current.app_token === row.app_token
    const userGenerationCurrent = !!current && current.user_token === row.user_token
    // Score sync may combine both channels. If either credential used by this
    // pass changed while requests were in flight, discard the aggregated asset
    // snapshot rather than writing an old generation over the new login.
    const scoreGenerationCurrent = (!row.app_token || appGenerationCurrent) && (!row.user_token || userGenerationCurrent)
    const financialWriteAllowed = appGenerationCurrent && (!current?.last_financial_sync || current.last_financial_sync <= now)
    const scoreWriteAllowed = scoreGenerationCurrent && (!current?.last_score_sync || current.last_score_sync <= now)
    if (!appGenerationCurrent) result.walletBalance = null
    if (!scoreGenerationCurrent) {
      result.availableScore = null
      result.todayGained = null
    }
    if (result.walletBalance !== null && financialWriteAllowed) db.prepare('UPDATE accounts SET wallet_balance=? WHERE id=?').run(result.walletBalance, accountId)
    if (result.availableScore !== null && scoreWriteAllowed) {
      db.prepare('UPDATE accounts SET available_score=? WHERE id=?').run(result.availableScore, accountId)
      refreshScoreExchangeReminder(accountId, result.availableScore)
    }
    if (result.todayGained !== null && scoreGenerationCurrent) {
      const today = shanghaiDay(now)
      if (current?.last_score_sync && current.last_score_sync > now) {
        result.todayGained = current.today_gained
      } else {
        const currentToday = current?.last_score_sync && shanghaiDay(current.last_score_sync) === today ? current.today_gained : 0
        result.todayGained = Math.max(currentToday, result.todayGained)
        db.prepare('UPDATE accounts SET today_gained=? WHERE id=?').run(result.todayGained, accountId)
      }
    }
    if (financialSynced && appGenerationCurrent) db.prepare('UPDATE accounts SET last_financial_sync=MAX(COALESCE(last_financial_sync,0),?) WHERE id=?').run(now, accountId)
    if (scoreSynced && scoreGenerationCurrent) db.prepare('UPDATE accounts SET last_score_sync=MAX(COALESCE(last_score_sync,0),?) WHERE id=?').run(now, accountId)
    if ((financialSynced && appGenerationCurrent) || (scoreSynced && scoreGenerationCurrent) || result.walletBalance !== null || result.availableScore !== null || result.todayGained !== null) {
      db.prepare('UPDATE accounts SET updated_at=? WHERE id=?').run(now, accountId)
    }
    applyLoginObservations(account, observations, now)
  })()
  return result
}

/**
 * Reconciles the locally cached assets and ledger against the first upstream page.
 * Concurrent calls for the same account share one in-flight request sequence.
 */
export function syncAccountSnapshot(accountId: number, options: SyncAccountOptions = {}) {
  const key = `${accountId}:${options.wallet ?? true}:${options.bills ?? true}:${options.scores ?? true}:${options.billLimit ?? ''}:${options.scoreLimit ?? ''}`
  const existing = snapshotInflight.get(key)
  const row = getAccountById(accountId)
  if (!row) return Promise.reject(new Error('账号不存在'))
  if (existing && existing.app === row.app_token && existing.user === row.user_token) return existing.pending
  let pending: Promise<SyncAccountResult>
  pending = withSnapshotSlot(() => syncSnapshot(accountId, options)).finally(() => {
    if (snapshotInflight.get(key)?.pending === pending) snapshotInflight.delete(key)
  })
  snapshotInflight.set(key, { app: row.app_token, user: row.user_token, pending })
  return pending
}

function sessionBaselineIds(rawResult: unknown) {
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) return new Set<string>()
  const values = (rawResult as Record<string, unknown>).baselineBillIds
  if (!Array.isArray(values)) return new Set<string>()
  return new Set(values.flatMap(value => {
    if (typeof value === 'string' || typeof value === 'number') {
      const id = String(value).trim()
      return id ? [id] : []
    }
    return []
  }))
}

function parseSessionResult(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function candidateTime(record: BillListRecord, detail?: BillDetail | null) {
  return detail?.utime ?? detail?.ctime ?? record.time
}

/**
 * Finds the completed upstream water bill belonging to a local water session.
 * A result is returned only for a non-baseline bill no earlier than the local
 * start time. When upstream includes a device id it must match this session.
 */
export async function findSettlementForSession(accountId: number, sessionId: number): Promise<SettlementResult | null> {
  const row = getAccountById(accountId)
  if (!row || upstream.demo) return null
  const session = db.prepare('SELECT * FROM water_sessions WHERE id=? AND account_id=?').get(sessionId, accountId) as {
    id: number
    device_id: string
    started_at: number
    result: string
  } | undefined
  if (!session) return null
  const account = accountSecret(row)
  if (!account.appToken) return null

  const checkedAt = Date.now()
  const observations: LoginObservations = {}
  const response = await upstream.bills(account, 0, 50, 3)
  observe(observations, 'app', response)
  if (responseCode(response) !== 0) {
    applyLoginObservations(account, observations, checkedAt)
    return null
  }

  const storedSessionResult = parseSessionResult(session.result)
  const baseline = sessionBaselineIds(storedSessionResult)
  const baselineCaptured = storedSessionResult.baselineCaptured === true || baseline.size > 0
  const requestedPaymentType = Number(storedSessionResult.paymentType)
  const earliestAcceptedTime = session.started_at - 5_000
  const stopTimes = [storedSessionResult.stopRequestedAt, storedSessionResult.stopAcceptedAt, storedSessionResult.stoppedDetectedAt]
    .map(Number)
    .filter(value => Number.isFinite(value) && value > 0)
  const settlementUpperBound = (stopTimes.length ? Math.max(...stopTimes) : session.started_at) + 10 * 60_000
  const candidates = parseBillList(response).records
    .filter(record => record.id && isWaterBillListCandidate(record) && (![21, 91].includes(requestedPaymentType) || record.type === requestedPaymentType) && !baseline.has(record.id))
    .filter(record => record.time === null || (record.time >= earliestAcceptedTime && record.time <= settlementUpperBound))
    .sort((left, right) => (left.time ?? Number.MAX_SAFE_INTEGER) - (right.time ?? Number.MAX_SAFE_INTEGER))

  for (const record of candidates) {
    let detailResponse: unknown
    try {
      detailResponse = await upstream.billDetail(account, record.id)
    } catch {
      continue
    }
    observe(observations, 'app', detailResponse)
    if (responseCode(detailResponse) !== 0) {
      if (responseCode(detailResponse) === -99) break
      continue
    }
    const detail = parseBillDetail(detailResponse)
    if (!detail || !isCompletedWaterBill(detail) || ([21, 91].includes(requestedPaymentType) && detail.type !== requestedPaymentType)) continue
    if (detail.id && detail.id !== record.id) continue
    // 与 Android 解析器一致：上游明确给出设备号时必须匹配；旧账单详情
    // 可能不带 dev，此时依靠启动前基线和时间窗口识别，不能因此永久卡在核验中。
    if (detail.dev?.id && detail.dev.id !== session.device_id) continue
    if (!detail.dev?.id && !baselineCaptured) continue
    const time = candidateTime(record, detail)
    // A non-baseline id alone is not ownership proof: after a long delayed
    // settlement another official-client purchase could otherwise be attached
    // to this session. Require a timestamp inside the local operation window.
    if (time === null || time < earliestAcceptedTime || time > settlementUpperBound) continue

    const billId = detail.id || record.id
    const neighbours = db.prepare(`SELECT id,device_id,status,started_at,result FROM water_sessions WHERE account_id=? AND started_at<=? AND started_at>=? AND status<>'failed'`)
      .all(accountId, time + 5000, session.started_at - 24 * 60 * 60_000) as WaterBillSession[]
    if (waterBillOwner(neighbours, { id: billId, deviceId: detail.dev?.id || '', paymentType: detail.type, createdAt: detail.ctime, completedAt: time }) !== session.id) continue
    const occurredAt = detail.utime ?? record.time ?? detail.ctime ?? checkedAt
    const persisted = persistWaterBill(accountId, billId, detail, occurredAt, session.id)
    if (!persisted.result) continue
    applyLoginObservations(account, observations, checkedAt)
    db.prepare('UPDATE accounts SET last_financial_sync=?,updated_at=? WHERE id=?').run(checkedAt, checkedAt, accountId)
    const seconds = Math.max(1, Math.round((occurredAt - session.started_at) / 1000))
    return {
      amount: persisted.result.amount,
      paidAmount: detail.payment,
      score: persisted.result.score,
      waterMl: persisted.result.waterMl,
      seconds,
      deviceId: session.device_id,
      billId,
      ...([21, 91].includes(requestedPaymentType)
        ? { paymentType: requestedPaymentType }
        : detail.type > 0 ? { paymentType: detail.type } : {}),
      estimatedWater: true
    }
  }

  applyLoginObservations(account, observations, checkedAt)
  db.prepare('UPDATE accounts SET last_financial_sync=?,updated_at=? WHERE id=?').run(checkedAt, checkedAt, accountId)
  return null
}
