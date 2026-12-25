import { describe, expect, it } from 'vitest'
import {
  buildDeviceStatusPath,
  buildLatestDeviceSignature,
  buildLatestLoginSignature,
  buildLatestScoreSignature,
  buildLoginBody,
  buildScoreSendRequest,
  buildScoreExchangeBody,
  buildWaterStartPath,
  buildWaterStopPath,
  collectDevices,
  normalizeDeviceId,
  normalizeLoginResponse,
  parseDeviceStatus,
  todayCompletedCounts
} from '../server/upstream.js'

describe('latest upstream request shapes', () => {
  it('两端登录不再混入旧版小程序字段', () => {
    expect(buildLoginBody('13800000000', '123456')).toEqual({ authCode: '123456', un: '13800000000' })
  })

  it('freezes the verified water start, stop and status query parameters', () => {
    expect(buildWaterStartPath('460088696945')).toBe('/dev/start?did=460088696945&upgrade=true&ptype=91&rcp=false&cnt=1')
    expect(buildWaterStopPath('dev/with space')).toBe('/dev/end?did=dev%2Fwith%20space&rcp=false')
    expect(buildDeviceStatusPath('dev/with space')).toBe('/ui/app/dev/status?did=dev%2Fwith%20space&more=false&promo=false')
  })

  it('uses the same 3.1.11 keyed device signature as the latest iOS client', () => {
    expect(buildLatestDeviceSignature(
      { did: '460088696945', upgrade: 'true', ptype: '91', rcp: 'false', cnt: '1' },
      'device-token-123456789', 'device-uid-123456789', '/api/v1/dev/start', Date.parse('2026-12-23T00:00:00Z')
    )).toMatch(/^[a-f0-9]{32}$/)
  })

  it('builds the verified score-to-wallet payload for v1.3.10 base-tier quantities', () => {
    expect(buildScoreExchangeBody(' wallet-endpoint ', 100)).toEqual({ ep: { id: 'wallet-endpoint' }, score: 100, type: 1 })
    expect(buildScoreExchangeBody('wallet-endpoint', 300)).toEqual({ ep: { id: 'wallet-endpoint' }, score: 300, type: 1 })
    expect(buildScoreExchangeBody('wallet-endpoint', 1000)).toEqual({ ep: { id: 'wallet-endpoint' }, score: 1000, type: 1 })
    expect(() => buildScoreExchangeBody('wallet-endpoint', 350)).toThrow('100 的正整数倍')
    expect(() => buildScoreExchangeBody(' ', 100)).toThrow('钱包信息缺失')
  })

  it('keeps latest single-salt and legacy dual-channel score contracts separate', () => {
    const common = { adId: 'TASK_A', score: 5, token: 'token-12345678', uid: 'uid-abcdefgh', salt: 'secret', nowMillis: Date.parse('2026-10-26T00:00:00Z') }
    expect(buildScoreSendRequest({ ...common, protocol: 'latest', useApp: false, signIn: false })).toMatchObject({
      body: { adId: 'TASK_A', type: 101, addScore: 5, addScoreType: 2 }, applicationType: '1,1', version: '3.1.11'
    })
    expect(buildScoreSendRequest({ ...common, protocol: 'latest', useApp: false, signIn: false }).path).toBe('/acc/score/score-send?sign=37637a02ffb1ed78b903b33eacbf1459&s=1')
    expect(buildLatestLoginSignature('13800000000', '123456', common.nowMillis)).toBe('b7a898c6ab8068a559b70151945d3bb7')
    expect(buildLatestScoreSignature('popsreen', common.token, common.uid, common.nowMillis)).toMatch(/^[a-f0-9]{32}$/)
    expect(buildScoreSendRequest({ ...common, protocol: 'latest', useApp: true, signIn: true })).toMatchObject({
      body: { weekday: 1, addScore: 5, addScoreType: 1, adId: 'TASK_A' }, applicationType: '1,1', version: '3.1.11'
    })
    expect(buildScoreSendRequest({ ...common, adId: 'popsreen', protocol: 'latest', useApp: true, signIn: false }).body.addScoreType).toBe(4)
    expect(buildScoreSendRequest({ ...common, adId: 'hzmlnov', protocol: 'latest', useApp: true, signIn: false }).body.addScoreType).toBe(5)
    expect(buildScoreSendRequest({ ...common, adId: 'linkshangou', protocol: 'latest', useApp: true, signIn: false }).body.addScoreType).toBe(6)
    expect(buildScoreSendRequest({ ...common, protocol: 'legacy-dual', useApp: true, signIn: false })).toMatchObject({
      body: { adId: 'TASK_A', type: 101, addScore: 5, addScoreType: 4 }, applicationType: '1,1', version: '3.1.9'
    })
    expect(buildScoreSendRequest({ ...common, protocol: 'legacy-dual', useApp: false, signIn: true })).toMatchObject({
      body: { weekDay: 1, adId: 'TASK_A' }, applicationType: '1,5', version: '2.0.178'
    })
    expect(buildScoreSendRequest({ ...common, protocol: 'legacy-dual', useApp: false, signIn: true }).path).not.toContain('&s=1')
  })
})

describe('upstream login response compatibility', () => {
  it('reads the current nested account login payload', () => {
    expect(normalizeLoginResponse({ data: { al: { token: 'token-1', uid: 'uid-1' }, name: '测试账号' } })).toEqual({
      token: 'token-1', uid: 'uid-1', eid: '', name: '测试账号'
    })
  })

  it('keeps compatibility with a flat payload', () => {
    expect(normalizeLoginResponse({ data: { token: 'token-2', id: 'uid-2', eid: 'e-2' } })).toEqual({
      token: 'token-2', uid: 'uid-2', eid: 'e-2', name: ''
    })
  })
})

describe('device input compatibility', () => {
  it('accepts a direct device number', () => {
    expect(normalizeDeviceId('460088696945')).toBe('460088696945')
  })

  it('extracts did from a scanned QR url', () => {
    expect(normalizeDeviceId('https://example.test/bind?did=460088696945&from=qr')).toBe('460088696945')
  })

  it('rejects unrelated QR content', () => {
    expect(() => normalizeDeviceId('https://example.test/welcome')).toThrow('未识别到有效设备编号')
  })
})

describe('device synchronization', () => {
  it('finds device identifiers in nested upstream responses', () => {
    const devices = collectDevices({ zones: [{ data: [{ did: '460088696945', name: '热水' }] }] })
    expect([...devices.entries()]).toEqual([['460088696945', '热水']])
  })

  it('reads the current favos response shape without treating the account as a device', () => {
    const devices = collectDevices({ account: { id: 'account-123', name: '账号' }, favos: [{ id: '460088696945', name: '常温水' }] })
    expect([...devices.entries()]).toEqual([['460088696945', '常温水']])
  })
})

describe('device status precheck', () => {
  it('recognizes an available device', () => {
    expect(parseDeviceStatus({ code: 0, data: { device: { status: 1, gene: { status: 99 } } } })).toMatchObject({ online: true, disabled: false, available: true })
  })

  it('recognizes offline and disabled devices', () => {
    expect(parseDeviceStatus({ code: 0, data: { device: { status: 0, gene: { status: 99 } } } })?.online).toBe(false)
    expect(parseDeviceStatus({ code: 0, data: { device: { status: 1, gene: { status: 98 } } } })?.disabled).toBe(true)
  })

  it('fails closed when the status response is incomplete', () => {
    expect(parseDeviceStatus({ code: 0, data: { device: { status: 1 } } })).toBeNull()
    expect(parseDeviceStatus({ code: -1, data: { device: { status: 1, gene: { status: 99 } } } })).toBeNull()
  })
})

describe('score history reconciliation', () => {
  it('counts only records from today in Asia/Shanghai', () => {
    const now = Date.parse('2026-10-26T12:00:00Z')
    const counts = todayCompletedCounts({ data: { list: [
      { ctime: Date.parse('2026-10-26T01:00:00Z'), score: 5, data: { adId: 'task-a' } },
      { ctime: Math.floor(Date.parse('2026-10-26T02:00:00Z') / 1000), score: 5, adId: 'task-a' },
      { ctime: Date.parse('2026-10-25T01:00:00Z'), score: 5, data: { adId: 'task-a' } },
      { ctime: Date.parse('2026-10-26T03:00:00Z'), score: 0, data: { adId: 'task-a' } },
      { ctime: Date.parse('2026-10-26T04:00:00Z'), spend: 5, data: { adId: 'task-a' } }
    ] } }, now)
    expect(counts).toEqual({ 'task-a': 2 })
  })
})
