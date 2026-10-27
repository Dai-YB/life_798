export type ScoreReminderState = { eligible: number; pending: number; cycle: number } | undefined

export function nextScoreReminderState(prior: ScoreReminderState, availableScore: number, minimumScore = 100) {
  const score = Math.max(0, Math.trunc(Number(availableScore) || 0))
  const eligible = score >= minimumScore
  const pending = !eligible ? 0 : !prior || !prior.eligible ? 1 : prior.pending
  const cycle = !prior ? Number(eligible) : !prior.eligible && eligible ? prior.cycle + 1 : prior.cycle
  return { eligible: Number(eligible), pending, cycle, score, minimumScore }
}
