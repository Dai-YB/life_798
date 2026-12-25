import { createHash, randomInt } from 'node:crypto'
import { blake3 } from '@noble/hashes/blake3'
import type { AccountSecret } from './db.js'

const gateway = (process.env.API_GATEWAY || '').replace(/\/$/, '')
const demo = process.env.DEMO_MODE !== 'false' || !gateway || gateway.includes('example.com')
const md5 = (value: string) => createHash('md5').update(value).digest('hex')
export type UpstreamProtocol = 'latest' | 'legacy-dual'
// The server deployment is intentionally pinned to the current iOS protocol.
// The legacy shape remains exported only for isolated compatibility tests; no
// runtime environment can select it.
function deploymentProtocol(): UpstreamProtocol { return 'latest' }
const protocol = deploymentProtocol()
// huilife-ios 31a134e (1.3.0.3): both account roles use the same login protocol.
// The role controls local credential storage, not the upstream login channel.
export const loginVersion = '3.1.11'
const loginProfile = { applicationType: '1,1', version: loginVersion } as const
const currentVersion = protocol === 'latest' ? loginVersion : process.env.UPSTREAM_VERSION?.trim() || '3.1.9'
const defaultRequestVersion = currentVersion
let serverTimeOffsetMillis = 0
export const SSV_VIDEO_MISSION_ID = '1705776998'

// The pre-3.1.11 legacy protocol has two incompatible salts. 3.1.11 uses
// keyed BLAKE3 and must never fall back to an MD5 salt.
const scoreSignSalt = (useApp: boolean) => useApp ? process.env.APP_SIGN_SALT || '' : process.env.MINI_SIGN_SALT || ''

type ApplicationType = '1,1' | '1,5'
type RequestOptions = { method?: string; body?: unknown; token?: string; applicationType?: ApplicationType; version?: string; signal?: AbortSignal; loginStep?: '发送短信' | '验证短信' }

const pad8 = (value: string | number) => String(value).padStart(8, '0').slice(-8)
const middle8 = (value: string) => value.length >= 8
  ? value.slice(Math.floor((value.length - 8) / 2), Math.floor((value.length - 8) / 2) + 8)
  : pad8(value)
const endpoint8 = (endpoint: string) => pad8(endpoint.toLowerCase().replace(/[^a-z0-9]/g, ''))

function keyedBlake3Hex16(key: string, payload: string) {
  const keyBytes = Buffer.from(key, 'utf8')
  if (keyBytes.length !== 32) throw new Error('3.1.11 积分签名密钥长度无效')
  return Buffer.from(blake3(Buffer.from(payload, 'utf8'), { key: keyBytes })).subarray(0, 16).toString('hex')
}

function octSignature(payload: string, keySource: string, endpoint: string, bucketSeconds: number) {
  const key = `Ys3yx=j7${pad8(bucketSeconds)}${middle8(keySource)}${endpoint8(endpoint)}`
  return keyedBlake3Hex16(key, payload)
}

export function buildLatestLoginSignature(phone: string, smsCode: string, nowMillis: number) {
  const bucket = 30 * Math.floor(nowMillis / 30000)
  return octSignature(`authCode=${smsCode}&un=${phone}`, phone, '/api/v1/acc/login', bucket)
}

export function buildLatestScoreSignature(adId: string, token: string, uid: string, nowMillis: number) {
  if (!token || token.length < 8 || !uid || uid.length < 8) throw new Error('积分签名所需的 token 或 uid 不完整')
  const bucket = 30 * Math.floor(nowMillis / 30000)
  const parts = adId.split('&').sort((left, right) => {
    const leftKey = left.split('=')[0]
    const rightKey = right.split('=')[0]
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
  })
  const payload = `${parts.join('&')}${bucket}${token.slice(-8)}${uid.slice(-8)}`
  return octSignature(payload, token, '/api/v1/acc/score/score-send', bucket)
}

export function buildLatestDeviceSignature(query: Record<string, string>, token: string, uid: string, endpoint: string, nowMillis: number) {
  if (!token || token.length < 8 || !uid || uid.length < 8) throw new Error('设备签名所需的 token 或 uid 不完整')
  const bucket = 30 * Math.floor(nowMillis / 30000)
  const parts = Object.keys(query).sort().flatMap(key => {
    const value = String(query[key] ?? '')
    if (key === 'args' && !value) return []
    if (key === 'args') return [`args=${encodeURIComponent(value).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`).replace(/%20/g, '+')}`]
    return [`${key}=${value}`]
  })
  return octSignature(`${parts.join('&')}${bucket}${token.slice(-8)}${uid.slice(-8)}`, token, endpoint, bucket)
}

const scoreTypeForMission = (adId: string) => ({ popsreen: 4, hzmlnov: 5, linkshangou: 6 } as Record<string, number>)[adId] || 2

export function buildScoreSendRequest(input: { protocol: UpstreamProtocol; useApp: boolean; adId: string; score: number; signIn: boolean; token: string; uid: string; salt: string; nowMillis: number; version?: string }) {
  const latest = input.protocol === 'latest'
  if (!latest && !input.salt) throw new Error('积分签名盐未配置')
  const bucket = 30 * Math.floor(input.nowMillis / 30000)
  const signature = latest
    ? buildLatestScoreSignature(input.adId, input.token, input.uid, input.nowMillis)
    : md5(input.adId + bucket + input.token.slice(-8) + input.uid.slice(-8) + input.salt)
  const legacyMini = input.protocol === 'legacy-dual' && !input.useApp
  const body: Record<string, unknown> = input.signIn
    ? latest
      ? { weekday: shanghaiWeekday(input.nowMillis), addScore: input.score, addScoreType: 1, adId: input.adId }
      : { [legacyMini ? 'weekDay' : 'weekday']: shanghaiWeekday(input.nowMillis), adId: input.adId }
    : latest
      ? { adId: input.adId, type: 101, addScore: input.score, addScoreType: scoreTypeForMission(input.adId) }
      : { adId: input.adId, type: 101 }
  if (!latest && input.protocol === 'legacy-dual' && input.useApp) {
    body.addScore = input.score
    body.addScoreType = input.signIn ? 1 : input.adId === '1705776998' ? 2 : 4
  }
  return {
    path: `/acc/score/score-send?sign=${signature}${latest || !legacyMini ? '&s=1' : ''}`,
    body,
    applicationType: (latest || !legacyMini ? '1,1' : '1,5') as ApplicationType,
    version: latest ? input.version || currentVersion : legacyMini ? '2.0.178' : '3.1.9'
  }
}

export function buildLoginBody(phone: string, smsCode: string) {
  return { authCode: smsCode, un: phone }
}

export function captchaKey() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  return Array.from({ length: 10 }, () => alphabet[randomInt(alphabet.length)]).join('')
}

export class UpstreamLoginError extends Error {
  constructor(readonly code: 'UPSTREAM_VERSION_REJECTED' | 'UPSTREAM_LOGIN_LIMITED' | 'UPSTREAM_CAPTCHA_INVALID', message: string) {
    super(message)
  }
}

// An explicit refusal of the client version does not invalidate an existing login.
function checkLoginRejection(step: string, status: number, json?: any) {
  if (status === 202 || status === 429 || Number(json?.code) === -98) {
    throw new UpstreamLoginError('UPSTREAM_LOGIN_LIMITED', `${step}暂时受限，请稍后再试`)
  }
  const updateRequested = /版本(?:过|太)[低旧]|(?:更新|升级)\s*(?:app|应用|客户端)|(?:app|应用|客户端)版本.*(?:更新|升级)/i
  if (status === 426 || (String(json?.code) !== '0' && updateRequested.test(String(json?.msg ?? json?.message ?? '')))) {
    throw new UpstreamLoginError('UPSTREAM_VERSION_REJECTED', `${step}时上游要求更新 App（登录版本 ${loginVersion}），请联系管理员核对部署版本，勿重复发送短信`)
  }
}

export type WaterPayment = 91 | 21

function waterStartQuery(deviceId: string, paymentType: WaterPayment) {
  return { did: deviceId, upgrade: 'true', ptype: String(paymentType), rcp: 'false', cnt: '1' }
}

export function buildWaterStartPath(deviceId: string, paymentType: WaterPayment = 91) {
  return `/dev/start?${new URLSearchParams(waterStartQuery(deviceId, paymentType))}`
}

export function walletAllowsAlipay(code: unknown, message: unknown) {
  // iOS explicitly switches for these three payment refusals. Unknown failures
  // are not proof that a second paid start is safe. -52 can also mean arrears.
  if (code === -88 || code === -87 || code === -82) return true
  return code === -52 && typeof message === 'string' && /^(?:商家)?钱包余额(?:不足|不够)/.test(message.trim())
}

export function buildScoreExchangeBody(endpointId: string, score: number) {
  if (!endpointId.trim()) throw new Error('钱包信息缺失')
  if (!Number.isSafeInteger(score) || score < 100 || score % 100 !== 0) throw new Error('兑换积分必须是 100 的正整数倍')
  return { ep: { id: endpointId.trim() }, score, type: 1 }
}

export function buildWaterStopPath(deviceId: string) {
  return `/dev/end?did=${encodeURIComponent(deviceId)}&rcp=false`
}

export function buildDeviceStatusPath(deviceId: string) {
  return `/ui/app/dev/status?did=${encodeURIComponent(deviceId)}&more=false&promo=false`
}

export class ScoreThrottleError extends Error {}

// A cumulative total is not proof of the current spendable balance.
export function availableScore(data: any): number | null {
  const raw = data?.accScoreRsp?.validScore ?? data?.validScore
  if (typeof raw !== 'number' && !(typeof raw === 'string' && /^\d+$/.test(raw.trim()))) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

async function request(path: string, options: RequestOptions = {}) {
  if (!gateway) throw new Error('API_GATEWAY 未配置')
  const version = protocol === 'latest' ? loginVersion : options.version || defaultRequestVersion
  const applicationType = protocol === 'latest' ? '1,1' : options.applicationType
  const timeoutSignal = AbortSignal.timeout(30000)
  const response = await fetch(gateway + path, {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*',
      ...(applicationType ? { ApplicationType: applicationType } : {}),
      'Accept-Language': 'zh-Hans-CN;q=1',
      'VersionCode': version,
      ...(options.token ? { Authorization: options.token } : {}),
      'User-Agent': `Android_ilife798_${version}`
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal,
    redirect: 'error'
  })
  if (/^\/acc\/score\/(mission-lst|score-lst|acc-score|score-send)(\?|$)/.test(path) && [202, 429].includes(response.status)) {
    await response.body?.cancel().catch(() => {})
    throw new ScoreThrottleError(`积分请求受限或尚未处理（HTTP ${response.status}），请稍后核验`)
  }
  const serverTimeHeader = Date.parse(response.headers.get('date') || '')
  const text = await response.text()
  if (options.loginStep) checkLoginRejection(options.loginStep, response.status)
  // Accepted for processing is not a confirmed preference, start, stop or bill.
  if (response.status === 202 || (path.startsWith('/dev/') && response.ok && response.status !== 200)) {
    throw new Error(`上游尚未确认请求结果（HTTP ${response.status}）`)
  }
  let json: any
  try { json = JSON.parse(text) } catch { throw new Error(`上游返回异常（HTTP ${response.status}）`) }
  if (options.loginStep) checkLoginRejection(options.loginStep, response.status, json)
  if (options.loginStep || path.startsWith('/dev/')) {
    if (typeof json?.code === 'string' && /^-?\d+$/.test(json.code)) json.code = Number(json.code)
  }
  const rawServerTime = Number(json?.time)
  if (Number.isFinite(rawServerTime) && rawServerTime > 0) {
    const serverTime = rawServerTime < 100_000_000_000 ? rawServerTime * 1000 : rawServerTime
    const offset = serverTime - Date.now()
    if (Math.abs(offset) < 30 * 86400000) serverTimeOffsetMillis = offset
  } else if (Number.isFinite(serverTimeHeader) && Math.abs(serverTimeHeader - Date.now()) < 30 * 86400000) serverTimeOffsetMillis = serverTimeHeader - Date.now()
  if (!response.ok) throw new Error(json?.msg || `上游请求失败（HTTP ${response.status}）`)
  return json
}

export const upstream = {
  demo,
  async captcha(key: string) {
    if (demo) return { mime: 'image/svg+xml', bytes: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="180" height="64"><rect width="100%" height="100%" rx="10" fill="#14222b"/><text x="28" y="43" font-size="30" fill="#43c2aa" font-family="monospace">7988</text></svg>`) }
    const rsp = await fetch(`${gateway}/captcha/?s=${encodeURIComponent(key)}&r=${Date.now()}`, {
      headers: {
        Accept: 'application/json, text/plain, */*',
        ApplicationType: '1,1',
        'Accept-Language': 'zh-Hans-CN;q=1',
        VersionCode: loginVersion,
        'User-Agent': `Android_ilife798_${loginVersion}`
      },
      signal: AbortSignal.timeout(15000), redirect: 'error'
    })
    const mime = rsp.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    const bytes = Buffer.from(await rsp.arrayBuffer())
    if (rsp.status !== 200 || !mime?.startsWith('image/') || !bytes.length) {
      let errorBody: unknown
      try { errorBody = JSON.parse(bytes.toString('utf8')) } catch { /* Non-JSON gateway error. */ }
      checkLoginRejection('获取图形验证码', rsp.status, errorBody)
      throw new UpstreamLoginError('UPSTREAM_CAPTCHA_INVALID', '上游未返回图形验证码，请稍后刷新')
    }
    return { mime, bytes }
  },
  async sendSms(phone: string, graphCode: string, key: string) {
    if (demo) return { code: 0, msg: '模拟短信已发送，验证码 798798' }
    return request('/acc/login/code', {
      ...loginProfile, loginStep: '发送短信', method: 'POST',
      body: { un: phone, authCode: graphCode, s: key }
    })
  },
  async login(phone: string, smsCode: string, useApp: boolean) {
    if (demo) return { code: 0, data: { al: { token: `demo-${useApp ? 'app' : 'user'}-${phone}`, uid: `uid-${phone.slice(-6)}` }, name: '演示用户' } }
    const signature = buildLatestLoginSignature(phone, smsCode, Date.now() + serverTimeOffsetMillis)
    return request(`/acc/login?sign=${encodeURIComponent(signature)}`, {
      ...loginProfile, loginStep: '验证短信', method: 'POST', body: buildLoginBody(phone, smsCode)
    })
  },
  async viewInfo(token: string, useApp = true, signal?: AbortSignal) {
    if (demo) return { code: 0, data: { id: 'demo-uid', name: '演示用户' } }
    if (protocol === 'legacy-dual') {
      return request('/acc/view-info', { token, applicationType: useApp ? '1,1' : '1,5', version: useApp ? '3.1.9' : '2.0.83', signal })
    }
    return request('/acc/view-info', { token, signal })
  },
  async taskData(account: AccountSecret, useApp: boolean, signal?: AbortSignal) {
    if (demo) return { code: 0, data: { __historyComplete: true, missions: [{ refId: 'DEMO_BROWSE', name: '浏览饮水知识', score: 20, limit: 1 }], dailyRSP: { adId: 'DAILY_CHECK_IN', score: 5 }, accScoreRsp: { totalScore: account.available_score, validScore: account.available_score, limits: [], daily: { week: 0 } } } }
    const token = useApp ? account.appToken : account.userToken
    const applicationType: ApplicationType = protocol === 'legacy-dual' && !useApp ? '1,5' : '1,1'
    const version = protocol === 'legacy-dual' && !useApp ? '2.0.178' : currentVersion
    const missions = await request('/acc/score/mission-lst', { token, applicationType, version, signal })
    if (missions?.code === 0) {
      const data = missions.data
      if (!Array.isArray(data?.missions)) return { code: -1, msg: '任务列表格式异常，未执行' }
      if (protocol === 'legacy-dual' || !Array.isArray(data.accScoreRsp?.limits) || availableScore(data) === null ||
          (data.dailyRSP?.adId && data.accScoreRsp?.daily?.week == null)) {
        try {
          const score = await request('/acc/score/acc-score', { token, applicationType, version, signal })
          if (score?.code === -99 || score?.code === -98) return score
          const extra = score?.data?.accScoreRsp ?? score?.data
          if (score?.code === 0 && extra && typeof extra === 'object' && !Array.isArray(extra)) {
            data.accScoreRsp = { ...data.accScoreRsp, ...extra }
          }
        } catch (error) {
          if (signal?.aborted || error instanceof ScoreThrottleError) throw error
          // A complete ledger may still confirm progress. Never infer zero from an error.
        }
      }
      data.__historyComplete = false
      const records: any[] = []
      let expectedRecords = 0
      try {
        for (let page = 0; page < 5; page++) {
          const history = await request(`/acc/score/score-lst?page=${page}&size=50&hasCount=1`, { token, applicationType, version, signal })
          if (history?.code === -99 || history?.code === -98) return history
          if (history?.code !== 0) break
          const pageData = history.data
          const items = Array.isArray(pageData) ? pageData : pageData?.list ?? pageData?.records
          if (!Array.isArray(items)) break
          const total = Number(pageData?.total ?? history.size)
          if (Number.isSafeInteger(total)) expectedRecords = Math.max(expectedRecords, total)
          records.push(...items)
          if (items.length < 50) {
            data.__historyComplete = records.length >= expectedRecords && records.every(item => historyTimestamp(item) !== null)
            break
          }
        }
      } catch (error) {
        if (signal?.aborted || error instanceof ScoreThrottleError) throw error
      }
      data.__todayDone = todayCompletedCounts({ data: records })
    }
    return missions
  },
  async sendScore(account: AccountSecret, adId: string, score: number, useApp: boolean, signIn = false, signal?: AbortSignal) {
    if (demo) return { code: 0, data: { addScore: score } }
    if (adId.trim() === SSV_VIDEO_MISSION_ID) {
      throw new Error('该视频任务已改为广告平台服务端回调，不能通过 score-send 代领')
    }
    const token = useApp ? account.appToken : account.userToken
    const uid = account.uid.length >= 8 ? account.uid : (await this.viewInfo(token, useApp, signal))?.data?.id || ''
    const salt = scoreSignSalt(useApp)
    if (protocol === 'legacy-dual' && !salt) throw new Error(`${useApp ? 'APP' : 'MINI'}_SIGN_SALT 未配置`)
    // The 3.1.11 keyed-BLAKE3 signature and legacy MD5 signature both use a
    // 30-second bucket. Calibrate from response JSON time, then HTTP Date.
    const built = buildScoreSendRequest({ protocol, useApp, adId, score, signIn, token, uid, salt, nowMillis: Date.now() + serverTimeOffsetMillis })
    return request(built.path, { method: 'POST', body: built.body, token, applicationType: built.applicationType, version: built.version, signal })
  },
  async accountScore(account: AccountSecret, signal?: AbortSignal) {
    if (demo) return { code: 0, data: { validScore: account.available_score, totalScore: account.available_score } }
    let failure: any = { code: -1, msg: '没有可用的积分登录信息' }
    let best: any = null
    for (const [token, useApp] of [[account.appToken, true], [account.userToken, false]] as const) {
      if (!token) continue
      try {
        const applicationType: ApplicationType = protocol === 'legacy-dual' && !useApp ? '1,5' : '1,1'
        const version = protocol === 'legacy-dual' && !useApp ? '2.0.178' : currentVersion
        const options = { token, applicationType, version, signal }
        const response = await request('/acc/score/acc-score', options)
        if (response?.code !== 0) { failure = response; continue }
        const value = availableScore(response.data)
        if (value === null) { failure = { code: -1, msg: '上游未返回有效的可用积分' }; continue }
        if (best && best.data.validScore !== value) return { code: -1, msg: '双端可用积分不一致，等待同步' }
        best = { code: 0, data: { ...(response.data.accScoreRsp ?? response.data), validScore: value } }
      } catch (error) {
        if (signal?.aborted || error instanceof ScoreThrottleError) throw error
        failure = { code: -1, msg: (error as Error).message }
      }
    }
    return best || failure
  },
  async master(account: AccountSecret) {
    if (demo) return { code: 0, data: { devices: [] } }
    return request('/ui/app/master', { token: account.appToken || account.userToken, applicationType: '1,1' })
  },
  async setUseScore(account: AccountSecret, enabled: boolean) {
    if (demo) return { code: 0, data: { useScore: Number(enabled) } }
    const response = await request('/acc/upt', { method: 'POST', body: { useScore: Number(enabled) }, token: account.appToken, applicationType: '1,1' })
    const echoed = response?.data?.useScore
    if (response?.code === 0 && echoed !== undefined && ![enabled, Number(enabled), String(Number(enabled))].includes(echoed)) {
      return { code: -1, msg: '上游未确认积分抵扣设置' }
    }
    return response
  },
  async startWater(account: AccountSecret, deviceId: string, paymentType: WaterPayment = 91) {
    if (demo) return { code: 0, data: { deviceId, paymentType } }
    const token = account.appToken
    let uid = account.uid
    if (uid.length < 8 || !serverTimeOffsetMillis) uid = (await this.viewInfo(token, true))?.data?.id || uid
    const query = waterStartQuery(deviceId, paymentType)
    const sign = buildLatestDeviceSignature(query, token, uid, '/api/v1/dev/start', Date.now() + serverTimeOffsetMillis)
    return request(`${buildWaterStartPath(deviceId, paymentType)}&sign=${encodeURIComponent(sign)}`, { token, applicationType: '1,1', version: currentVersion })
  },
  async stopWater(account: AccountSecret, deviceId: string) {
    if (demo) return { code: 0, data: { deviceId, payment: 0.18, waterMl: 720, score: 180 } }
    const token = account.appToken
    let uid = account.uid
    if (uid.length < 8 || !serverTimeOffsetMillis) uid = (await this.viewInfo(token, true))?.data?.id || uid
    const query = { did: deviceId, rcp: 'false' }
    const sign = buildLatestDeviceSignature(query, token, uid, '/api/v1/dev/end', Date.now() + serverTimeOffsetMillis)
    return request(`${buildWaterStopPath(deviceId)}&sign=${encodeURIComponent(sign)}`, { token, applicationType: '1,1', version: currentVersion })
  },
  async wallet(account: AccountSecret) {
    if (demo) return { code: 0, data: { aw: { id: 'demo-wallet', total: account.wallet_balance, ep: { id: 'demo-endpoint', name: '演示钱包' } } } }
    return request('/acc/wallet/owner?all=true', { token: account.appToken, applicationType: '1,1' })
  },
  async exchangeScore(account: AccountSecret, endpointId: string, score: number) {
    if (demo) return { code: 0, data: { sn: `demo-exchange-${account.id}-${Date.now()}-${score}` } }
    return request('/acc/score/score-use', {
      method: 'POST',
      body: buildScoreExchangeBody(endpointId, score),
      token: account.appToken,
      applicationType: '1,1'
    })
  },
  async bills(account: AccountSecret, page: number, size = 20, status = 3) {
    if (demo) return { code: 0, data: [] }
    const query = new URLSearchParams({ page: String(page), size: String(size), hasCount: String(page === 0), status: String(status) })
    return request(`/bill/lst-owner?${query}`, { token: account.appToken, applicationType: '1,1' })
  },
  async billDetail(account: AccountSecret, id: string) {
    if (demo) return { code: 0, data: { bill: { id, status: 3, type: 91, cata: 6, payment: .18 } } }
    return request(`/bill/view-full?id=${encodeURIComponent(id)}`, { token: account.appToken, applicationType: '1,1' })
  },
  async scoreHistory(account: AccountSecret, useApp: boolean, page = 0, size = 50) {
    if (demo) return { code: 0, data: [] }
    const token = useApp ? account.appToken : account.userToken
    const query = new URLSearchParams({ page: String(page), size: String(size), hasCount: '1' })
    return request(`/acc/score/score-lst?${query}`, { token, applicationType: protocol === 'legacy-dual' && !useApp ? '1,5' : '1,1', version: protocol === 'legacy-dual' && !useApp ? '2.0.178' : currentVersion })
  },
  async deviceStatus(account: AccountSecret, deviceId: string) {
    if (demo) return { code: 0, data: { device: { status: 1, gene: { status: 99 } } } }
    return request(buildDeviceStatusPath(deviceId), { token: account.appToken, applicationType: '1,1' })
  },
  async resolveQrDevice(account: AccountSecret, qrId: string) {
    if (demo) return { code: -1, data: null }
    return request(`/qr/use?id=${encodeURIComponent(qrId)}`, { token: account.appToken, applicationType: '1,1' })
  }
}

export function normalizeLoginResponse(response: any) {
  const data = response?.data || {}
  const auth = data?.al || data?.accountLogin || data
  return {
    token: String(auth?.token || auth?.authorization || data?.token || data?.authorization || '').trim(),
    uid: String(auth?.uid || auth?.id || data?.uid || data?.id || ''),
    eid: String(auth?.eid || data?.eid || ''),
    name: String(data?.name || data?.account?.name || '')
  }
}

export function collectDevices(value: unknown, out = new Map<string, string>()) {
  if (Array.isArray(value)) value.forEach(item => collectDevices(item, out))
  else if (value && typeof value === 'object') {
    const item = value as Record<string, unknown>
    const id = String(item.did ?? item.deviceId ?? '')
    if (/^[A-Za-z0-9_-]{6,64}$/.test(id)) out.set(id, String(item.name ?? item.deviceName ?? ''))
    for (const key of ['favos', 'devices']) {
      const list = item[key]
      if (!Array.isArray(list)) continue
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue
        const device = entry as Record<string, unknown>
        const deviceId = String(device.did ?? device.deviceId ?? device.id ?? '')
        if (/^[A-Za-z0-9_-]{6,64}$/.test(deviceId)) out.set(deviceId, String(device.name ?? device.deviceName ?? ''))
      }
    }
    Object.values(item).forEach(child => collectDevices(child, out))
  }
  return out
}

export function parseDeviceStatus(response: any) {
  if (response?.code !== 0) return null
  const device = response?.data?.device
  if (!device || typeof device !== 'object') return null
  if (device.status === undefined || device.gene?.status === undefined) return null
  const deviceStatus = Number(device.status)
  const geneStatus = Number(device.gene.status)
  if (!Number.isFinite(deviceStatus) || !Number.isFinite(geneStatus)) return null
  return {
    online: deviceStatus !== 0,
    disabled: geneStatus === 98,
    available: deviceStatus !== 0 && geneStatus === 99,
    geneStatus
  }
}

function historyTimestamp(item: any) {
  const value = item?.ctime ?? item?.createdAt ?? 0
  const raw = typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value.trim()) ? Date.parse(value) : Number(value)
  const timestamp = raw < 100_000_000_000 ? raw * 1000 : raw
  return timestamp > 0 && timestamp <= 8.64e15 ? timestamp : null
}

export function todayCompletedCounts(response: any, now = Date.now()) {
  const data = response?.data
  const items = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.records) ? data.records : []
  const shanghai = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' })
  const targetDay = shanghai.format(new Date(now))
  const result: Record<string, number> = {}
  for (const item of items) {
    const timestamp = historyTimestamp(item)
    if (timestamp === null || shanghai.format(new Date(timestamp)) !== targetDay) continue
    const nested = item?.data
    const scoreKeys = ['score', 'spend', 'changeScore', 'change_score', 'amount', 'value', 'num', 'points', 'addScore']
    const rawScore = scoreKeys.map(key => item?.[key] ?? nested?.[key]).find(value => value !== undefined && value !== null && value !== '')
    const numericScore = Number(rawScore ?? 0)
    const type = Number(item?.type ?? nested?.type ?? 0)
    if (!Number.isFinite(numericScore) || numericScore <= 0 || type === 107 || item?.spend !== undefined || nested?.spend !== undefined) continue
    const refId = String(item?.data?.adId ?? item?.adId ?? '').trim()
    if (refId) result[refId] = (result[refId] || 0) + 1
  }
  return result
}

export function shanghaiWeekday(now = Date.now()) {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'short' }).format(new Date(now))
  return ({ Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 } as Record<string, number>)[weekday] || 1
}

export function normalizeDeviceId(raw: string) {
  const input = decodeURIComponent(raw.trim())
  const keyed = input.match(/(?:^|[?&#;,\s{])["']?(?:did|deviceId|device_id|id)["']?\s*(?:=|:)\s*["']?([^&#/,}\s"']+)/i)?.[1]
  const candidate = (keyed || input).replace(/^did:/i, '').replace(/^['"]|['"]$/g, '').trim().slice(0, 160)
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(candidate) || !/\d/.test(candidate)) throw new Error('未识别到有效设备编号')
  return candidate
}
