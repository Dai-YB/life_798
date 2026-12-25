import { describe, expect, it } from 'vitest'
import { ScoreGatePauseError, ScoreSubmissionGate, type ScoreRateEvent } from '../server/score-rate-gate.js'

describe('积分写请求全局排队', () => {
  it('把并发账号的提交串行化并保持最小间隔', async () => {
    let now = 0
    const waits: number[] = []
    const sends: number[] = []
    const gate = new ScoreSubmissionGate({
      minIntervalMs: 90_000,
      rateLimitBackoffMs: [600_000, 1_800_000],
      now: () => now,
      sleep: async ms => { waits.push(ms); now += ms }
    })

    const first = gate.run(async () => { sends.push(now); return { code: 0 } }, () => {}, 90_000)
    const second = gate.run(async () => { sends.push(now); return { code: 0 } }, () => {}, 90_000)
    await Promise.all([first, second])

    expect(sends).toEqual([90_000, 180_000])
    expect(waits).toEqual([90_000, 90_000])
  })

  it('管理员调整间隔后，后续全局提交按新间隔排队', async () => {
    let now = 0
    const waits: number[] = []
    const sends: number[] = []
    const gate = new ScoreSubmissionGate({
      minIntervalMs: 60_000,
      rateLimitBackoffMs: [],
      now: () => now,
      sleep: async ms => { waits.push(ms); now += ms }
    })

    await gate.run(async () => { sends.push(now); return { code: 0 } }, () => {})
    gate.setMinIntervalMs(150_000)
    await gate.run(async () => { sends.push(now); return { code: 0 } }, () => {})

    expect(sends).toEqual([0, 150_000])
    expect(waits).toEqual([150_000])
  })

  it('命中频控后依次执行两轮长退避', async () => {
    let now = 0
    let attempts = 0
    const events: ScoreRateEvent[] = []
    const gate = new ScoreSubmissionGate({
      minIntervalMs: 90_000,
      rateLimitBackoffMs: [600_000, 1_800_000],
      now: () => now,
      sleep: async ms => { now += ms }
    })

    const response = await gate.run(async () => ({ code: ++attempts < 3 ? -98 : 0 }), event => events.push(event))

    expect(response.code).toBe(0)
    expect(attempts).toBe(3)
    expect(now).toBe(2_400_000)
    expect(events).toEqual([
      { type: 'rate-limit', waitMs: 600_000, retry: 1, maxRetries: 2 },
      { type: 'rate-limit', waitMs: 1_800_000, retry: 2, maxRetries: 2 }
    ])
  })

  it('两轮长退避后仍受限时停止当前提交', async () => {
    let now = 0
    let attempts = 0
    const gate = new ScoreSubmissionGate({
      minIntervalMs: 90_000,
      rateLimitBackoffMs: [600_000, 1_800_000],
      now: () => now,
      sleep: async ms => { now += ms }
    })

    const response = await gate.run(async () => { attempts++; return { code: -98 } }, () => {})

    expect(response.code).toBe(-98)
    expect(attempts).toBe(3)
    expect(now).toBe(2_400_000)
  })

  it('单次发送异常不会阻塞队列中的后续账号', async () => {
    let now = 0
    const gate = new ScoreSubmissionGate({
      minIntervalMs: 90_000,
      rateLimitBackoffMs: [600_000, 1_800_000],
      now: () => now,
      sleep: async ms => { now += ms }
    })

    await expect(gate.run(async () => { throw new Error('network') }, () => {})).rejects.toThrow('network')
    await expect(gate.run(async () => ({ code: 0 }), () => {})).resolves.toEqual({ code: 0 })
    expect(now).toBe(90_000)
    gate.deferFor(600_000)
    gate.setMinIntervalMs(5_000)
    await gate.run(async () => ({ code: 0 }), () => {})
    expect(now).toBe(690_000)
  })

  it('安全暂停会中断发送前等待且不会提交请求', async () => {
    let attempts = 0
    const controller = new AbortController()
    const gate = new ScoreSubmissionGate({
      minIntervalMs: 90_000,
      rateLimitBackoffMs: [600_000, 1_800_000],
      sleep: async () => { controller.abort() }
    })

    await expect(gate.run(async () => { attempts++; return { code: 0 } }, () => {}, 90_000, controller.signal))
      .rejects.toBeInstanceOf(ScoreGatePauseError)
    expect(attempts).toBe(0)
  })

  it('频控退避中暂停会返回已收到的结果且不再重试', async () => {
    let now = 0
    let attempts = 0
    const waits: number[] = []
    const controller = new AbortController()
    const gate = new ScoreSubmissionGate({
      minIntervalMs: 90_000,
      rateLimitBackoffMs: [600_000, 1_800_000],
      now: () => now,
      sleep: async ms => {
        waits.push(ms)
        if (waits.length === 1) controller.abort()
        else now += ms
      }
    })

    const response = await gate.run(async () => { attempts++; return { code: -98 } }, () => {}, 0, controller.signal)
    gate.setMinIntervalMs(1_000)
    const next = await gate.run(async () => { attempts++; return { code: 0 } }, () => {})

    expect(response.code).toBe(-98)
    expect(next.code).toBe(0)
    expect(attempts).toBe(2)
    expect(waits).toEqual([600_000, 600_000])
  })
})
