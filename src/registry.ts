// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { MAX_PERSISTED_WORKERS } from './constants.js'
import { MAX_OPERATIONS } from './operations.js'
import type {
  ApprovalAuditEntry,
  ApprovalListener,
  ApprovalWaiter,
  BridgeSettings,
  BridgeState,
  DispatchState,
  OperationRecord,
  PreferencesInput,
  WorkerOutcome,
  WorkerRecord,
  Workflow,
} from './types.js'

/** One worker entry as persisted in the registry file. */
interface PersistedWorker {
  taskName?: string
  sessionId?: string
  createdByBridge?: boolean
  handedOff?: boolean
  workflowId?: string
  permission?: string
  operationId?: string
  worktree?: WorkerRecord['worktree']
  status?: string
  countsTowardLimit?: boolean
  root?: string
  createdAt?: number
  updatedAt?: number
  outcome?: WorkerOutcome
  dispatchState?: string
  requestId?: string
  dispatchError?: string
}

/** On-disk layout of `settings.workersFile` (version 1). */
interface PersistedRegistry {
  version?: number
  workers?: PersistedWorker[]
  operations?: OperationRecord[]
  daily?: Record<string, number>
  dailyUnpriced?: Record<string, number>
  workflows?: Workflow[]
  preferences?: Record<string, PreferencesInput>
  cursors?: Record<string, number>
  approvals?: ApprovalAuditEntry[]
  baselines?: Record<string, number>
  readFloors?: Record<string, number>
}

/** Create the complete mutable bridge state with empty required collections. */
export function createBridgeState(initial: Partial<BridgeState> = {}): BridgeState {
  return {
    dispatched: new Set<string>(),
    owned: new Set<string>(),
    baseline: new Map<string, number>(),
    readFloor: new Map<string, number>(),
    operations: new Map<string, OperationRecord>(),
    workflows: new Map<string, Workflow>(),
    workers: new Map<string, WorkerRecord>(),
    pendingDispatch: new Set<string>(),
    reserved: new Map<string, string>(),
    pendingApprovals: new Map<string, ApprovalWaiter>(),
    approvalAudit: [],
    approvalWaiters: new Set<ApprovalListener>(),
    recent: [],
    ...initial,
  }
}

/** Translate a persisted dispatch state, treating a mid-flight value as uncertain. */
function persistedDispatchState(value: string | undefined): DispatchState | undefined {
  if (value === 'dispatching') return 'unknown'
  if (value === 'accepted' || value === 'unknown') return value
  return undefined
}

/** Accept only a well-formed terminal outcome from the registry file. */
function persistedOutcome(value: WorkerOutcome | undefined): WorkerOutcome | undefined {
  if (value === undefined || value === null || typeof value !== 'object') return undefined
  if ('completed' in value && typeof value.completed === 'string') return value
  if ('errored' in value && typeof value.errored === 'string') return value
  return undefined
}

/**
 * Runtime view used for persistence. Callers (including older tests) may pass
 * a minimal plain state object whose optional collections are absent, so the
 * persistence helpers read every collection through a fallback here.
 */
type PersistenceState = Partial<BridgeState> & Pick<BridgeState, 'workers'>

function prune(state: PersistenceState, settings: BridgeSettings): void {
  const workflows = state.workflows ?? new Map<string, Workflow>()
  const operations = state.operations ?? new Map<string, OperationRecord>()
  for (const [key, item] of workflows) {
    if (workflows.size <= 100) break
    if (['completed', 'failed', 'cancelled'].includes(item.status)) workflows.delete(key)
  }
  const activeSessions = new Set<string>()
  for (const op of operations.values()) if (!op.endedAt) activeSessions.add(op.sessionId)
  const pinnedOps = new Set<string>()
  for (const flow of workflows.values()) {
    if (['completed', 'failed', 'cancelled'].includes(flow.status)) continue
    for (const job of [...flow.tasks, flow.control]) if (job?.operationId) pinnedOps.add(job.operationId)
  }
  const candidates = [...state.workers.values()]
    .filter(
      (w) =>
        !activeSessions.has(w.sessionId) &&
        !(w.operationId !== undefined && pinnedOps.has(w.operationId)) &&
        (!w.worktree || w.worktree.removed) &&
        !state.pendingDispatch?.has(w.sessionId) &&
        w.dispatchState !== 'dispatching' &&
        (w.status === 'closed' ||
          (w.outcome !== undefined && (w.countsTowardLimit === false || Date.now() - w.updatedAt > settings.workerTtlMs))),
    )
    .sort((a, b) => Number(a.status !== 'closed') - Number(b.status !== 'closed') || a.updatedAt - b.updatedAt)
  for (const w of candidates) {
    if (state.workers.size <= MAX_PERSISTED_WORKERS) break
    state.workers.delete(w.taskName)
    for (const map of [state.baseline, state.readFloor, state.dispatched, state.owned]) map?.delete(w.sessionId)
    state.questionAnswerers?.get(w.sessionId)?.()
    state.questionAnswerers?.delete(w.sessionId)
    for (const waiter of [...(state.pendingApprovals?.values() ?? [])]) {
      if (waiter.sessionId === w.sessionId) waiter.settle?.('cancelled', 'worker was pruned from the registry')
    }
  }
  if (operations.size > MAX_OPERATIONS) {
    const pinned = new Set([...state.workers.values()].map((w) => w.operationId))
    for (const [id, op] of operations) {
      if (operations.size <= MAX_OPERATIONS) break
      if (!op.endedAt || pinned.has(id) || pinnedOps.has(id)) continue
      operations.delete(id)
      state.heads?.delete(id)
    }
  }
}

/** Whether a worker record still occupies a capacity slot. */
export function needsSlot(record: WorkerRecord, settings: BridgeSettings): boolean {
  return (
    record.countsTowardLimit !== false &&
    (record.status === 'closed' || Date.now() - (record.updatedAt ?? record.createdAt) > settings.workerTtlMs)
  )
}

/** Persist the registry atomically; best effort, reporting write failures through `state`. */
export function saveWorkers(settings: BridgeSettings, state: BridgeState): Promise<void> {
  if (state.disposed || state.registryError) return Promise.resolve()
  prune(state, settings)
  const file = settings.workersFile
  if (file === undefined || file === '') return Promise.resolve()
  const operations = state.operations ?? new Map<string, OperationRecord>()
  const workflows = state.workflows ?? new Map<string, Workflow>()
  const payload = JSON.stringify(
    {
      operations: [...operations.values()],
      daily: state.daily,
      dailyUnpriced: state.dailyUnpriced,
      workflows: [...workflows.values()],
      preferences: state.preferences,
      cursors: state.cursors,
      version: 1,
      workers: [...state.workers.values()],
      approvals: state.approvalAudit ?? [],
      baselines: Object.fromEntries(state.baseline ?? new Map<string, number>()),
      readFloors: Object.fromEntries(state.readFloor ?? new Map<string, number>()),
    },
    null,
    2,
  ) + '\n'
  const write = async (): Promise<void> => {
    /* Write beside the target and rename: a crash mid-write must not leave a truncated
     * registry that the next boot would read as "no workers". */
    const temporary = `${file}.tmp-${String(process.pid)}-${String((state.saves = (state.saves ?? 0) + 1))}`
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(temporary, payload, { mode: 0o600 })
      await rename(temporary, file)
      state.persistenceError = undefined
    } catch (caught) {
      /* Persistence is best effort: a failed write must not break a dispatch, but a silent
       * one loses the registry on the next boot, so say it out loud. */
      const message = caught instanceof Error ? caught.message : String(caught)
      state.persistenceError = `worker registry persistence failed: ${message}`
      try {
        if (state.onPersistenceError !== undefined) state.onPersistenceError(state.persistenceError)
        else console.warn(`dsh-codex-subagent: could not save ${file}: ${message}`)
      } catch { /* Logging must not break a dispatch. */ }
      await rm(temporary, { force: true }).catch(() => {})
    }
  }
  state.saving = (state.saving ?? Promise.resolve()).then(write, write)
  return state.saving
}

/** Restore saved operations and pause unfinished workflows for inspection. */
export async function loadWorkers(settings: BridgeSettings, state: BridgeState): Promise<void> {
  let parsed: PersistedRegistry
  try {
    const raw: PersistedRegistry = JSON.parse(await readFile(settings.workersFile, 'utf8'))
    if (raw?.version !== 1 || !Array.isArray(raw.workers)) throw new Error('Unsupported worker registry format')
    parsed = raw
  } catch (caught) {
    const code = typeof caught === 'object' && caught !== null && 'code' in caught ? caught.code : undefined
    if (code !== 'ENOENT') {
      state.registryError = 'Cannot restore worker registry: ' + (caught instanceof Error ? caught.message : String(caught))
    }
    return
  }
  state.owned ??= new Set()
  state.daily = parsed.daily ?? {}
  state.dailyUnpriced = parsed.dailyUnpriced ?? {}
  state.preferences = parsed.preferences ?? {}
  state.cursors = parsed.cursors ?? {}
  /* Pending requests cannot survive a process restart: their waiting tool call
   * is gone. Reconcile them as cancelled and keep the audit trail readable. */
  state.approvalAudit = []
  state.pendingApprovals ??= new Map()
  const restoredAt = Date.now()
  for (const entry of Array.isArray(parsed.approvals) ? parsed.approvals : []) {
    if (typeof entry?.id !== 'string' || typeof entry?.sessionId !== 'string') continue
    if (entry.resolvedAt === undefined || entry.outcome === undefined) {
      state.approvalAudit.push({
        ...entry,
        outcome: 'cancelled',
        decision: 'cancelled',
        resolution: 'bridge restarted before a decision',
        resolvedAt: restoredAt,
      })
    } else state.approvalAudit.push(entry)
  }
  if (state.approvalAudit.length > 200) state.approvalAudit.splice(0, state.approvalAudit.length - 200)
  state.workflows ??= new Map()
  for (const flow of Array.isArray(parsed.workflows) ? parsed.workflows : []) {
    if (typeof flow?.id !== 'string' || !Array.isArray(flow.tasks)) continue
    if (flow.status === 'running') flow.status = 'paused'
    state.workflows.set(flow.id, flow)
  }
  state.operations ??= new Map()
  for (const op of Array.isArray(parsed.operations) ? parsed.operations : []) {
    if (typeof op?.operationId !== 'string' || typeof op.sessionId !== 'string' || !Number.isFinite(op.seqStart)) continue
    if (op.status === 'dispatching') op.status = 'unknown'
    if (op.status === 'unknown') op.wasUncertain = true
    state.operations.set(op.operationId, op)
    if (
      !parsed.dailyUnpriced &&
      Number.isFinite(op.endedAt) &&
      op.estimatedCost == null &&
      !op.retryable &&
      !['aborted', 'cancelled', 'rejected'].includes(op.status ?? '')
    ) {
      const date = new Date(op.endedAt ?? 0).toISOString().slice(0, 10)
      state.dailyUnpriced[date] = (state.dailyUnpriced[date] ?? 0) + 1
    }
  }
  // A pre-RC6 receipt proves creation only for a fresh task or spawn.
  const created = new Set(
    [...state.operations.values()]
      .filter((op) => ['spawn', 'task'].includes(op.kind) && !['cancelled', 'rejected'].includes(op.status ?? ''))
      .map((op) => op.sessionId),
  )
  for (const entry of Array.isArray(parsed.workers) ? parsed.workers : []) {
    if (typeof entry?.taskName !== 'string' || typeof entry?.sessionId !== 'string') continue
    const owned = entry.createdByBridge === true || created.has(entry.sessionId)
    if (owned) state.owned.add(entry.sessionId)
    const outcome = persistedOutcome(entry.outcome)
    const dispatchState = persistedDispatchState(entry.dispatchState)
    state.workers.set(entry.taskName, {
      createdByBridge: owned,
      ...(entry.handedOff === true ? { handedOff: true } : {}),
      taskName: entry.taskName,
      sessionId: entry.sessionId,
      ...(typeof entry.workflowId === 'string' ? { workflowId: entry.workflowId } : {}),
      ...(typeof entry.permission === 'string' ? { permission: entry.permission } : {}),
      ...(typeof entry.operationId === 'string' ? { operationId: entry.operationId } : {}),
      ...(entry.worktree ? { worktree: entry.worktree } : {}),
      status: entry.status === 'closed' ? 'closed' : 'open',
      /* Blocking tasks resume as non-counting records, exactly as they were written. */
      countsTowardLimit: entry.countsTowardLimit !== false,
      ...(typeof entry.root === 'string' ? { root: entry.root } : {}),
      createdAt: Number(entry.createdAt ?? Date.now()),
      updatedAt: Number(entry.updatedAt ?? Date.now()),
      ...(outcome === undefined ? {} : { outcome }),
      ...(dispatchState === undefined ? {} : { dispatchState }),
      ...(typeof entry.requestId === 'string' ? { requestId: entry.requestId } : {}),
      ...(typeof entry.dispatchError === 'string' ? { dispatchError: entry.dispatchError } : {}),
    })
    const op = entry.operationId === undefined ? undefined : state.operations.get(entry.operationId)
    if (op && entry.workflowId) op.workflowId ??= entry.workflowId
    if (owned) state.dispatched.add(entry.sessionId)
  }
  for (const op of state.operations.values()) {
    if (!op.endedAt && !state.owned.has(op.sessionId)) {
      op.status = 'unverified'
      op.endedAt = Date.now()
    }
  }
  for (const [sessionId, seq] of Object.entries(parsed.baselines ?? {})) {
    const value = Number(seq)
    if (typeof sessionId === 'string' && Number.isFinite(value)) state.baseline.set(sessionId, value)
  }
  state.readFloor ??= new Map()
  for (const [sessionId, seq] of state.baseline) {
    if (Number.isFinite(seq) && seq >= 0) state.readFloor.set(sessionId, seq)
  }
  for (const [sessionId, seq] of Object.entries(parsed.readFloors ?? {})) {
    const value = Number(seq)
    if (Number.isFinite(value) && value >= 0) state.readFloor.set(sessionId, value)
  }
  // Upgrade retained rc.2 receipts before admitting more budgeted work.
  for (const flow of state.workflows.values()) {
    for (const job of [...flow.tasks, flow.control]) {
      if (
        job?.status === 'blocked' &&
        job.operationId &&
        /^(unknown|offline|dispatch outcome is unknown)/.test(job.error ?? '')
      ) {
        job.status = 'uncertain'
        flow.waitingReceipt = true
      }
    }
    if (flow.spent != null) continue
    flow.spent = 0
    flow.currency = settings.currency ?? 'USD'
    for (const op of state.operations.values()) {
      if (op.workflowId !== flow.id || !op.endedAt || ['cancelled', 'rejected'].includes(op.status ?? '')) continue
      if (op.estimatedCost == null) flow.unpriced = (flow.unpriced ?? 0) + 1
      else flow.spent += op.estimatedCost
    }
    if (flow.budget != null && (flow.unpriced || flow.spent >= flow.budget)) flow.budgetExceeded = true
  }
  await state.reconcile?.()
}

/** Cache a terminal outcome for legacy workers without operation records. */
export async function rememberOutcome(
  settings: BridgeSettings,
  state: BridgeState,
  sessionId: string,
  value: string | WorkerOutcome,
): Promise<void> {
  if (typeof value === 'string') return
  for (const record of state.workers.values()) {
    if (record.sessionId !== sessionId || record.outcome !== undefined) continue
    record.outcome = value
    await saveWorkers(settings, state)
    return
  }
}

/** Resolved worker reference: its session, task name and registry record when present. */
export interface ResolvedWorker {
  sessionId: string
  taskName?: string
  record?: WorkerRecord
}

/**
 * Resolve a worker reference (task name or session id) to its session.
 * @param state - worker bookkeeping.
 * @param reference - task name or session id.
 * @returns `{ sessionId, taskName?, record? }`, or undefined when not found.
 */
export function resolveWorker(state: BridgeState, reference: string): ResolvedWorker | undefined {
  const record = state.workers.get(reference)
  if (record !== undefined) return { sessionId: record.sessionId, taskName: record.taskName, record }
  /* Look the session up in the registry before falling back to "this bridge has dispatched
   * to it": the fallback carries no record, so close and followup would silently skip the
   * bookkeeping every worker call depends on. */
  for (const candidate of state.workers.values()) {
    if (candidate.sessionId === reference) {
      return { sessionId: reference, taskName: candidate.taskName, record: candidate }
    }
  }
  if (state.dispatched.has(reference)) return { sessionId: reference }
  return undefined
}

/**
 * Refuse a new worker when the open ones already fill the limit.
 * @param state - worker bookkeeping.
 * @param settings - resolved settings.
 * @param ignore - reservation name owned by the caller being measured.
 */
export function assertCapacity(state: BridgeState, settings: BridgeSettings, ignore?: string): void {
  const now = Date.now()
  /* In-flight spawns hold a slot before their first await, otherwise two concurrent calls
   * both read the old count and both proceed. The caller's own reservation is excluded: it
   * is the request being measured, not a competitor. Working directories share one budget. */
  let total = 0
  for (const [name] of state.reserved ?? new Map<string, string>()) {
    if (name === ignore) continue
    total += 1
  }
  for (const record of state.workers.values()) {
    if (record.status === 'closed') continue
    if (record.countsTowardLimit === false) continue
    /* A record nobody has touched for a whole TTL stops holding a slot. */
    if (now - Number(record.updatedAt ?? record.createdAt ?? 0) > settings.workerTtlMs) continue
    total += 1
  }
  if (total >= settings.maxWorkers) {
    throw new Error(
      `global worker limit reached (${settings.maxWorkers}); close one with dsh_close before spawning another`,
    )
  }
}

/**
 * Validate a task name the way the tool description promises.
 * @param value - candidate name.
 * @returns the normalized name.
 */
export function requireTaskName(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('task_name must be a non-empty string')
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_')
  if (normalized === '') throw new Error('task_name must contain letters, digits, or underscores')
  return normalized
}
