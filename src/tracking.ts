// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { releaseTools } from './context.js'
import { observeCheck } from './checks.js'
import type { ObservedCheck } from './checks.js'
import { finishOperation, operationReport } from './operations.js'
import { account, dayKey, estimate } from './routing.js'
import { saveWorkers } from './registry.js'
import { pendingQuestion, releaseQuestions } from './questions.js'
import { addApprovalListener, pendingApprovalFor } from './approvals.js'
import { isHostContext, requestIdOf as rpcId } from './sessions.js'
import type { SessionObservation } from './sessions.js'
import type {
  AbortSignalLike,
  BridgeSettings,
  BridgeState,
  HostContext,
  OperationKind,
  OperationLogEntry,
  OperationRecord,
  OperationReport,
  OperationStatus,
  PendingApproval,
  PendingQuestion,
  SelectedModel,
  TrackingEvent,
  TrackingEventData,
  TrackingValue,
  UsageCounters,
  WorkerOutcome,
  WorkerRecord,
} from './types.js'

/** Booking state read and written by tracking. */
export type TrackingState = BridgeState

/** Minimal session surface read by the tracker (live session or a replayed snapshot). */
export interface TrackingSnapshot {
  seq?: number
  snapshotEvents(): readonly TrackingEvent[]
}

/** A turn boundary observed outside the snapshot (or its last event). */
export interface ObservedEnd {
  seq?: number
  data?: TrackingEventData | null
}

/** Session argument delivered with a `session/event` notification. */
export interface SessionEventSource {
  id?: string
}

/** Public description of one operation, including live tracking fields. */
export interface OperationDescription extends OperationReport {
  sessionId: string
  task_name: string | undefined
  type: string | undefined
  kind: OperationKind
  root: string | undefined
  status: OperationStatus | undefined
  startedAt: number
  endedAt: number | undefined
  elapsedMs: number
  lastActivity: string | undefined
  lastActivityAt: number
  step: OperationLogEntry['step']
  pendingQuestion: PendingQuestion | undefined
  pendingApproval?: PendingApproval
  budget: number | undefined
  estimatedCost: number | null | undefined
  currency: string | undefined
}

/** Internal resolved end boundary: always has a numeric sequence. */
interface EndBoundary {
  seq: number
  data?: TrackingEventData | null
}

function isTrackingRecord(value: TrackingValue | null | undefined): value is { [key: string]: TrackingValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function workerFor(state: BridgeState, op: OperationRecord): WorkerRecord | undefined {
  const taskName = op.taskName
  return taskName === undefined ? undefined : state.workers.get(taskName)
}

function activity(event: TrackingEvent): string | undefined {
  switch (event.type) {
    case 'turn/start':
      return 'started'
    case 'step/start':
      return 'step'
    case 'user/message':
      return 'delivered'
    case 'request/context':
      return 'model'
    case 'assistant/message':
      return 'reply'
    case 'turn/end':
      return event.data?.reason?.kind
    case 'tool/call':
      return event.data?.name ?? 'tool'
    case 'tool/result':
      return 'tool finished'
    default:
      return undefined
  }
}

export function outcome(op: OperationRecord | undefined): WorkerOutcome | undefined {
  if (!op?.endedAt) return undefined
  return op.status === 'completed' ? { completed: op.text ?? '' } : { errored: op.status ?? 'unknown' }
}

// Take the first matching turn boundary, even when a UI user has since continued
// the session. Older hosts without source.rpcId fall back to the next turn.
export function refresh(
  ctx: HostContext,
  state: BridgeState,
  settings: BridgeSettings,
  op: OperationRecord | undefined,
  observedEnd?: ObservedEnd,
  snapshot?: TrackingSnapshot,
): boolean {
  if (!op || op.endedAt || op.status === 'dispatching') return false
  const session: TrackingSnapshot | undefined = snapshot ?? ctx.get('sessions')?.get?.(op.sessionId) ?? undefined
  if (!session) return false
  const heads = (state.heads ??= new Map<string, number | null>())
  if (!observedEnd && heads.get(op.operationId) === session.seq && session.seq != null) return false
  const events = session.snapshotEvents()
  heads.set(op.operationId, session.seq ?? null)
  // DSH's seq is the next log offset. Some older adapters expose the
  // last event number instead. Retain the public cursor in host units.
  const offset = events[0]?.seq === 0 ? 1 : 0
  const start = op.seqStart - offset
  const tail = events.filter((e) => e.seq > start && !isHostContext(e))
  const delivery = tail.find((e) => e.type === 'user/message' && rpcId(e) === op.requestId)
  const hasRpc = events.some((e) => e.type === 'user/message' && rpcId(e))
  // Check for a manual takeover even if our next message is still queued.
  // Old adapters without request ids can only identify the first delivery.
  const firstMessage = delivery ?? (!hasRpc && !op.busyAtDispatch ? tail.find((e) => e.type === 'user/message') : undefined)
  const outside = tail.find(
    (e) =>
      e.type === 'user/message' &&
      e !== firstMessage &&
      ![...state.operations.values()].some(
        (item) => item.sessionId === op.sessionId && item.requestId && item.requestId === rpcId(e),
      ),
  )
  const interruptedBeforeDelivery = outside !== undefined && (!firstMessage || outside.seq < firstMessage.seq)
  if (
    !delivery &&
    !interruptedBeforeDelivery &&
    (hasRpc ||
      op.status === 'unknown' ||
      (op.mode === 'steer' &&
        op.busyAtDispatch &&
        !tail.some((e) => e.type === 'user/message' || e.type === 'turn/start')))
  ) {
    op.queued = true
    return false
  }
  if (delivery && op.status === 'unknown') {
    op.status = 'accepted'
    const record = workerFor(state, op)
    if (record !== undefined && record.operationId === op.operationId) record.dispatchState = 'accepted'
  }
  const lower =
    delivery?.seq ?? (op.mode === 'steer' ? tail.find((e) => e.type === 'user/message')?.seq : undefined) ?? start
  op.queued =
    !interruptedBeforeDelivery &&
    !delivery &&
    op.busyAtDispatch === true &&
    op.mode === 'queue' &&
    !tail.some((e) => e.type === 'turn/start')
  if (op.queued) return false
  const firstStart =
    op.busyAtDispatch && op.mode === 'queue' ? tail.find((e) => e.type === 'turn/start')?.seq : undefined
  const floor = interruptedBeforeDelivery ? (outside?.seq ?? start) : Math.max(lower, firstStart ?? 0)
  op.readFrom = floor
  const turnEnd = tail.find((e) => e.seq > floor && e.type === 'turn/end')
  const observedBoundary: EndBoundary | undefined =
    observedEnd !== undefined && observedEnd.seq !== undefined && observedEnd.seq > floor
      ? { seq: observedEnd.seq, data: observedEnd.data }
      : undefined
  let end: EndBoundary | undefined = turnEnd !== undefined ? { seq: turnEnd.seq, data: turnEnd.data } : observedBoundary
  // A human can steer a running turn without a new turn/start. End our
  // receipt before that message, including for passive reads after reload.
  if (outside !== undefined && outside.seq <= (end?.seq ?? Infinity)) {
    op.handedOff = true
    const record = workerFor(state, op)
    if (record !== undefined && record.sessionId === op.sessionId) record.handedOff = true
    end = { seq: outside.seq - 1, data: { reason: { kind: 'interrupted' } } }
  }
  const ceiling: number | undefined = end?.seq ?? session.seq
  // A steer is delivered at a later step. Usage before delivery belongs to
  // the previous request, even if the controller acknowledged it earlier.
  const steers = op.steers
  const boundary = steers?.length
    ? tail.find(
        (e) =>
          e.seq > floor &&
          e.type === 'user/message' &&
          steers.some((s) => (rpcId(e) ? s.id === rpcId(e) : e.seq > s.after - offset)),
      )?.seq
    : op.chargeUntil
  const checks = new Map<string, ObservedCheck>()
  let producedWork = false
  const usage: UsageCounters = {}
  let text = '',
    cost = 0,
    priced = true
  let model: SelectedModel | undefined = op.selectedModel
  const logs: OperationLogEntry[] = []
  // The host emits request/context only on a model change.
  for (const e of events) {
    if (ceiling !== undefined && e.seq > ceiling) break
    const selection: { provider?: string; model?: string } | null | undefined =
      e.type === 'request/header' ? e.data?.header?.config : e.type === 'request/context' ? e.data : null
    if (selection?.provider && selection?.model && (boundary == null || e.seq < boundary)) {
      if (e.seq > start || !op.selectedModel) model = { provider: selection.provider, model: selection.model }
    }
    if (e.seq < floor || e.seq <= start || isHostContext(e)) continue
    const label = activity(e)
    if (label) logs.push({ seq: e.seq, event: e.type, label: String(label).slice(0, 120), step: e.data?.step })
    if (boundary != null && e.seq > boundary) continue
    if (['tool/call', 'tool/result', 'assistant/message'].includes(e.type)) producedWork = true
    observeCheck(checks, e)
    if (e.type !== 'assistant/message') continue
    const blocks = e.data?.message?.content
    if (Array.isArray(blocks)) {
      const message = blocks
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .trim()
      if (message) text = message
    }
    const u = e.data?.usage
    const price = estimate(settings, model, u)
    if (price === null) priced = false
    else cost += price
    for (const [key, value] of Object.entries(u ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && key.endsWith('Tokens')) {
        usage[key] = (usage[key] ?? 0) + value
      }
    }
  }
  if (logs.at(-1)?.seq !== op.logs?.at(-1)?.seq) op.lastActivityAt = Date.now()
  op.logs = logs.slice(-50)
  const observed = [...checks.values()]
  op.failedChecks = observed.some((c) => c.status === 'failed' && !c.retried)
  op.checks = observed.slice(-40).map((c) => ({ ...c }))
  op.model = model
  op.usage = Object.keys(usage).length ? usage : undefined
  op.estimatedCost = priced && op.usage ? cost : null
  op.currency = settings.currency ?? 'USD'
  if (!end) return false
  releaseTools(state, op)
  releaseQuestions(state, op)
  const endSeq = end.seq
  op.endCursor = endSeq + offset
  const reason = end.data?.reason
  const errorValue = reason?.error
  if (reason?.kind === 'error' && isTrackingRecord(errorValue) && typeof errorValue.code === 'string') {
    const errorCode = errorValue.code
    op.errorCode = errorCode
    op.retryable =
      !producedWork &&
      !op.wasUncertain &&
      !op.steers?.length &&
      ['RATE_LIMIT', 'QUOTA', 'SERVER', 'SERVICE_UNAVAILABLE', 'OVERLOADED'].includes(errorCode)
  }
  if (!op.retryable) delete op.remaining
  const limit = settings.maxResultChars ?? 20000
  op.truncated = text.length > limit
  finishOperation(op, {
    seqEnd: endSeq,
    status: end.data?.reason?.kind ?? 'unknown',
    text: op.truncated ? text.slice(0, limit) + '\n\n…' : text,
  })
  heads.delete(op.operationId)
  account(state, settings, op)
  const worker = workerFor(state, op)
  if (worker !== undefined && worker.operationId === op.operationId) {
    worker.outcome = outcome(op)
    worker.dispatchState = 'accepted'
  }
  state.settled?.(op)
  return true
}

// Recover a cold worker without waking an agent or replaying a prompt.
export async function refreshStored(
  ctx: HostContext,
  state: BridgeState,
  settings: BridgeSettings,
  op: OperationRecord,
): Promise<boolean> {
  if (op.endedAt || ctx.get('sessions')?.get?.(op.sessionId)) return false
  const query = ctx.get('sessionQuery')
  if (query?.observeSession === undefined) return false
  const observeSession = query.observeSession
  const coldReads = (state.coldReads ??= new WeakMap<OperationRecord, number>())
  if ((coldReads.get(op) ?? 0) > Date.now()) return false
  coldReads.set(op, Date.now() + 3000)
  let observation: SessionObservation | undefined
  try {
    observation = await observeSession.call(query, op.sessionId, {
      projectionMode: 'none',
      signal: AbortSignal.timeout(3000),
    })
    const observed = observation
    if (observed === undefined) return false
    const rawEvents: readonly TrackingEvent[] | undefined = observed.data?.readEvents
      ? await observed.data.readEvents(0, observed.cursor + 1)
      : observed.events
    if (!Array.isArray(rawEvents) || !rawEvents.length) return false
    const events: readonly TrackingEvent[] = rawEvents
    return refresh(ctx, state, settings, op, undefined, { seq: events.length, snapshotEvents: () => events })
  } catch {
    // Unavailable or incomplete history never proves completion.
    return false
  } finally {
    observation?.[Symbol.dispose]?.()
  }
}

export function describe(ctx: HostContext, state: BridgeState, op: OperationRecord): OperationDescription {
  const session = ctx.get('sessions')?.get?.(op.sessionId)
  const pending: PendingQuestion | undefined =
    !op.endedAt && !op.queued && session ? pendingQuestion(ctx, op.sessionId, state) : undefined
  const approval = !op.endedAt && !op.queued && session ? pendingApprovalFor(state, op.sessionId) : undefined
  let status: OperationStatus | undefined = op.status
  if (!op.endedAt && status === 'accepted') {
    status = !session
      ? 'offline'
      : approval
        ? 'waiting_approval'
        : pending
          ? 'waiting'
          : op.cancelRequested
            ? 'cancelling'
            : op.queued
              ? 'queued'
              : ctx.get('agents')?.get?.(op.sessionId)?.status === 'running'
                ? 'running'
                : 'pending'
  }
  return {
    ...operationReport(op),
    sessionId: op.sessionId,
    task_name: op.taskName,
    type: op.type,
    kind: op.kind,
    root: op.root,
    status,
    startedAt: op.startedAt,
    endedAt: op.endedAt,
    elapsedMs: op.durationMs ?? Date.now() - op.startedAt,
    lastActivity: op.logs?.at(-1)?.label,
    lastActivityAt: op.lastActivityAt ?? op.startedAt,
    step: op.logs?.slice().reverse().find((e) => e.step != null)?.step,
    pendingQuestion: pending,
    ...(approval === undefined ? {} : { pendingApproval: approval }),
    budget: op.budget,
    estimatedCost: op.estimatedCost,
    currency: op.currency,
  }
}

export function onSessionEvent(
  ctx: HostContext,
  state: BridgeState,
  settings: BridgeSettings,
  session: SessionEventSource,
  event: TrackingEvent,
): void {
  const sessionId = session.id
  if (state.disposed || sessionId === undefined || !state.dispatched.has(sessionId)) return
  if (!['turn/end', 'assistant/message', 'user/message'].includes(event.type) || isHostContext(event)) return
  let changed = false
  for (const op of state.operations.values()) {
    if (op.sessionId !== sessionId || op.endedAt) continue
    if (op.status === 'dispatching') {
      // Prompt admission can complete after a very short turn.
      if (event.type === 'turn/end') {
        const earlyEnds = (state.earlyEnds ??= new WeakMap<OperationRecord, TrackingEvent>())
        earlyEnds.set(op, event)
      }
      continue
    }
    if (op.status !== 'accepted' && op.status !== 'unknown') continue
    if (event.type === 'assistant/message' && op.budget == null && settings.dailyBudget == null) continue
    changed = refresh(ctx, state, settings, op, event.type === 'turn/end' ? event : undefined) || changed
    if (
      !op.endedAt &&
      !op.queued &&
      !op.cancelRequested &&
      op.estimatedCost != null &&
      workerFor(state, op)?.operationId === op.operationId
    ) {
      const today = state.daily?.[dayKey()] ?? 0
      const inFlight = [...state.operations.values()].reduce(
        (sum, o) => sum + (!o.endedAt ? (o.estimatedCost ?? 0) : 0),
        0,
      )
      if (op.estimatedCost >= (op.budget ?? Infinity) || today + inFlight >= (settings.dailyBudget ?? Infinity)) {
        op.budgetExceeded = true
        void state
          .cancel?.({ worker: op.taskName, operationId: op.operationId })
          .catch((error: Error) => ctx.logger?.warn?.(String(error)))
      }
    }
  }
  if (changed) {
    void saveWorkers(settings, state)
    void state.reconcile?.().catch((error: Error) => ctx.logger?.warn?.(String(error)))
  }
}

// One short-lived subscription per waiting call. Poll only as a fallback for
// legacy hosts and question waiters without a corresponding session event.
export function nextActivity(
  ctx: HostContext,
  ids: readonly string[],
  ms: number,
  signal: AbortSignalLike | undefined,
  state?: BridgeState,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let off: (() => void) | undefined
    let offApproval: (() => boolean) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      signal?.removeEventListener?.('abort', done)
      off?.()
      offApproval?.()
      resolve()
    }
    timer = setTimeout(done, Math.max(0, Math.min(ms, 1200)))
    if (state !== undefined) {
      offApproval = addApprovalListener(state, () => {
        if (ids.some((id) => pendingApprovalFor(state, id))) done()
      })
    }
    off = ctx.on?.('session/event', (session: SessionEventSource, event: TrackingEvent) => {
      if (
        session?.id !== undefined &&
        ids.includes(session.id) &&
        ['turn/end', 'tool/call', 'assistant/message', 'user/message', 'approval/asked', 'approval/decided'].includes(
          event.type,
        )
      )
        done()
    })
    if (signal?.aborted) done()
    else signal?.addEventListener?.('abort', done, { once: true })
  })
}
