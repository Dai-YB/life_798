import { describe, expect, it } from 'vitest'
import { collectDevices, normalizeDeviceId } from '../server/upstream.js'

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
})
