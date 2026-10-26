import { createHash } from 'node:crypto'
import type { AccountSecret } from './db.js'

const gateway = (process.env.API_GATEWAY || '').replace(/\/$/, '')
const demo = process.env.DEMO_MODE !== 'false' || !gateway || gateway.includes('example.com')
const md5 = (value: string) => createHash('md5').update(value).digest('hex')
let appServerTimeOffsetMillis = 0

function sign(adId: string, token: string, uid: string, useApp: boolean) {
  const salt = useApp ? process.env.APP_SIGN_SALT : process.env.MINI_SIGN_SALT
  if (!salt) throw new Error(`${useApp ? 'APP' : 'MINI'}_SIGN_SALT 未配置`)
  const bucket = 30 * Math.floor((Date.now() + (useApp ? appServerTimeOffsetMillis : 0)) / 30000)
  return md5(adId + bucket + token.slice(-8) + uid.slice(-8) + salt)
}

async function request(path: string, options: { method?: string; body?: unknown; token?: string; useApp?: boolean; version?: string } = {}) {
  if (!gateway) throw new Error('API_GATEWAY 未配置')
  const response = await fetch(gateway + path, {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      'ApplicationType': options.useApp ? '1,1' : '1,5',
      'ApplicationVersion': options.version || (options.useApp ? '3.1.9' : '2.0.178'),
      ...(options.token ? { Authorization: options.token } : {}),
      'User-Agent': 'Life798Web/1.0'
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(15000)
  })
  if (options.useApp && (options.version || '3.1.9') === '3.1.9') {
    const serverTime = Date.parse(response.headers.get('date') || '')
    if (Number.isFinite(serverTime)) appServerTimeOffsetMillis = serverTime - Date.now()
  }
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
    const rsp = await fetch(`${gateway}/captcha/?s=${encodeURIComponent(key)}&r=${Date.now()}`, { signal: AbortSignal.timeout(15000) })
    return { mime: rsp.headers.get('content-type') || 'image/png', bytes: Buffer.from(await rsp.arrayBuffer()) }
  },
  async sendSms(phone: string, graphCode: string, key: string, useApp: boolean) {
    if (demo) return { code: 0, msg: '模拟短信已发送，验证码 798798' }
    return request('/acc/login/code', { method: 'POST', body: { un: phone, authCode: graphCode, s: key }, useApp, version: useApp ? '3.1.9' : '2.0.83' })
  },
  async login(phone: string, smsCode: string, useApp: boolean) {
    if (demo) return { code: 0, data: { token: `demo-${useApp ? 'app' : 'user'}-${phone}`, id: `uid-${phone.slice(-6)}`, name: '演示用户' } }
    const suffix = useApp ? `?sign=${md5(`authCode=${smsCode}&un=${phone}${process.env.APP_SIGN_SALT || ''}`)}` : ''
    const body: any = { authCode: smsCode, un: phone }
    if (!useApp) Object.assign(body, { openCode: '', cid: process.env.API_CID || '' })
    return request('/acc/login' + suffix, { method: 'POST', body, useApp, version: useApp ? '3.1.9' : '2.0.83' })
  },
  async viewInfo(token: string, useApp = false) { return demo ? { code: 0, data: { id: 'demo-uid', name: '演示用户' } } : request('/acc/view-info', { token, useApp }) },
  async taskData(account: AccountSecret, useApp: boolean) {
    if (demo) return { code: 0, data: { missions: [{ refId: 'DEMO_BROWSE', name: '浏览饮水知识', score: 20, limit: 1 }], dailyRSP: { adId: 'DAILY_CHECK_IN', score: 5 }, accScoreRsp: { totalScore: account.available_score, validScore: account.available_score, limits: [], daily: { week: 0 } } } }
    const token = useApp ? account.appToken : account.userToken
    const missions = await request('/acc/score/mission-lst', { token, useApp })
    const score = await request('/acc/score/acc-score', { token, useApp })
    if (missions?.code === 0 && score?.code === 0) missions.data.accScoreRsp = score.data
    return missions
  },
  async sendScore(account: AccountSecret, adId: string, score: number, useApp: boolean, signIn = false) {
    if (demo) return { code: 0, data: { addScore: score } }
    const token = useApp ? account.appToken : account.userToken
    const uid = account.uid || (await this.viewInfo(token, useApp))?.data?.id || ''
    const body: any = signIn
      ? { [useApp ? 'weekday' : 'weekDay']: ((new Date().getDay() + 6) % 7) + 1, adId }
      : { adId, type: 101 }
    if (useApp) Object.assign(body, { addScore: score, addScoreType: signIn ? 1 : (adId === '1705776998' ? 2 : 4) })
    const signedPath = `/acc/score/score-send?sign=${sign(adId, token, uid, useApp)}${useApp ? '&s=1' : ''}`
    return request(signedPath, { method: 'POST', body, token, useApp })
  },
  async accountScore(account: AccountSecret) {
    if (demo) return { code: 0, data: { validScore: account.available_score, totalScore: account.available_score } }
    const useApp = !account.userToken
    return request('/acc/score/acc-score', { token: useApp ? account.appToken : account.userToken, useApp })
  },
  async master(account: AccountSecret) {
    if (demo) return { code: 0, data: { devices: [] } }
    const useApp = !!account.appToken
    return request('/ui/app/master', { token: useApp ? account.appToken : account.userToken, useApp })
  },
  async setUseScore(account: AccountSecret, enabled: boolean) {
    if (demo) return { code: 0, data: { useScore: Number(enabled) } }
    return request('/acc/upt', { method: 'POST', body: { useScore: Number(enabled) }, token: account.appToken, useApp: true, version: '3.1.9' })
  },
  async startWater(account: AccountSecret, deviceId: string, paymentType: 91 | 21) {
    if (demo) return { code: 0, data: { deviceId, paymentType } }
    return request(`/dev/start?did=${encodeURIComponent(deviceId)}&upgrade=true&ptype=${paymentType}&rcp=false`, { token: account.appToken, useApp: true, version: '3.1.9' })
  },
  async stopWater(account: AccountSecret, deviceId: string) {
    if (demo) return { code: 0, data: { deviceId, payment: 0.18, waterMl: 720, score: 180 } }
    return request(`/dev/end?did=${encodeURIComponent(deviceId)}&rcp=false`, { token: account.appToken, useApp: true, version: '3.1.9' })
  },
  async bills(account: AccountSecret, page: number) {
    if (demo) return { code: 0, data: [] }
    return request(`/bill/lst-owner?page=${page}&size=20`, { token: account.appToken, useApp: true, version: '3.1.9' })
  },
  async billDetail(account: AccountSecret, id: string) {
    if (demo) return { code: 0, data: { bill: { id, status: 3, type: 91, cata: 6, payment: .18 } } }
    return request(`/bill/view-full?id=${encodeURIComponent(id)}`, { token: account.appToken, useApp: true, version: '3.1.9' })
  }
}

export function collectDevices(value: unknown, out = new Map<string, string>()) {
  if (Array.isArray(value)) value.forEach(item => collectDevices(item, out))
  else if (value && typeof value === 'object') {
    const item = value as Record<string, unknown>
    const id = String(item.did ?? item.deviceId ?? '')
    if (/^[A-Za-z0-9_-]{6,64}$/.test(id)) out.set(id, String(item.name ?? item.deviceName ?? ''))
    Object.values(item).forEach(child => collectDevices(child, out))
  }
  return out
}

export function normalizeDeviceId(raw: string) {
  const input = decodeURIComponent(raw.trim())
  const keyed = input.match(/(?:^|[?&#;,\s{])["']?(?:did|deviceId|device_id|id)["']?\s*(?:=|:)\s*["']?([^&#/,}\s"']+)/i)?.[1]
  const candidate = (keyed || input).replace(/^did:/i, '').replace(/^['"]|['"]$/g, '').trim().slice(0, 160)
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(candidate) || !/\d/.test(candidate)) throw new Error('未识别到有效设备编号')
  return candidate
}
