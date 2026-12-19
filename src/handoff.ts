import { resolve } from 'node:path'
import { disposeApprovals } from './approvals.js'
import type { BridgeState, BridgeSettings } from './types.js'

/**
 * A DSH configuration edit hot-reloads this plugin without restarting the
 * Host process. Workers, tool calls and in-memory waiters still belong to the
 * same process, so the replacement instance must take over the live state.
 *
 * The registry deliberately lives on globalThis: HMR replaces the module
 * instance (and therefore every module-local variable) before applying it.
 */
interface RetainedRuntime {
  state: BridgeState
  owner?: symbol
  timer?: ReturnType<typeof setTimeout>
}

type HandoffGlobal = typeof globalThis & {
  __dshCodexSubagentRuntimeHandoffV1?: Map<string, RetainedRuntime>
}

export interface RuntimeLease {
  readonly state: BridgeState
  /** True when this instance adopted state from the previous plugin load. */
  readonly adopted: boolean
  /**
   * Stop this instance's ownership. `retain` parks live state briefly for a
   * hot-reloaded successor; otherwise (or when nothing is live) it is retired.
   */
  release(retain: boolean): void
}

/** How long a parked state waits for its HMR successor before final cleanup. */
export const HANDOFF_GRACE_MS = 4000

function registry(): Map<string, RetainedRuntime> {
  const host = globalThis as HandoffGlobal
  return host.__dshCodexSubagentRuntimeHandoffV1 ??= new Map<string, RetainedRuntime>()
}

function runtimeKey(settings: BridgeSettings): string {
  return resolve(settings.workersFile)
}

/** Whether this state has work that a disk snapshot alone cannot faithfully resume. */
export function hasLiveRuntime(state: BridgeState): boolean {
  if (state.pendingDispatch?.size || state.openQuestions?.size || state.pendingApprovals?.size) return true
  for (const op of state.operations?.values() ?? []) if (!op.endedAt) return true
  for (const flow of state.workflows?.values() ?? []) if (flow.status === 'running') return true
  for (const worker of state.workers?.values() ?? []) if (worker.status === 'open') return true
  return false
}

function retireState(state: BridgeState): void {
  state.disposed = true
  for (const off of state.scopedTools?.values() ?? []) {
    try { off() } catch { /* scope may already be gone with the Host context */ }
  }
  state.scopedTools?.clear()
  for (const waiter of [...(state.openQuestions?.values() ?? [])]) {
    try { waiter.fail(new Error('Bridge stopped')) } catch { /* already settled */ }
  }
  state.openQuestions?.clear()
  for (const off of state.questionAnswerers?.values() ?? []) {
    try { off() } catch { /* already detached */ }
  }
  state.questionAnswerers?.clear()
  try { disposeApprovals(state, 'bridge stopped') } catch { /* clean up what remains */ }
  try { state.approvalCleanup?.() } catch { /* listener may already be disposed */ }
  state.approvalRouting = 'unavailable'
}

/**
 * Claim the live state for `settings.workersFile`, or create a fresh state.
 * A previous instance that is still disposing keeps its owner token until it
 * calls release(); a second live instance therefore never steals its state.
 */
export function claimRuntime(settings: BridgeSettings, createState: () => BridgeState): RuntimeLease {
  const key = runtimeKey(settings)
  const map = registry()
  const existing = map.get(key)
  let entry: RetainedRuntime | undefined
  let adopted = false
  if (existing !== undefined && existing.owner === undefined && !existing.state.disposed) {
    entry = existing
    adopted = true
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = undefined
  } else if (existing === undefined || existing.state.disposed) {
    entry = { state: createState() }
    map.set(key, entry)
  }
  const state = entry?.state ?? createState()
  const owner = Symbol(`codex-subagent-runtime-${String(process.pid)}`)
  if (entry !== undefined) entry.owner = owner
  let released = false
  return {
    state,
    adopted,
    release(retain: boolean): void {
      if (released) return
      released = true
      if (entry === undefined || entry.owner !== owner) {
        if (!adopted) retireState(state)
        return
      }
      entry.owner = undefined
      if (!retain || !hasLiveRuntime(state)) {
        if (map.get(key) === entry) map.delete(key)
        retireState(state)
        return
      }
      entry.timer = setTimeout(() => {
        entry!.timer = undefined
        if (entry!.owner !== undefined || map.get(key) !== entry) return
        map.delete(key)
        retireState(state)
      }, HANDOFF_GRACE_MS)
      entry.timer.unref?.()
    },
  }
}
