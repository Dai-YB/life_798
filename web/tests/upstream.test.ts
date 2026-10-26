import { describe, expect, it } from 'vitest'
import { collectDevices, normalizeDeviceId, normalizeLoginResponse, parseDeviceStatus, todayCompletedCounts } from '../server/upstream.js'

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
})

describe('score history reconciliation', () => {
  it('counts only records from today in Asia/Shanghai', () => {
    const now = Date.parse('2026-10-26T12:00:00Z')
    const counts = todayCompletedCounts({ data: { list: [
      { ctime: Date.parse('2026-10-26T01:00:00Z'), data: { adId: 'task-a' } },
      { ctime: Math.floor(Date.parse('2026-10-26T02:00:00Z') / 1000), adId: 'task-a' },
      { ctime: Date.parse('2026-10-25T01:00:00Z'), data: { adId: 'task-a' } }
    ] } }, now)
    expect(counts).toEqual({ 'task-a': 2 })
  })
})
