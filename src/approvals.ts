// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
// Bridge-owned approval routing. DSH dispatches approval/request as a
// waterfall; a prepended listener owns requests for Bridge workers and returns
// allowed-once / rejected / cancelled, so they never fall through to the DSH
// UI. Sessions the Bridge does not own (or a worker a human has taken over)
// fall through unchanged.
import { randomUUID } from 'node:crypto'
import { saveWorkers } from './registry.js'
import type {
  AbortSignalLike,
  ApprovalAuditEntry,
  ApprovalDecision,
  ApprovalListener,
  ApprovalOutcome,
  ApprovalWaiter,
  BridgeSettings,
  BridgeState,
  HostLogger,
  PendingApproval,
  TrackingEvent,
  TrackingValue,
} from './types.js'

/** Booking state read or written while routing approvals. */
export type ApprovalState = BridgeState

export const APPROVAL_DECISIONS: readonly ApprovalDecision[] = ['allow-once', 'reject']
export const APPROVAL_AUDIT_LIMIT = 200

/** Shape of a pending approval exposed to callers (never includes the abort signal). */
export interface ApprovalAuditView extends PendingApproval {
  decision?: ApprovalDecision | 'cancelled'
  outcome?: ApprovalOutcome
  resolution?: string
  resolvedAt?: number
}

/** Result of listing pending approvals and recent resolutions. */
export interface ApprovalList {
  pending: PendingApproval[]
  recent: ApprovalAuditView[]
}

/** Arguments accepted by `decideApproval`; both fields are validated at runtime. */
export interface ApprovalDecisionArgs {
  id?: string
  decision?: string
  reason?: string
}

/** Result of resolving one approval, including idempotent repeats. */
export interface ApprovalDecisionResult extends ApprovalAuditView {
  alreadyResolved: boolean
}

/** Request passed to an `approval/request` waterfall listener by the host. */
export interface ApprovalRequest {
  agent?: {
    id?: string
    session?: { id?: string }
  }
  toolName?: string
  callId?: string
  reason?: string
  displayReason?: string
  signal?: AbortSignalLike
}

/** Continuation to the next listener in the approval waterfall. */
export type ApprovalNext = () => Promise<string>

/** Approval waterfall listener installed by the bridge. */
export type ApprovalRequestListener = (request: ApprovalRequest, next: ApprovalNext) => Promise<string>

/** Read-only view of one tool definition in the session's latest request header. */
interface ApprovalToolSchema {
  name?: string
  description?: string
  parameters?: TrackingValue
}

/** The part of the live DSH session needed to recover one pending tool call. */
interface ApprovalSession {
  snapshotEvents?(): readonly TrackingEvent[]
  requestHeader?(): { tools?: readonly ApprovalToolSchema[] } | undefined
}

/** Narrow host-context surface used by approval routing. */
export interface ApprovalHostContext {
  on?(
    event: string,
    listener: ApprovalRequestListener,
    options?: { prepend?: boolean },
  ): (() => void) | undefined
  effect?(callback: () => (() => void) | void, label?: string): void
  logger?: HostLogger
  get?(name: 'sessions'): { get?(sessionId: string): ApprovalSession | null | undefined } | undefined
}

const MAX_TEXT = 2000

/** Trim free-form host text, dropping empty values and bounding long ones. */
function text(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  return trimmed.length > MAX_TEXT ? trimmed.slice(0, MAX_TEXT) + '…' : trimmed
}

function errorMessage(error: Error | string): string {
  return typeof error === 'string' ? error : error.message
}

interface ApprovalToolInput {
  toolArguments?: TrackingValue
  toolDescription?: string
  toolParameters?: TrackingValue
  toolInputUnavailable?: string
}

/** Decode the raw argument string DSH logs on a native tool/call, preserving non-JSON text. */
function decodeToolArguments(raw: TrackingValue | undefined): TrackingValue {
  if (typeof raw !== 'string') return raw ?? {}
  if (raw === '') return {}
  try {
    const parsed: TrackingValue = JSON.parse(raw)
    return parsed
  } catch {
    return raw
  }
}

/**
 * Recover the exact pending tool input that DSH already recorded in the live
 * session. `approval/request` deliberately carries only a callId (the native
 * UI reads the tool call already shown in its timeline); a remote MCP caller
 * has no timeline, so the bridge must attach the call's arguments and schema
 * itself. Both native calls and PTC-inner dispatches are covered.
 */
export function describeApprovalToolInput(
  ctx: Pick<ApprovalHostContext, 'get'>,
  sessionId: string,
  callId: string | undefined,
  requestedToolName: string,
): ApprovalToolInput {
  if (typeof callId !== 'string' || callId === '') {
    return { toolInputUnavailable: 'the approval request has no callId' }
  }
  let sessions: ReturnType<NonNullable<ApprovalHostContext['get']>>
  try {
    sessions = ctx.get?.('sessions')
  } catch (error) {
    return { toolInputUnavailable: `the DSH session service could not be read: ${errorMessage(error instanceof Error ? error : String(error))}` }
  }
  if (sessions === undefined) return { toolInputUnavailable: 'the DSH session service is unavailable' }
  let session: ApprovalSession | null | undefined
  try {
    session = sessions.get?.(sessionId)
  } catch (error) {
    return { toolInputUnavailable: `the DSH session could not be read: ${errorMessage(error instanceof Error ? error : String(error))}` }
  }
  if (session === undefined || session === null) return { toolInputUnavailable: 'the DSH session is not live' }
  let events: readonly TrackingEvent[]
  try {
    events = session.snapshotEvents?.() ?? []
  } catch (error) {
    return { toolInputUnavailable: `the DSH session log could not be read: ${errorMessage(error instanceof Error ? error : String(error))}` }
  }
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    const data = event?.data
    if (data === undefined || data === null) continue
    const isNative = event.type === 'tool/call' && data.callId === callId
    const isPtc = event.type === 'tool/ptc-dispatch-start' && data.subCallId === callId
    if (!isNative && !isPtc) continue
    const loggedName = typeof data.name === 'string' ? data.name : undefined
    if (loggedName !== undefined && loggedName !== requestedToolName) {
      return { toolInputUnavailable: `the logged tool call is ${loggedName}, not ${requestedToolName}` }
    }
    const name = loggedName ?? requestedToolName
    const toolInput: ApprovalToolInput = { toolArguments: decodeToolArguments(data.arguments) }
    try {
      const schema = session.requestHeader?.()?.tools?.find(tool => tool.name === name)
      if (schema !== undefined && typeof schema.description === 'string' && schema.description !== '') {
        toolInput.toolDescription = schema.description
      }
      if (schema?.parameters !== undefined) toolInput.toolParameters = schema.parameters
    } catch { /* arguments remain useful even if the optional request header is unavailable */ }
    return toolInput
  }
  return { toolInputUnavailable: `no logged tool call matches callId ${callId}` }
}

function isApprovalDecision(value: string | undefined): value is ApprovalDecision {
  return typeof value === 'string' && APPROVAL_DECISIONS.includes(value as ApprovalDecision)
}

function workerName(state: BridgeState, sessionId: string): string {
  try {
    for (const record of state.workers?.values?.() ?? []) if (record.sessionId === sessionId) return record.taskName
  } catch { /* best effort */ }
  return sessionId
}

/** Notify long-poll waiters that pending approvals may have changed. */
export function notifyApprovals(state: BridgeState): void {
  for (const listener of [...(state.approvalWaiters ?? [])]) {
    try {
      listener()
    } catch { /* a waiter must not break an approval decision */ }
  }
}

export function addApprovalListener(state: BridgeState, listener: ApprovalListener): () => boolean {
  state.approvalWaiters ??= new Set<ApprovalListener>()
  state.approvalWaiters.add(listener)
  return () => state.approvalWaiters.delete(listener)
}

/** Public shape of a pending approval (never exposes the abort signal). */
export function publicApproval(waiter: ApprovalAuditEntry): PendingApproval {
  return {
    id: waiter.id,
    worker: waiter.taskName ?? waiter.sessionId,
    taskName: waiter.taskName ?? waiter.sessionId,
    sessionId: waiter.sessionId,
    toolName: waiter.toolName,
    ...(waiter.callId === undefined ? {} : { callId: waiter.callId }),
    ...(waiter.toolArguments === undefined ? {} : { toolArguments: waiter.toolArguments }),
    ...(waiter.toolDescription === undefined ? {} : { toolDescription: waiter.toolDescription }),
    ...(waiter.toolParameters === undefined ? {} : { toolParameters: waiter.toolParameters }),
    ...(waiter.toolInputUnavailable === undefined ? {} : { toolInputUnavailable: waiter.toolInputUnavailable }),
    ...(waiter.reason === undefined ? {} : { reason: waiter.reason }),
    ...(waiter.displayReason === undefined ? {} : { displayReason: waiter.displayReason }),
    requestedAt: waiter.requestedAt,
    expiresAt: waiter.expiresAt,
  }
}

/** All pending approvals, optionally restricted to one session. */
export function pendingApprovals(state: BridgeState, sessionId?: string): PendingApproval[] {
  const list: PendingApproval[] = []
  for (const waiter of state.pendingApprovals?.values?.() ?? []) {
    if (sessionId !== undefined && waiter.sessionId !== sessionId) continue
    list.push(publicApproval(waiter))
  }
  return list
}

export function pendingApprovalFor(state: BridgeState, sessionId: string): PendingApproval | undefined {
  for (const waiter of state.pendingApprovals?.values?.() ?? []) {
    if (waiter.sessionId === sessionId) return publicApproval(waiter)
  }
  return undefined
}

function auditView(entry: ApprovalAuditEntry): ApprovalAuditView {
  return {
    id: entry.id,
    worker: entry.taskName ?? entry.sessionId,
    taskName: entry.taskName ?? entry.sessionId,
    sessionId: entry.sessionId,
    toolName: entry.toolName,
    ...(entry.callId === undefined ? {} : { callId: entry.callId }),
    ...(entry.toolArguments === undefined ? {} : { toolArguments: entry.toolArguments }),
    ...(entry.toolDescription === undefined ? {} : { toolDescription: entry.toolDescription }),
    ...(entry.toolParameters === undefined ? {} : { toolParameters: entry.toolParameters }),
    ...(entry.toolInputUnavailable === undefined ? {} : { toolInputUnavailable: entry.toolInputUnavailable }),
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    ...(entry.displayReason === undefined ? {} : { displayReason: entry.displayReason }),
    requestedAt: entry.requestedAt,
    expiresAt: entry.expiresAt,
    decision: entry.decision,
    outcome: entry.outcome,
    ...(entry.resolution === undefined ? {} : { resolution: entry.resolution }),
    ...(entry.resolvedAt === undefined ? {} : { resolvedAt: entry.resolvedAt }),
  }
}

/** List pending approvals and recent resolutions, optionally for one worker. */
export function approvalList(state: BridgeState, sessionId?: string): ApprovalList {
  const pending = pendingApprovals(state, sessionId)
  const recent: ApprovalAuditView[] = []
  for (const entry of [...(state.approvalAudit ?? [])].reverse()) {
    if (sessionId !== undefined && entry.sessionId !== sessionId) continue
    if (state.pendingApprovals?.has(entry.id)) continue
    recent.push(auditView(entry))
    if (recent.length >= 20) break
  }
  return { pending, recent }
}

/**
 * Resolve one pending approval exactly once. Repeating a decision is
 * idempotent and reports alreadyResolved:true; an unknown id is an error.
 */
export async function decideApproval(
  settings: BridgeSettings,
  state: BridgeState,
  args: ApprovalDecisionArgs | undefined,
): Promise<ApprovalDecisionResult> {
  const id = args?.id
  const decision = args?.decision
  if (typeof id !== 'string' || id.trim() === '') throw new Error('id is required: use a pending approval id from dsh_approvals')
  if (!isApprovalDecision(decision)) {
    throw new Error(`decision must be one of ${APPROVAL_DECISIONS.join(', ')}`)
  }
  const reason = text(args?.reason)
  const waiter = state.pendingApprovals?.get(id)
  if (!waiter) {
    const prior = [...(state.approvalAudit ?? [])].reverse().find((entry) => entry.id === id)
    if (prior) return { ...auditView(prior), alreadyResolved: true }
    throw new Error(`unknown approval id ${JSON.stringify(id)}; call dsh_approvals to list pending requests`)
  }
  const settle = waiter.settle
  if (settle === undefined) throw new Error(`approval ${JSON.stringify(id)} is not owned by this bridge instance`)
  const outcome: ApprovalOutcome = decision === 'allow-once' ? 'allowed-once' : 'rejected'
  settle(outcome, reason ?? (decision === 'allow-once' ? 'allowed once by bridge caller' : 'rejected by bridge caller'))
  await saveWorkers(settings, state)
  const entry = [...(state.approvalAudit ?? [])].reverse().find((item) => item.id === id)
  const view: ApprovalAuditView = entry
    ? auditView(entry)
    : {
        id,
        worker: waiter.taskName ?? waiter.sessionId,
        taskName: waiter.taskName ?? waiter.sessionId,
        sessionId: waiter.sessionId,
        toolName: waiter.toolName,
        ...(waiter.toolArguments === undefined ? {} : { toolArguments: waiter.toolArguments }),
        ...(waiter.toolDescription === undefined ? {} : { toolDescription: waiter.toolDescription }),
        ...(waiter.toolParameters === undefined ? {} : { toolParameters: waiter.toolParameters }),
        ...(waiter.toolInputUnavailable === undefined ? {} : { toolInputUnavailable: waiter.toolInputUnavailable }),
        outcome,
        requestedAt: waiter.requestedAt,
        expiresAt: waiter.expiresAt,
      }
  return { ...view, alreadyResolved: false }
}

/** Cancel every pending approval of one worker (close/unused cleanup). */
export function cancelApprovalsForSession(state: BridgeState, sessionId: string, reason = 'worker closed'): number {
  let count = 0
  for (const waiter of [...(state.pendingApprovals?.values?.() ?? [])]) {
    if (waiter.sessionId !== sessionId) continue
    if (waiter.settle?.('cancelled', reason) === true) count++
  }
  return count
}

/** Cancel everything; used when the Bridge unloads or a host disposes it. */
export function disposeApprovals(state: BridgeState, reason = 'bridge stopped'): number {
  let count = 0
  for (const waiter of [...(state.pendingApprovals?.values?.() ?? [])]) {
    if (waiter.settle?.('cancelled', reason) === true) count++
  }
  state.approvalWaiters?.clear?.()
  return count
}

/**
 * Install the approval/request waterfall listener.
 * @param owns - callback deciding whether this Bridge currently owns the session.
 * @returns a disposer (also registered through ctx.effect when available).
 */
export function installApprovals(
  ctx: ApprovalHostContext,
  state: BridgeState,
  settings: BridgeSettings,
  owns: (sessionId: string) => boolean,
): () => void {
  const pending = state.pendingApprovals ?? (state.pendingApprovals = new Map<string, ApprovalWaiter>())
  const audit = state.approvalAudit ?? (state.approvalAudit = [])
  state.approvalWaiters ??= new Set<ApprovalListener>()
  const timeoutSeconds = Math.max(1, Number(settings.approvalTimeoutSeconds) || 600)
  const timeoutMs = timeoutSeconds * 1000
  const route: 'native' | 'bridge' = settings.approvals === false ? 'native' : 'bridge'
  let off: () => void = () => {}
  const onRequest = (request: ApprovalRequest, next: ApprovalNext): Promise<string> => {
    const forward: ApprovalNext = typeof next === 'function' ? next : () => Promise.resolve('unavailable')
    if (state.disposed || route !== 'bridge') return forward()
    const sessionId = String(request?.agent?.session?.id ?? request?.agent?.id ?? '')
    if (sessionId === '') return forward()
    let mine = false
    try {
      mine = owns(sessionId) === true
    } catch (error) {
      try {
        ctx.logger?.warn?.(`dsh-codex-subagent: approval ownership check failed: ${errorMessage(error instanceof Error ? error : String(error))}`)
      } catch { /* ignore */ }
    }
    if (!mine) return forward()
    return new Promise<ApprovalOutcome>((resolve) => {
      const id = `apr_${randomUUID()}`
      const requestedAt = Date.now()
      const reason = text(request?.reason)
      const displayReason = text(request?.displayReason)
      const toolName = String(request?.toolName ?? 'tool')
      const toolInput = describeApprovalToolInput(ctx, sessionId, request?.callId, toolName)
      const entry: ApprovalAuditEntry = {
        id,
        sessionId,
        taskName: workerName(state, sessionId),
        toolName,
        ...(typeof request?.callId === 'string' && request.callId !== '' ? { callId: request.callId } : {}),
        ...toolInput,
        ...(reason === undefined ? {} : { reason }),
        ...(displayReason === undefined ? {} : { displayReason }),
        requestedAt,
        expiresAt: requestedAt + timeoutMs,
      }
      const waiter: ApprovalWaiter = {
        ...entry,
        signal: request?.signal,
        settled: false,
        resolve,
        settle: undefined,
      }
      const settle = (outcome: ApprovalOutcome, resolution?: string): boolean => {
        if (waiter.settled) return false
        waiter.settled = true
        if (waiter.timer !== undefined) clearTimeout(waiter.timer)
        try {
          waiter.signal?.removeEventListener?.('abort', onAbort)
        } catch { /* ignore */ }
        pending.delete(id)
        const record = [...audit].reverse().find((item) => item.id === id)
        if (record) {
          record.outcome = outcome
          record.decision = outcome === 'allowed-once' ? 'allow-once' : outcome === 'rejected' ? 'reject' : 'cancelled'
          record.resolvedAt = Date.now()
          if (resolution !== undefined) record.resolution = resolution
        }
        notifyApprovals(state)
        void saveWorkers(settings, state)
        waiter.resolve(outcome)
        return true
      }
      const onAbort = (): void => {
        settle('cancelled', 'the tool call was aborted before a decision')
      }
      waiter.settle = settle
      waiter.onAbort = onAbort
      pending.set(id, waiter)
      audit.push(entry)
      if (audit.length > APPROVAL_AUDIT_LIMIT) audit.splice(0, audit.length - APPROVAL_AUDIT_LIMIT)
      notifyApprovals(state)
      void saveWorkers(settings, state)
      try {
        if (request?.signal?.aborted === true) {
          settle('cancelled', 'the tool call was aborted before a decision')
          return
        }
        request?.signal?.addEventListener?.('abort', onAbort, { once: true })
      } catch { /* the caller can still decide explicitly */ }
      waiter.timer = setTimeout(() => {
        settle('cancelled', `no bridge decision within ${timeoutSeconds}s`)
      }, timeoutMs)
      waiter.timer?.unref?.()
      try {
        ctx.logger?.info?.(`dsh-codex-subagent: approval ${id} requested by ${sessionId} (${entry.toolName})`)
      } catch { /* ignore */ }
    })
  }
  let installed = false
  try {
    const on = ctx.on?.bind(ctx)
    if (on === undefined) throw new Error('approval/request listeners are not supported')
    off = on('approval/request', onRequest, { prepend: true }) ?? (() => {})
    installed = true
  } catch (error) {
    off = () => {}
    state.approvalRouting = 'unavailable'
    try {
      ctx.logger?.warn?.(`dsh-codex-subagent: approval routing is unavailable: ${error instanceof Error ? error.message : String(error)}`)
    } catch { /* ignore */ }
  }
  state.approvalRouting = installed ? route : 'unavailable'
  let cleaned = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    try {
      if (typeof off === 'function') off()
    } catch { /* ignore */ }
    off = () => {}
    /* A configuration edit hot-reloads the plugin. The old listener must stop
     * taking new requests, but approvals already raised through it still
     * belong to this worker. Keep their waiters alive so the replacement
     * instance (sharing the runtime state) can resolve them. Final retirement
     * calls disposeApprovals explicitly. */
    if (state.approvalCleanup === cleanup) {
      state.approvalCleanup = undefined
      state.approvalRoutingInstalled = false
      state.approvalRouting = 'unavailable'
    }
  }
  state.approvalCleanup = cleanup
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => cleanup, 'dsh-codex-subagent: approvals')
    } catch { /* index cleanup calls approvalCleanup when effect is unavailable */ }
  }
  return cleanup
}
