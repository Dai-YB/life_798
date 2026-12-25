import { SSV_VIDEO_MISSION_ID } from './upstream.js'

export type PlatformData = {
  useApp: boolean
  label: 'App 积分' | '旧积分'
  data: any
}

export type MissionWork = {
  refId: string
  name: string
  score: number
  platform: PlatformData['label']
  useApp: boolean
  completed: number
  total: number
}

type Candidate = MissionWork & { known: boolean }

function missionList(data: any, platform: PlatformData['label'], useApp: boolean): Candidate[] {
  const done = new Map<string, number>()
  const limits = data?.accScoreRsp?.limits
  for (const item of Array.isArray(limits) ? limits : []) {
    const id = String(item?.refId ?? '').trim()
    const count = Number(item?.limit)
    if (id && /^-?\d+$/.test(String(item?.limit)) && Number.isSafeInteger(count)) done.set(id, count)
  }
  return (Array.isArray(data?.missions) ? data.missions : []).flatMap((mission: any) => {
    const refId = String(mission?.refId || '').trim()
    if (!refId || refId === SSV_VIDEO_MISSION_ID) return []
    const name = String(mission.name || mission.title || '积分任务')
    const score = Number(mission.score || 0)
    const rawLimit = Number(mission.limit)
    if (!Number.isSafeInteger(rawLimit) || rawLimit <= 0) return []
    const total = Math.min(10, rawLimit)
    const reported = done.get(refId)
    const completedByLimit = reported === undefined ? 0 : reported < 0 ? total : reported
    const completed = Math.max(0, completedByLimit, Number(data?.__todayDone?.[refId] || 0))
    const hasExternalUrl = /https?:\/\//i.test(String(mission.url || mission.link || mission.jumpUrl || '')) || /https?:\/\//i.test(name)
    if (!Number.isSafeInteger(score) || score <= 0 || score > 100 || hasExternalUrl || /权益|借贷|贷款/.test(name)) return []
    const known = reported !== undefined || data.__historyComplete === true || completed >= total
    return [{ refId, name, score, platform, useApp, completed, total, known }]
  })
}

export function planMissions(platforms: PlatformData[], verifiedRounds = new Map<string, number>(), dailyAdId = '') {
  const merged = new Map<string, Candidate>()
  const deferred = new Map<string, string>()
  for (const platform of platforms) {
    for (const mission of missionList(platform.data, platform.label, platform.useApp)) {
      if (mission.refId === dailyAdId) continue
      mission.completed = Math.max(mission.completed, verifiedRounds.get(mission.refId) ?? 0)
      const existing = merged.get(mission.refId)
      if (!existing) {
        merged.set(mission.refId, mission)
        continue
      }
      if (existing.score !== mission.score || existing.total !== mission.total) {
        deferred.set(mission.refId, '双端分值或次数不一致')
        continue
      }
      // Only reconcile progress for matching definitions; never transplant a different reward.
      merged.set(mission.refId, {
        ...(existing.known ? existing : mission),
        completed: Math.max(existing.completed, mission.completed)
      })
    }
  }
  let remainingBudget = 50
  const work = [...merged.values()].flatMap(({ known, ...item }) => {
    if (deferred.has(item.refId) || item.completed >= item.total) return []
    if (!known) {
      deferred.set(item.refId, '完成次数未知')
      return []
    }
    const remaining = Math.min(item.total - item.completed, remainingBudget)
    if (remaining < item.total - item.completed) deferred.set(item.refId, '达到本轮安全上限')
    if (remaining <= 0) return []
    remainingBudget -= remaining
    return [{ ...item, total: item.completed + remaining }]
  })
  return { work, deferred }
}

export function mergedMissionList(platforms: PlatformData[]) {
  return planMissions(platforms).work
}
