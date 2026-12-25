type JsonRecord = Record<string, unknown>

const QR_LINK_KINDS = new Set(['b', 's', 'billing', 'vip', 'wallet'])
const SCORE_VALUE_KEYS = ['score', 'spend', 'changeScore', 'change_score', 'amount', 'value', 'num', 'points', 'addScore'] as const

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function own(record: JsonRecord, key: string) {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function stringValue(value: unknown, fallback = '') {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return fallback
}

function numberValue(value: unknown, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function optionalNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function booleanValue(value: unknown) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value === '1' || value.toLowerCase() === 'true'
  return false
}

function responseSucceeded(response: JsonRecord) {
  return !own(response, 'code') || numberValue(response.code, -1) === 0
}

function decodeComponent(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function cleanIdentifier(value: string) {
  const decoded = decodeComponent(value).trim().replace(/^['"]|['"]$/g, '')
  return /^[A-Za-z0-9_-]{1,64}$/.test(decoded) ? decoded : ''
}

export interface ParsedDeviceInput {
  deviceId: string | null
  qrId: string | null
}

const EMPTY_DEVICE_INPUT: ParsedDeviceInput = { deviceId: null, qrId: null }

/**
 * Parses the device-number, NFC/deep-link and upstream QR forms used by ilife798.
 * A qrId must still be exchanged through /qr/use before it can control a device.
 */
export function parseDeviceInput(raw: string): ParsedDeviceInput {
  const text = raw.trim()
  if (!text) return { ...EMPTY_DEVICE_INPUT }

  if (/^\d+$/.test(text) || /^[0-9a-z]{12,16}$/.test(text)) {
    return { deviceId: text, qrId: null }
  }

  const prefixedDevice = text.match(/^did:\s*([A-Za-z0-9_-]{1,64})$/i)?.[1]
  if (prefixedDevice) return { deviceId: prefixedDevice, qrId: null }

  const appLink = text.match(/^ilife798s:\/\/i\/device\/(?:nav|nfc)\?([^#]+)$/i)
  if (appLink) {
    const id = new URLSearchParams(appLink[1]).get('id')
    const deviceId = cleanIdentifier(id ?? '')
    return deviceId ? { deviceId, qrId: null } : { ...EMPTY_DEVICE_INPUT }
  }

  const didQuery = text.match(/[?&#](?:did|deviceId|device_id)=([^&#/\s]+)/i)?.[1]
  if (didQuery) {
    const deviceId = cleanIdentifier(didQuery)
    if (deviceId) return { deviceId, qrId: null }
  }

  const qLink = text.match(/^https?:\/\/[^\s]+?\/q\/\d+\/([^\s#]+)(?:#.*)?$/i)
  if (!qLink) return { ...EMPTY_DEVICE_INPUT }

  const tail = qLink[1]
  const bmMatch = tail.match(/^bm\?\/([A-Za-z0-9-]+)(.*)$/i)
  if (bmMatch) return { deviceId: null, qrId: `bm?/${bmMatch[1]}${bmMatch[2]}` }

  const question = tail.indexOf('?')
  const kind = (question >= 0 ? tail.slice(0, question) : tail).toLowerCase()
  if (QR_LINK_KINDS.has(kind) && question >= 0) {
    const qrId = cleanIdentifier(new URLSearchParams(tail.slice(question + 1)).get('id') ?? '')
    return qrId ? { deviceId: null, qrId } : { ...EMPTY_DEVICE_INPUT }
  }

  const deviceId = cleanIdentifier(question >= 0 ? tail.slice(0, question) : tail)
  return deviceId ? { deviceId, qrId: null } : { ...EMPTY_DEVICE_INPUT }
}

export interface ResolvedQrPayload {
  type: 3 | 8
  deviceId: string
}

/** Accepts either the complete /qr/use response or its data object. */
export function resolveQrPayload(payload: unknown): ResolvedQrPayload | null {
  if (!isRecord(payload) || !responseSucceeded(payload)) return null
  const data = isRecord(payload.data) ? payload.data : payload
  const qr = isRecord(data.qr) ? data.qr : null
  const dev = isRecord(data.dev) ? data.dev : null
  const type = optionalNumber(qr?.type)
  const deviceId = stringValue(dev?.id)
  if ((type !== 3 && type !== 8) || !deviceId) return null
  return { type, deviceId }
}

/** Normalizes Unix seconds, Unix milliseconds and date strings to epoch milliseconds. */
export function normalizeEpochMillis(value: unknown): number | null {
  if (value instanceof Date) {
    const millis = value.getTime()
    return Number.isFinite(millis) && millis > 0 ? Math.trunc(millis) : null
  }

  let numeric: number | null = null
  if (typeof value === 'number' && Number.isFinite(value)) numeric = value
  if (typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) numeric = Number(value)
  if (numeric !== null) {
    if (!Number.isFinite(numeric) || numeric <= 0 || numeric > 8.64e15) return null
    return Math.trunc(numeric < 100_000_000_000 ? numeric * 1000 : numeric)
  }

  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

export interface WalletAccount {
  id: string
  eid: string
  ownerId: string
  name: string
  olCash: number
  olGift: number
  ofCash: number
  ofGift: number
  total: number
  auth: boolean
  chargeEnabled: boolean
  refundEnabled: boolean
}

/** Prefer data.aw; a sole data.eps wallet is unambiguous when aw is absent. */
export function parseWalletOwner(response: unknown): WalletAccount | null {
  if (!isRecord(response) || !responseSucceeded(response)) return null
  const data = isRecord(response.data) ? response.data : null
  const wallet = data && isRecord(data.aw) ? data.aw
    : data && data.aw == null && Array.isArray(data.eps) && data.eps.length === 1 && isRecord(data.eps[0]) ? data.eps[0] : null
  if (!wallet) return null

  const ep = isRecord(wallet.ep) ? wallet.ep : null
  const owner = isRecord(wallet.owner) ? wallet.owner : null
  const setting = ep && isRecord(ep.setting) ? ep.setting : null
  return {
    id: stringValue(wallet.id),
    eid: stringValue(ep?.id),
    ownerId: stringValue(owner?.id),
    name: stringValue(ep?.name) || stringValue(wallet.name),
    olCash: numberValue(wallet.olCash),
    olGift: numberValue(wallet.olGift),
    ofCash: numberValue(wallet.ofCash),
    ofGift: numberValue(wallet.ofGift),
    total: numberValue(wallet.total),
    auth: booleanValue(wallet.auth),
    chargeEnabled: numberValue(setting?.olcharge, 1) === 1,
    refundEnabled: numberValue(setting?.olrefund, 1) === 1
  }
}

export interface BillListRecord {
  id: string
  cata: number
  type: number
  msg: string
  status: number
  dir: number
  payment: number
  time: number | null
}

export interface ParsedBillList {
  records: BillListRecord[]
  total: number
}

/** Parses the top-level data array and size returned by /bill/lst-owner. */
export function parseBillList(response: unknown): ParsedBillList {
  if (!isRecord(response) || !responseSucceeded(response) || !Array.isArray(response.data)) {
    return { records: [], total: 0 }
  }

  const records = response.data.flatMap<BillListRecord>(item => {
    if (!isRecord(item)) return []
    return [{
      id: stringValue(item.id),
      cata: numberValue(item.cata),
      type: numberValue(item.type),
      msg: stringValue(item.msg),
      status: numberValue(item.status),
      dir: numberValue(item.dir, 1),
      payment: numberValue(item.payment),
      time: normalizeEpochMillis(item.utime) ?? normalizeEpochMillis(item.ctime)
    }]
  })
  const suppliedTotal = optionalNumber(response.size)
  return {
    records,
    total: suppliedTotal !== null && suppliedTotal >= 0 ? Math.trunc(suppliedTotal) : records.length
  }
}

export interface BillPromotion {
  type: number | null
  name: string
}

export interface BillDevice {
  id: string
  name: string
  dtype: number
}

export interface BillDetail {
  id: string
  cata: number
  type: number
  msg: string
  status: number
  dir: number
  payment: number
  discount: number
  scoreDiscount: number
  totalConsumption: number
  ctime: number | null
  utime: number | null
  enterpriseName: string
  promo: BillPromotion | null
  dev: BillDevice | null
  couponCount: number
}

/** Parses data.bill from /bill/view-full; discount is the points-funded discount. */
export function parseBillDetail(response: unknown): BillDetail | null {
  if (!isRecord(response) || !responseSucceeded(response)) return null
  const data = isRecord(response.data) ? response.data : null
  const bill = data && isRecord(data.bill) ? data.bill : null
  if (!bill) return null

  // A completed water bill may explicitly report zero (fully funded by
  // points). A missing/invalid charge is not proof that nothing was paid.
  const paid = optionalNumber(bill.payment)
  if (numberValue(bill.cata) === 6 && [21, 91].includes(numberValue(bill.type)) && (paid === null || paid < 0)) return null
  const payment = paid ?? 0
  const rawDiscount = numberValue(bill.discount)
  const ep = isRecord(bill.ep) ? bill.ep : null
  const rawPromo = isRecord(bill.promo) ? bill.promo : null
  const rawDev = isRecord(bill.dev) ? bill.dev : null
  const bm = rawDev && isRecord(rawDev.bm) ? rawDev.bm : null

  // 所有优惠都参与原价和水量估算；只有 promo.type=4 才能换算为积分支出。
  const scoreDiscount = optionalNumber(rawPromo?.type) === 4 ? rawDiscount : 0
  return {
    id: stringValue(bill.id),
    cata: numberValue(bill.cata),
    type: numberValue(bill.type),
    msg: stringValue(bill.msg),
    status: numberValue(bill.status),
    dir: numberValue(bill.dir, 1),
    payment,
    discount: rawDiscount,
    scoreDiscount,
    totalConsumption: Number((payment + rawDiscount).toFixed(6)),
    ctime: normalizeEpochMillis(bill.ctime),
    utime: normalizeEpochMillis(bill.utime),
    enterpriseName: stringValue(ep?.name),
    promo: rawPromo ? { type: optionalNumber(rawPromo.type), name: stringValue(rawPromo.name) } : null,
    dev: rawDev ? {
      id: stringValue(rawDev.id),
      name: stringValue(rawDev.name),
      dtype: numberValue(bm?.dtype)
    } : null,
    couponCount: Math.trunc(numberValue(data?.cnt))
  }
}

export interface ScoreRecord {
  score: number
  name: string
  time: number | null
  adId: string
  type: number | null
  isExpense: boolean
}

export interface ParsedScoreRecords {
  records: ScoreRecord[]
  total: number
}

function scoreValue(record: JsonRecord, nested: JsonRecord | null) {
  // Real expense records can contain a harmless top-level score:0 while the
  // actual debit is nested under data.spend. Prefer a non-zero spend first.
  for (const source of [record, nested]) {
    if (!source) continue
    const spend = optionalNumber(source.spend)
    if (spend !== null && spend !== 0) return spend
  }
  let zero: number | null = null
  for (const key of SCORE_VALUE_KEYS) {
    const outer = optionalNumber(record[key])
    if (outer !== null) {
      if (outer !== 0) return outer
      zero = 0
    }
    const inner = nested ? optionalNumber(nested[key]) : null
    if (inner !== null) {
      if (inner !== 0) return inner
      zero = 0
    }
  }
  return zero ?? 0
}

/** Parses score-lst records, making type 107 and spend entries negative. */
export function parseScoreRecords(response: unknown): ParsedScoreRecords {
  if (!isRecord(response) || !responseSucceeded(response)) return { records: [], total: 0 }
  const rawRecords = Array.isArray(response.data)
    ? response.data
    : isRecord(response.data) && Array.isArray(response.data.list)
      ? response.data.list
      : isRecord(response.data) && Array.isArray(response.data.records)
        ? response.data.records
        : []

  const records = rawRecords.flatMap<ScoreRecord>(item => {
    if (!isRecord(item)) return []
    const nested = isRecord(item.data) ? item.data : null
    const type = optionalNumber(item.type) ?? optionalNumber(nested?.type)
    const isExpense = type === 107 || own(item, 'spend') || (nested !== null && own(nested, 'spend'))
    const rawScore = scoreValue(item, nested)
    return [{
      score: isExpense ? -Math.abs(rawScore) : rawScore,
      name: stringValue(nested?.adName) || stringValue(item.msg) || stringValue(item.typeName) || '积分变动',
      time: normalizeEpochMillis(item.ctime ?? item.createdAt),
      adId: stringValue(nested?.adId) || stringValue(item.adId),
      type,
      isExpense
    }]
  })
  const suppliedTotal = optionalNumber(response.size)
  return {
    records,
    total: suppliedTotal !== null && suppliedTotal >= 0 ? Math.trunc(suppliedTotal) : records.length
  }
}

export interface WaterEstimateConfig {
  priceYuan?: number
  volumeMl?: number
}

/** Estimates volume from total consumption; the upstream API does not report a reliable volume. */
export function estimateWaterMl(amountYuan: number, config: WaterEstimateConfig = {}) {
  if (!Number.isFinite(amountYuan) || amountYuan <= 0) return 0
  const priceYuan = config.priceYuan ?? 0.16
  const volumeMl = config.volumeMl ?? 500
  if (!Number.isFinite(priceYuan) || priceYuan <= 0 || !Number.isFinite(volumeMl) || volumeMl <= 0) {
    throw new RangeError('水量估算配置必须为正数')
  }
  return Math.round((amountYuan / priceYuan) * volumeMl)
}
