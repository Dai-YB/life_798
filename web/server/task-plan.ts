export type PlatformData = {
  useApp: boolean
  label: '积分端' | '用水端'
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

function missionList(data: any, platform: PlatformData['label'], useApp: boolean): MissionWork[] {
  const done = new Map<string, number>()
  for (const item of data?.accScoreRsp?.limits || []) done.set(String(item.refId), Number(item.limit || 0))
  return (data?.missions || []).flatMap((mission: any) => {
    const refId = String(mission.refId || '')
    const name = String(mission.name || mission.title || '积分任务')
    const score = Number(mission.score || 0)
    const rawLimit = Number(mission.limit)
    if (!Number.isSafeInteger(rawLimit) || rawLimit <= 0) return []
    const total = Math.min(10, rawLimit)
    const reported = done.get(refId)
    const completedByLimit = reported === undefined ? 0 : reported < 0 ? total : reported
    const completed = Math.max(0, completedByLimit, Number(data?.__todayDone?.[refId] || 0))
    const hasExternalUrl = /https?:\/\//i.test(String(mission.url || mission.link || mission.jumpUrl || '')) || /https?:\/\//i.test(name)
    if (!refId || !Number.isFinite(score) || score <= 0 || score > 100 || hasExternalUrl || /权益|借贷|贷款/.test(name)) return []
    return [{ refId, name, score, platform, useApp, completed, total }]
  })
}

export function mergedMissionList(platforms: PlatformData[]) {
  const merged = new Map<string, MissionWork>()
  for (const platform of platforms) {
    for (const mission of missionList(platform.data, platform.label, platform.useApp)) {
      const existing = merged.get(mission.refId)
      if (!existing) {
        merged.set(mission.refId, mission)
        continue
      }
      // platforms 已按用水端、积分端排序。保留第一个可执行来源，只合并更可靠的完成进度。
      merged.set(mission.refId, {
        ...existing,
        name: existing.name || mission.name,
        score: Math.max(existing.score, mission.score),
        completed: Math.max(existing.completed, mission.completed)
      })
    }
  }
  let remainingBudget = 50
  return [...merged.values()].filter(item => item.completed < item.total).flatMap(item => {
    if (remainingBudget <= 0) return []
    const remaining = Math.min(item.total - item.completed, remainingBudget)
    remainingBudget -= remaining
    return [{ ...item, total: item.completed + remaining }]
  })
}
