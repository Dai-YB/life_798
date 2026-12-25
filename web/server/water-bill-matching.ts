export type WaterBillSession = { id: number; device_id: string; status: string; started_at: number; result: string }

export function waterBillOwner(sessions: WaterBillSession[], bill: { id: string; deviceId: string; paymentType?: number; createdAt: number | null; completedAt: number }) {
  const candidates = sessions.filter(session => {
    if (bill.deviceId && session.device_id !== bill.deviceId) return false
    let result: Record<string, unknown>
    try { result = JSON.parse(session.result || '{}') } catch { return false }
    if (result.billId === bill.id) return true
    if (result.billId || session.status === 'failed') return false
    // Only disambiguate when both channels are known. Legacy sessions with
    // no recorded channel still participate in the conservative time check.
    const channel = Number(result.paymentType)
    if ((bill.paymentType === 91 || bill.paymentType === 21) && (channel === 91 || channel === 21) && channel !== bill.paymentType) return false
    const start = Number(result.startAttemptedAt || session.started_at)
    const stop = Math.max(...[result.stopRequestedAt, result.stopAcceptedAt, result.stoppedDetectedAt, result.deviceReleasedAt].map(value => Number(value) || 0))
    const time = bill.createdAt ?? bill.completedAt
    if (time < start - 5000) return false
    // Creation timestamps can identify a rapid repeat. Without one, delayed
    // completion overlaps are ambiguous and stay in the account ledger only.
    const latest = stop ? stop + (bill.createdAt === null ? 10 * 60_000 : 5000) : Number.POSITIVE_INFINITY
    if (time > latest) return false
    // A bill already listed before this start belongs to an earlier round,
    // even if the outlet, payment channel and timestamp all overlap.
    const baseline = result.baselineBillIds
    return !Array.isArray(baseline) || !baseline.some(id => String(id).trim() === bill.id)
  })
  return candidates.length === 1 ? candidates[0].id : null
}
