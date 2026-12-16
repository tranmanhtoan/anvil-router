// Failure classification ported from Anvil (crates/core-adapters/src/classify.rs).
// Pure: no clock, no I/O. First match wins.

export const FailureClass = Object.freeze({
  UserError: 'user_error',
  Quota: 'quota',
  RateLimited: 'rate_limited',
  AuthRequired: 'auth_required',
  Transient: 'transient',
})

const USER_ERROR =
  /\b(unsafe path|budget (exceeded|exhausted|limit)|sandbox (denied|violation)|invalid[_ -]request|invalid[_ -]argument|unknown engine)\b/i

const DISK_QUOTA = /\bdisk quota\b|\bEDQUOT\b/i

const QUOTA = [
  /\b(insufficient_quota|usage limit|credit balance)\b/i,
  /\b(quota|plan limit) (exceeded|exhausted|reached)\b/i,
  /\b(plan|monthly|weekly|daily|usage|api) quota\b/i,
  /\b(?:hit|reached) your (?:\w+ )*limit\b/i,
]

const RATE_LIMITED = [
  /\brate[ _-]?limit(ed|s)?\b/i,
  /\btoo many requests\b/i,
  /\boverloaded(_error)?\b/i,
  /\b(http|status|status code|error|code)[ :=]+429\b/i,
]

const AUTH = [
  /\b(not logged in|unauthenticated|login required|authentication required|please (log|sign) ?in|invalid[ _-]api[ _-]key|token expired)\b/i,
  /\b(http|status|status code|error|code)[ :=]+401\b/i,
]

export function classifyFailure(message, code = null, signal = null) {
  const msg = String(message || '')
  if (code === 124 || /\btimed out\b/i.test(msg)) {
    return FailureClass.Transient
  }
  if (signal || [2, 130, 143].includes(code)) {
    return FailureClass.UserError
  }
  if (!msg) return FailureClass.Transient

  if (USER_ERROR.test(msg)) return FailureClass.UserError
  if (DISK_QUOTA.test(msg)) return FailureClass.Transient
  if (QUOTA.some((r) => r.test(msg))) return FailureClass.Quota
  if (RATE_LIMITED.some((r) => r.test(msg))) return FailureClass.RateLimited
  if (AUTH.some((r) => r.test(msg))) return FailureClass.AuthRequired
  return FailureClass.Transient
}
