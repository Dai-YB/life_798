import { describe, expect, it } from 'vitest'
import { waterBillOwner, type WaterBillSession } from '../server/water-bill-matching.js'

const start = 1_800_000_000_000
const session = (id: number, device: string, begin: number, stop: number): WaterBillSession => ({ id, device_id: device, status: 'settlement_pending', started_at: begin, result: JSON.stringify({ startAttemptedAt: begin, stopRequestedAt: stop, deviceReleasedAt: stop }) })

describe('多接水口和连续接水账单归属', () => {
  it('同时运行的不同设备按设备号分别核验', () => {
    const sessions = [session(1, 'hot', start, start + 20000), session(2, 'cold', start, start + 25000)]
    expect(waterBillOwner(sessions, { id: 'bill-1', deviceId: 'hot', createdAt: start + 1000, completedAt: start + 22000 })).toBe(1)
    expect(waterBillOwner(sessions, { id: 'bill-2', deviceId: 'cold', createdAt: start + 1000, completedAt: start + 27000 })).toBe(2)
  })
  it('旧账单晚到账时依据创建时间归属原来的取水', () => {
    const sessions = [session(1, 'hot', start, start + 20000), session(2, 'hot', start + 22000, start + 40000)]
    expect(waterBillOwner(sessions, { id: 'old', deviceId: 'hot', createdAt: start + 1000, completedAt: start + 45000 })).toBe(1)
    expect(waterBillOwner(sessions, { id: 'new', deviceId: 'hot', createdAt: start + 30000, completedAt: start + 47000 })).toBe(2)
  })
  it('缺少设备信息且多个作业重叠时不猜测归属', () => {
    const sessions = [session(1, 'hot', start, start + 20000), session(2, 'cold', start, start + 20000)]
    expect(waterBillOwner(sessions, { id: 'ambiguous', deviceId: '', createdAt: start + 1000, completedAt: start + 21000 })).toBeNull()
  })
  it('只有结算时间且连续使用同一设备时不抢占上一笔账单', () => {
    const sessions = [session(1, 'hot', start, start + 20000), session(2, 'hot', start + 22000, start + 40000)]
    expect(waterBillOwner(sessions, { id: 'late', deviceId: 'hot', createdAt: null, completedAt: start + 50000 })).toBeNull()
  })
  it('同设备连续取水的时间窗口重叠时按已确认的支付通道区分账单', () => {
    const sessions = [session(1, 'hot', start, start + 20000), session(2, 'hot', start + 22000, start + 40000)]
    for (const row of sessions) row.result = JSON.stringify({ ...JSON.parse(row.result), paymentType: row.id === 1 ? 91 : 21 })
    const bill = { id: 'late', deviceId: 'hot', createdAt: null, completedAt: start + 50000 }
    expect(waterBillOwner(sessions, { ...bill, paymentType: 91 })).toBe(1)
    expect(waterBillOwner(sessions, { ...bill, paymentType: 21 })).toBe(2)
    expect(waterBillOwner(sessions, bill)).toBeNull()
  })
  it('单笔旧格式账单仍可正常归属，已匹配账单不被重新分配', () => {
    const first = session(1, 'hot', start, start + 20000)
    expect(waterBillOwner([first], { id: 'legacy', deviceId: '', createdAt: null, completedAt: start + 25000 })).toBe(1)
    first.result = JSON.stringify({ billId: 'legacy' })
    expect(waterBillOwner([first, session(2, 'hot', start + 30000, start + 40000)], { id: 'legacy', deviceId: 'hot', createdAt: start + 1000, completedAt: start + 50000 })).toBe(1)
  })
})
