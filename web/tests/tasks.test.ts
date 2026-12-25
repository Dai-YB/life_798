import { describe, expect, it } from 'vitest'
import { mergedMissionList, planMissions } from '../server/task-plan.js'

describe('积分任务合并与剩余轮次', () => {
  it('按 refId 合并双端定义，但保留完整剩余次数', () => {
    const work = mergedMissionList([
      {
        useApp: true,
        label: 'App 积分',
        data: {
          missions: [{ refId: 'browse', name: '浏览任务', score: 3, limit: 5 }],
          accScoreRsp: { limits: [{ refId: 'browse', limit: 2 }] },
          __todayDone: { browse: 1 }
        }
      },
      {
        useApp: false,
        label: '旧积分',
        data: {
          missions: [{ refId: 'browse', name: '重复定义', score: 3, limit: 5 }],
          accScoreRsp: { limits: [{ refId: 'browse', limit: 1 }] }
        }
      }
    ])

    expect(work).toHaveLength(1)
    expect(work[0]).toMatchObject({ refId: 'browse', useApp: true, completed: 2, total: 5 })
    expect(work[0].total - work[0].completed).toBe(3)
  })

  it('把服务端负数完成标记视为已完成，并跳过高风险任务', () => {
    const work = mergedMissionList([{
      useApp: false,
      label: '旧积分',
      data: {
        missions: [
          { refId: 'done', name: '完成任务', score: 5, limit: 2 },
          { refId: 'loan', name: '贷款任务', score: 100, limit: 1 }
        ],
        accScoreRsp: { limits: [{ refId: 'done', limit: -1 }] }
      }
    }])
    expect(work).toEqual([])
  })

  it('跳过缺失次数的未知任务，并限制异常任务与总轮次', () => {
    const missions = Array.from({ length: 20 }, (_, index) => ({ refId: `task-${index}`, name: `任务${index}`, score: 5, limit: 99 }))
    missions.push({ refId: 'benefit', name: '第三方权益', score: 5, limit: 1 })
    missions.push({ refId: 'huge', name: '异常高分', score: 101, limit: 1 })
    missions.push({ refId: 'url', name: '外链任务', score: 5, limit: 1, url: 'https://example.test' } as any)
    const work = mergedMissionList([{ useApp: true, label: 'App 积分', data: { __historyComplete: true, missions: [{ refId: 'fallback', name: '默认次数', score: 5 }, ...missions] } }])
    expect(work.some(item => item.refId === 'fallback')).toBe(false)
    expect(work[0]).toMatchObject({ refId: 'task-0', total: 10 })
    expect(work.some(item => ['benefit', 'huge', 'url'].includes(item.refId))).toBe(false)
    expect(work.reduce((sum, item) => sum + item.total - item.completed, 0)).toBeLessThanOrEqual(50)
  })

  it('跳过需要广告平台服务端回调的观看视频任务', () => {
    const work = mergedMissionList([{ useApp: true, label: 'App 积分', data: { __historyComplete: true, missions: [
      { refId: ' 1705776998 ', name: '观看视频，领取积分', score: 5, limit: 5 },
      { refId: 'normal-ad', name: '观看广告，获取积分', score: 10, limit: 1 }
    ] } }])
    expect(work.map(item => item.refId)).toEqual(['normal-ad'])
  })

  it('任务次数未知不能当作零，双端冲突不能借用更高分值', () => {
    const plan = planMissions([
      { useApp: true, label: 'App 积分', data: { missions: [{ refId: 'a', score: 10, limit: 1 }, { refId: 'b', score: 3, limit: 2 }] } },
      { useApp: false, label: '旧积分', data: { __historyComplete: true, missions: [{ refId: 'a', score: 20, limit: 1 }] } }
    ])
    expect(plan.work).toEqual([])
    expect(plan.deferred.get('a')).toContain('不一致')
    expect(plan.deferred.get('b')).toContain('未知')
  })
})
