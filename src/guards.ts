// @ts-nocheck
// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
/**
 * Charge one dispatch against the rolling rate limit.
 * @param state - bridge bookkeeping.
 * @param settings - resolved settings.
 */

export function takeDispatchSlot(state, settings) {
  // Prior versions allowed owners to disable all delegation with maxHops: 0.
  if (settings.maxHops === 0) throw new Error('Dispatch disabled by maxHops: 0')
  const now = Date.now()
  const windowMs = settings.dispatchWindowMs
  state.recent = state.recent.filter((time) => now - time < windowMs)
  if (state.recent.length >= settings.dispatchPerMinute) {
    const retrySeconds = Math.max(1, Math.ceil((windowMs - (now - state.recent[0])) / 1000))
    throw new Error(
      `rate limit: ${String(settings.dispatchPerMinute)} dispatches per ${String(Math.round(windowMs / 1000))}s reached; retry in ${String(retrySeconds)}s`,
    )
  }
  state.recent.push(now)
}
