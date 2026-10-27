import { createHash } from 'node:crypto'
import type { AccountSecret } from './db.js'

const gateway = (process.env.API_GATEWAY || '').replace(/\/$/, '')
const demo = process.env.DEMO_MODE !== 'false' || !gateway || gateway.includes('example.com')
const md5 = (value: string) => createHash('md5').update(value).digest('hex')
const currentVersion = process.env.UPSTREAM_VERSION || '3.1.9'
const protocol = process.env.UPSTREAM_PROTOCOL === 'legacy-dual' ? 'legacy-dual' : 'latest'
let serverTimeOffsetMillis = 0

// v1.3.10 uses one score signature salt for both tokens. The older Android
// protocol has two incompatible salts and must be selected explicitly.
const scoreSignSalt = (useApp: boolean) => protocol === 'latest'
  ? process.env.SIGN_SALT || ''
  : useApp ? process.env.APP_SIGN_SALT || '' : process.env.MINI_SIGN_SALT || ''
const legacyLoginSalt = () => process.env.APP_SIGN_SALT || ''

type ApplicationType = '1,1' | '1,5'
type RequestOptions = { method?: string; body?: unknown; token?: string; applicationType?: ApplicationType; version?: string; signal?: AbortSignal }

export type UpstreamProtocol = 'latest' | 'legacy-dual'
export function buildScoreSendRequest(input: { protocol: UpstreamProtocol; useApp: boolean; adId: string; score: number; signIn: boolean; token: string; uid: string; salt: string; nowMillis: number }) {
  if (!input.salt) throw new Error('积分签名盐未配置')
  const bucket = 30 * Math.floor(input.nowMillis / 30000)
  const signature = md5(input.adId + bucket + input.token.slice(-8) + input.uid.slice(-8) + input.salt)
  const legacyMini = input.protocol === 'legacy-dual' && !input.useApp
  const body: Record<string, unknown> = input.signIn
    ? { [legacyMini ? 'weekDay' : 'weekday']: shanghaiWeekday(input.nowMillis), adId: input.adId }
    : { adId: input.adId, type: 101 }
  if (input.protocol === 'legacy-dual' && input.useApp) {
    body.addScore = input.score
    body.addScoreType = input.signIn ? 1 : input.adId === '1705776998' ? 2 : 4
  }
  return {
    path: `/acc/score/score-send?sign=${signature}${legacyMini ? '' : '&s=1'}`,
    body,
    applicationType: (legacyMini ? '1,5' : '1,1') as ApplicationType,
    version: legacyMini ? '2.0.178' : '3.1.9'
  }
}

export function buildLoginBody(phone: string, smsCode: string, cid = '') {
  return { openCode: '', authCode: smsCode, un: phone, cid: cid.trim() }
}

export function buildWaterStartPath(deviceId: string, paymentType: 91 | 21) {
  const query = new URLSearchParams({ did: deviceId, upgrade: 'true', ptype: String(paymentType), args: '', rcp: 'false', cnt: '1' })
  return `/dev/start?${query}`
}

/**
 * The device start endpoint may time out after the machine has already begun
 * dispensing. Only an explicit upstream business failure is safe to retry with
 * Alipay passwordless; an absent/malformed response must be reconciled instead
 * of sending a second start command.
 */
export function shouldFallbackToAlipay(response: unknown) {
  if (!response || typeof response !== 'object' || !('code' in response)) return false
  const code = Number((response as { code: unknown }).code)
  return Number.isFinite(code) && code !== 0 && code !== -99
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
  return `/ui/app/dev/status?did=${encodeURIComponent(deviceId)}&more=false`
}

async function request(path: string, options: RequestOptions = {}) {
  if (!gateway) throw new Error('API_GATEWAY 未配置')
  const version = options.version || currentVersion
  const timeoutSignal = AbortSignal.timeout(30000)
  const response = await fetch(gateway + path, {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(options.applicationType ? { ApplicationType: options.applicationType } : {}),
      'Accept-Language': 'zh-Hans-CN;q=1',
      'VersionCode': version,
      ...(options.token ? { Authorization: options.token } : {}),
      'User-Agent': `Android_ilife798_${version}`
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal,
    redirect: 'error'
  })
  const serverTime = Date.parse(response.headers.get('date') || '')
  if (Number.isFinite(serverTime)) serverTimeOffsetMillis = serverTime - Date.now()
  const text = await response.text()
  let json: any
  try { json = JSON.parse(text) } catch { throw new Error(`上游返回异常（HTTP ${response.status}）`) }
  if (!response.ok) throw new Error(json?.msg || `上游请求失败（HTTP ${response.status}）`)
  return json
}

export const upstream = {
  demo,
  async captcha(key: string) {
    if (demo) return { mime: 'image/svg+xml', bytes: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="180" height="64"><rect width="100%" height="100%" rx="10" fill="#14222b"/><text x="28" y="43" font-size="30" fill="#43c2aa" font-family="monospace">7988</text></svg>`) }
    const rsp = await fetch(`${gateway}/captcha/?s=${encodeURIComponent(key)}&r=${Date.now()}`, { signal: AbortSignal.timeout(15000), redirect: 'error' })
    return { mime: rsp.headers.get('content-type') || 'image/png', bytes: Buffer.from(await rsp.arrayBuffer()) }
  },
  async sendSms(phone: string, graphCode: string, key: string, useApp: boolean) {
    if (demo) return { code: 0, msg: '模拟短信已发送，验证码 798798' }
    // Latest sends no ApplicationType here; legacy clients use their selected channel.
    return request('/acc/login/code', { method: 'POST', body: { un: phone, authCode: graphCode, s: key }, ...(protocol === 'legacy-dual' ? { applicationType: useApp ? '1,1' as const : '1,5' as const, version: useApp ? '3.1.9' : '2.0.83' } : {}) })
  },
  async login(phone: string, smsCode: string, useApp: boolean) {
    if (demo) return { code: 0, data: { al: { token: `demo-${useApp ? 'app' : 'user'}-${phone}`, uid: `uid-${phone.slice(-6)}` }, name: '演示用户' } }
    const cid = process.env.API_CID?.trim()
    // v1.3.10 uses the same configured cid for both login channels. Leaving it
    // unset keeps compatibility with clients whose deployment has no assigned cid.
    if (protocol === 'latest') {
      return request('/acc/login', { method: 'POST', body: buildLoginBody(phone, smsCode, cid), applicationType: useApp ? '1,1' : '1,5' })
    }
    const body = useApp ? { authCode: smsCode, un: phone } : buildLoginBody(phone, smsCode, cid)
    const salt = legacyLoginSalt()
    if (useApp && !salt) throw new Error('legacy-dual 用水端登录需要 APP_SIGN_SALT')
    const suffix = useApp ? `?sign=${md5(`authCode=${smsCode}&un=${phone}${salt}`)}` : ''
    return request('/acc/login' + suffix, { method: 'POST', body, applicationType: useApp ? '1,1' : '1,5', version: useApp ? '3.1.9' : '2.0.83' })
  },
  async viewInfo(token: string, useApp = true, signal?: AbortSignal) {
    if (demo) return { code: 0, data: { id: 'demo-uid', name: '演示用户' } }
    if (protocol === 'legacy-dual') {
      return request('/acc/view-info', { token, applicationType: useApp ? '1,1' : '1,5', version: useApp ? '3.1.9' : '2.0.83', signal })
    }
    const response = await request('/ui/app/master', { token, applicationType: '1,1', signal })
    if (response?.code !== 0) return response
    const account = response?.data?.account || {}
    return { ...response, data: { ...response.data, id: account.id, name: account.name } }
  },
  async taskData(account: AccountSecret, useApp: boolean, signal?: AbortSignal) {
    if (demo) return { code: 0, data: { missions: [{ refId: 'DEMO_BROWSE', name: '浏览饮水知识', score: 20, limit: 1 }], dailyRSP: { adId: 'DAILY_CHECK_IN', score: 5 }, accScoreRsp: { totalScore: account.available_score, validScore: account.available_score, limits: [], daily: { week: 0 } } } }
    const token = useApp ? account.appToken : account.userToken
    const applicationType: ApplicationType = protocol === 'legacy-dual' && !useApp ? '1,5' : '1,1'
    const version = protocol === 'legacy-dual' && !useApp ? '2.0.178' : '3.1.9'
    const missions = await request('/acc/score/mission-lst', { token, applicationType, version, signal })
    if (missions?.code === 0) {
      if (protocol === 'legacy-dual') {
        try {
          const score = await request('/acc/score/acc-score', { token, applicationType, version, signal })
          if (score?.code === 0) missions.data.accScoreRsp = score.data
        } catch (error) {
          if (signal?.aborted) throw error
          /* Keep the mission list; final verification will report failure. */
        }
      }
      try {
        const records: any[] = []
        for (let page = 0; page < 5; page++) {
          const history = await request(`/acc/score/score-lst?page=${page}&size=50&hasCount=1`, { token, applicationType, version, signal })
          if (history?.code !== 0) break
          const data = history?.data
          const items = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.records) ? data.records : []
          records.push(...items)
          if (items.length < 50) break
        }
        missions.data.__todayDone = todayCompletedCounts({ data: records })
      } catch (error) {
        if (signal?.aborted) throw error
        /* 流水仅用于防重复；读取失败时继续使用任务列表的 limits。 */
      }
    }
    return missions
  },
  async sendScore(account: AccountSecret, adId: string, score: number, useApp: boolean, signIn = false, signal?: AbortSignal) {
    if (demo) return { code: 0, data: { addScore: score } }
    const token = useApp ? account.appToken : account.userToken
    const uid = account.uid || (await this.viewInfo(token, useApp, signal))?.data?.id || ''
    const salt = scoreSignSalt(useApp)
    if (!salt) throw new Error(protocol === 'latest' ? 'SIGN_SALT 未配置' : `${useApp ? 'APP' : 'MINI'}_SIGN_SALT 未配置`)
    // The signature is tied to a 30-second bucket. Use the upstream HTTP Date
    // offset for every protocol so a slightly skewed VPS clock cannot make all
    // otherwise-correct sign-in and mission requests fail at once.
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
        const version = protocol === 'legacy-dual' && !useApp ? '2.0.178' : '3.1.9'
        const response = await request(protocol === 'legacy-dual' ? '/acc/score/acc-score' : '/acc/score/mission-lst', { token, applicationType, version, signal })
        if (response?.code !== 0) { failure = response; continue }
        const data = protocol === 'legacy-dual' ? response?.data || {} : response?.data?.accScoreRsp || {}
        const value = Number(data?.validScore ?? data?.totalScore)
        if (Number.isFinite(value) && value >= 0 && (!best || value > Number(best.data?.validScore ?? best.data?.totalScore ?? -1))) best = { code: 0, data }
      } catch (error) {
        if (signal?.aborted) throw error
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
    return request('/acc/upt', { method: 'POST', body: { useScore: Number(enabled) }, token: account.appToken, applicationType: '1,1' })
  },
  async startWater(account: AccountSecret, deviceId: string, paymentType: 91 | 21) {
    if (demo) return { code: 0, data: { deviceId, paymentType } }
    return request(buildWaterStartPath(deviceId, paymentType), { token: account.appToken, applicationType: '1,1' })
  },
  async stopWater(account: AccountSecret, deviceId: string) {
    if (demo) return { code: 0, data: { deviceId, payment: 0.18, waterMl: 720, score: 180 } }
    return request(buildWaterStopPath(deviceId), { token: account.appToken, applicationType: '1,1' })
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
    return request(`/acc/score/score-lst?${query}`, { token, applicationType: protocol === 'legacy-dual' && !useApp ? '1,5' : '1,1', version: protocol === 'legacy-dual' && !useApp ? '2.0.178' : '3.1.9' })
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
    token: String(auth?.token || auth?.authorization || data?.token || data?.authorization || ''),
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

export function todayCompletedCounts(response: any, now = Date.now()) {
  const data = response?.data
  const items = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.records) ? data.records : []
  const shanghai = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' })
  const targetDay = shanghai.format(new Date(now))
  const result: Record<string, number> = {}
  for (const item of items) {
    const value = item?.ctime ?? item?.createdAt ?? 0
    const rawTime = typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value.trim()) ? Date.parse(value) : Number(value)
    if (!Number.isFinite(rawTime) || rawTime <= 0) continue
    const timestamp = rawTime < 100_000_000_000 ? rawTime * 1000 : rawTime
    if (shanghai.format(new Date(timestamp)) !== targetDay) continue
    const nested = item?.data
    const scoreKeys = ['score', 'spend', 'changeScore', 'change_score', 'amount', 'value', 'num', 'points', 'addScore']
    const rawScore = scoreKeys.map(key => item?.[key] ?? nested?.[key]).find(value => value !== undefined && value !== null && value !== '')
    const numericScore = Number(rawScore ?? 0)
    const type = Number(item?.type ?? nested?.type ?? 0)
    if (!Number.isFinite(numericScore) || numericScore <= 0 || type === 107 || item?.spend !== undefined || nested?.spend !== undefined) continue
    const refId = String(item?.data?.adId ?? item?.adId ?? '')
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
