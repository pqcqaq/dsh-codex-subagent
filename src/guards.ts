// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).

/** Rate-limiter bookkeeping stored on the bridge state. */
export interface DispatchRateLimitState {
  /** Epoch milliseconds of dispatch attempts inside the rolling window. */
  recent?: number[]
}

/** Resolved limits that govern dispatch admission. */
export interface DispatchLimitSettings {
  maxHops: number
  dispatchPerMinute: number
  dispatchWindowMs: number
}

/** Charge one dispatch against the rolling rate limit. */
export function takeDispatchSlot(state: DispatchRateLimitState, settings: DispatchLimitSettings): void {
  // Prior versions allowed owners to disable all delegation with maxHops: 0.
  if (settings.maxHops === 0) throw new Error('Dispatch disabled by maxHops: 0')
  const now = Date.now()
  const windowMs = settings.dispatchWindowMs
  const recent = (state.recent ?? []).filter((time) => now - time < windowMs)
  state.recent = recent
  if (recent.length >= settings.dispatchPerMinute) {
    const oldest = recent[0] ?? now
    const retrySeconds = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000))
    throw new Error(
      `rate limit: ${String(settings.dispatchPerMinute)} dispatches per ${String(Math.round(windowMs / 1000))}s reached; retry in ${String(retrySeconds)}s`,
    )
  }
  recent.push(now)
}
