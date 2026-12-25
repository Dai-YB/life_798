import type { AccountRow, AccountSecret } from './db.js'

// A 3.1.11 App login can access two services. A legacy points-only login
// must never be used for devices, wallet or payment operations.
export type LoginChannel = 'app' | 'appScore' | 'user'
export const scoreChannel = (useApp: boolean) => useApp ? 'appScore' : 'user'

export function scoreLoginState(row: AccountRow) {
  const states = [
    ...(row.app_token ? [row.app_score_valid] : []),
    ...(row.user_token ? [row.user_login_valid] : [])
  ]
  if (!states.length) return 'missing'
  if (states.includes(1)) return 'valid'
  return states.every(state => state === 0) ? 'expired' : 'unknown'
}

export function hasScoreAccess(row: AccountRow) {
  const state = scoreLoginState(row)
  return state === 'valid' || state === 'unknown'
}

// One request per distinct credential. Only an explicit read-only check
// should probe a source that has already returned an expiry.
export function scoreSources(account: AccountSecret, recheck = false) {
  const sources: boolean[] = []
  if (account.appToken && (recheck || account.app_score_valid !== 0)) sources.push(true)
  if (account.userToken && account.userToken !== account.appToken && (recheck || account.user_login_valid !== 0)) sources.push(false)
  return sources
}
