import { describe, expect, it } from 'vitest'
import { nextScoreReminderState } from '../server/score-reminder.js'

describe('积分兑换资格提醒', () => {
  it('首次达到最低兑换积分时生成一次提醒', () => {
    expect(nextScoreReminderState(undefined, 100)).toEqual({
      eligible: 1,
      pending: 1,
      cycle: 1,
      score: 100,
      minimumScore: 100
    })
  })

  it('资格未失效时不会因为积分继续增加而重复提醒', () => {
    const next = nextScoreReminderState({ eligible: 1, pending: 0, cycle: 2 }, 1000)
    expect(next.pending).toBe(0)
    expect(next.cycle).toBe(2)
  })

  it('积分降到门槛以下后会重新布防，下一次达标只提醒一次', () => {
    const below = nextScoreReminderState({ eligible: 1, pending: 0, cycle: 2 }, 90)
    const reachedAgain = nextScoreReminderState(below, 300)
    expect(below).toMatchObject({ eligible: 0, pending: 0, cycle: 2 })
    expect(reachedAgain).toMatchObject({ eligible: 1, pending: 1, cycle: 3 })
  })
})
