import { describe, expect, it } from 'vitest'
import {
  estimateWaterMl,
  normalizeEpochMillis,
  parseBillDetail,
  parseBillList,
  parseDeviceInput,
  parseScoreRecords,
  parseWalletOwner,
  resolveQrPayload
} from '../server/upstream-data.js'

describe('device and QR payload parsing', () => {
  it('accepts direct device identifiers and did links', () => {
    expect(parseDeviceInput(' 460088696945 ')).toEqual({ deviceId: '460088696945', qrId: null })
    expect(parseDeviceInput('https://example.test/bind?did=460088696946&from=qr')).toEqual({
      deviceId: '460088696946', qrId: null
    })
  })

  it('accepts app device deep links', () => {
    expect(parseDeviceInput('ilife798s://i/device/nav?id=863781051223338')).toEqual({
      deviceId: '863781051223338', qrId: null
    })
    expect(parseDeviceInput('ilife798s://i/device/nfc?id=dev123abc&from=nfc')).toEqual({
      deviceId: 'dev123abc', qrId: null
    })
  })

  it('distinguishes QR exchange links from generic device links', () => {
    for (const kind of ['b', 's', 'billing', 'vip', 'wallet']) {
      expect(parseDeviceInput(`https://i.ilife798.com/q/1/${kind}?id=qr_123`)).toEqual({
        deviceId: null, qrId: 'qr_123'
      })
    }
    expect(parseDeviceInput('https://i.ilife798.com/q/1/bm?/tok-1')).toEqual({
      deviceId: null, qrId: 'bm?/tok-1'
    })
    expect(parseDeviceInput('https://i.ilife798.com/q/12345/460088696945')).toEqual({
      deviceId: '460088696945', qrId: null
    })
    expect(parseDeviceInput('unrelated QR text')).toEqual({ deviceId: null, qrId: null })
  })

  it('only resolves QR types 3 and 8 with a device id', () => {
    expect(resolveQrPayload({ code: 0, data: { qr: { type: 3 }, dev: { id: 'dev-3' } } })).toEqual({
      type: 3, deviceId: 'dev-3'
    })
    expect(resolveQrPayload({ qr: { type: '8' }, dev: { id: 'dev-8' } })).toEqual({
      type: 8, deviceId: 'dev-8'
    })
    expect(resolveQrPayload({ code: 0, data: { qr: { type: 99 }, dev: { id: 'dev-99' } } })).toBeNull()
    expect(resolveQrPayload({ code: 0, data: { qr: { type: 3 }, dev: {} } })).toBeNull()
    expect(resolveQrPayload({ code: -1, data: { qr: { type: 3 }, dev: { id: 'dev-3' } } })).toBeNull()
  })
})

describe('time normalization', () => {
  it('normalizes seconds, milliseconds, and date strings', () => {
    expect(normalizeEpochMillis(1_700_000_000)).toBe(1_700_000_000_000)
    expect(normalizeEpochMillis('1700000000000')).toBe(1_700_000_000_000)
    expect(normalizeEpochMillis('2026-10-26T08:30:00.000Z')).toBe(Date.parse('2026-10-26T08:30:00.000Z'))
    expect(normalizeEpochMillis('not-a-date')).toBeNull()
    expect(normalizeEpochMillis(0)).toBeNull()
  })
})

describe('wallet and bill parsing', () => {
  it('reads the active wallet from data.aw', () => {
    expect(parseWalletOwner({
      code: 0,
      data: {
        aw: {
          id: 'wallet-1',
          ep: { id: 'ep-1', name: '长春理工大学', setting: { olcharge: 1, olrefund: 0 } },
          owner: { id: 'owner-1' },
          olCash: '1.25', olGift: 0.5, ofCash: 0, ofGift: 0, total: '1.75', auth: 1
        }
      }
    })).toEqual({
      id: 'wallet-1', eid: 'ep-1', ownerId: 'owner-1', name: '长春理工大学',
      olCash: 1.25, olGift: 0.5, ofCash: 0, ofGift: 0, total: 1.75,
      auth: true, chargeEnabled: true, refundEnabled: false
    })
    expect(parseWalletOwner({ code: 0, data: {} })).toBeNull()
  })

  it('reads the top-level bill data array and size', () => {
    expect(parseBillList({
      code: 0,
      size: '21',
      data: [{ id: 'bill-1', cata: 6, type: 91, msg: '取水', status: 3, payment: '0.12', utime: 1_700_000_000 }]
    })).toEqual({
      total: 21,
      records: [{
        id: 'bill-1', cata: 6, type: 91, msg: '取水', status: 3, dir: 1,
        payment: 0.12, time: 1_700_000_000_000
      }]
    })
  })

  it('parses data.bill and computes payment plus points discount', () => {
    expect(parseBillDetail({
      code: 0,
      data: {
        cnt: '2',
        bill: {
          id: 'bill-2', cata: 6, type: 91, msg: '取水消费', status: 3, dir: 1,
          payment: 0.12, discount: '0.04', ctime: 1_700_000_000, utime: 1_700_000_100_000,
          ep: { name: '长春理工大学' }, promo: { type: 4, name: '积分抵扣' },
          dev: { id: '460088696945', name: '热水', bm: { dtype: 2 } }
        }
      }
    })).toEqual({
      id: 'bill-2', cata: 6, type: 91, msg: '取水消费', status: 3, dir: 1,
      payment: 0.12, discount: 0.04, scoreDiscount: 0.04, totalConsumption: 0.16,
      ctime: 1_700_000_000_000, utime: 1_700_000_100_000,
      enterpriseName: '长春理工大学',
      promo: { type: 4, name: '积分抵扣' },
      dev: { id: '460088696945', name: '热水', dtype: 2 },
      couponCount: 2
    })
    expect(parseBillDetail({ code: 0, data: {} })).toBeNull()
  })

  it('keeps non-points discounts in consumption but not in spent score', () => {
    expect(parseBillDetail({
      code: 0,
      data: { bill: { id: 'coupon', cata: 6, status: 3, payment: 0.1, discount: 0.06, promo: { type: 2 } } }
    })).toMatchObject({ payment: 0.1, discount: 0.06, scoreDiscount: 0, totalConsumption: 0.16, dir: 1 })
  })
})

describe('score record and water estimate parsing', () => {
  it('keeps earned score positive and makes type 107/spend consumption negative', () => {
    const parsed = parseScoreRecords({
      code: 0,
      size: 4,
      data: [
        { type: 101, score: 20, ctime: 1_700_000_000, data: { adId: 'task-a', adName: '每日任务' } },
        { type: 107, score: 16, ctime: 1_700_000_100, msg: '积分抵扣' },
        { type: 101, ctime: 1_700_000_200, data: { spend: '5', adName: '消费积分' } },
        { score: 0, ctime: 1_700_000_300, data: { type: 107, spend: 7, adName: '嵌套消费积分' } }
      ]
    })
    expect(parsed.total).toBe(4)
    expect(parsed.records.map(record => record.score)).toEqual([20, -16, -5, -7])
    expect(parsed.records.map(record => record.isExpense)).toEqual([false, true, true, true])
    expect(parsed.records[0]).toMatchObject({ adId: 'task-a', name: '每日任务', time: 1_700_000_000_000 })
  })

  it('estimates 500 ml for the default ¥0.16 reference and accepts overrides', () => {
    expect(estimateWaterMl(0.16)).toBe(500)
    expect(estimateWaterMl(0.32)).toBe(1000)
    expect(estimateWaterMl(0.5, { priceYuan: 0.25, volumeMl: 1000 })).toBe(2000)
    expect(estimateWaterMl(0)).toBe(0)
    expect(() => estimateWaterMl(0.16, { priceYuan: 0 })).toThrow(RangeError)
  })
})
