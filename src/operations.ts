// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).
/**
 * Per-dispatch operation records.
 *
 * One session can serve several dispatches (followup, steer, parallel workers), so a single
 * per-session baseline cannot say which turn produced which answer. Each dispatch gets its
 * own record instead: an operation id the caller can quote, the request id the Host saw, and
 * the sequence window the answer was collected from.
 *
 * @module @deepseek-ai/dsh-plugin-subagent-bridge/operations
 */

import { randomUUID } from 'node:crypto'
import type { ObservedCheck } from './checks.js'
import type {
  DeliveryMode,
  OperationKind,
  OperationRecord,
  OperationReport,
  OperationStatus,
  SelectedModel,
  UsageCounters,
} from './types.js'

export type {
  DeliveryMode,
  OperationKind,
  OperationRecord,
  OperationReport,
  OperationResult,
  OperationStatus,
  OperationStep,
  OperationLogEntry,
  SelectedModel,
  ModelCandidate,
  ToolScope,
  WorktreeInfo,
  UsageCounters,
} from './types.js'

/** Target number of retained operations. Active records stay pinned. */
export const MAX_OPERATIONS = 200

/** The outcome remembered on a worker record once its operation settles. */
export type OperationOutcome = { completed: string } | { errored: string }

/** The part of Bridge state the operation store owns. */
export interface OperationState {
  operations?: Map<string, OperationRecord>
}

/** Input required to open an operation. */
export interface OperationInput {
  requestId: string
  sessionId: string
  kind: OperationKind
  mode: DeliveryMode
  seqStart: number
}

/** What a finished dispatch reports back to its record. */
export interface OperationCompletion {
  seqEnd?: number
  status: OperationStatus
  text?: string
  model?: SelectedModel
  usage?: UsageCounters
}

/** Minimal event shape needed to aggregate usage from a session snapshot. */
export interface UsageEventData {
  usage?: UsageCounters | null
  provider?: string
  model?: string
}

/** Minimal session event shape needed by usage accounting. */
export interface UsageEvent {
  type: string
  seq?: number
  data?: UsageEventData | null
}

/** A session that can replay its events. */
export interface UsageSession {
  snapshotEvents(): readonly UsageEvent[]
}

/** Host context surface used by usage helpers. */
export interface UsageContext {
  get(name: 'sessions'): { get?(sessionId: string): UsageSession | undefined } | undefined
}

/**
 * Open an operation record.
 * @param state - bridge state; the map is created on demand.
 * @param input - session, request id, delivery mode and the sequence window start.
 * @returns the record, also stored in `state.operations`.
 */
export function beginOperation(state: OperationState, input: OperationInput): OperationRecord {
  const operations = (state.operations ??= new Map<string, OperationRecord>())
  const operation: OperationRecord = {
    operationId: `op-${randomUUID()}`,
    requestId: input.requestId,
    sessionId: input.sessionId,
    kind: input.kind,
    mode: input.mode,
    seqStart: input.seqStart,
    startedAt: Date.now(),
  }
  operations.set(operation.operationId, operation)

  return operation
}

/**
 * Close an operation record with what the run produced.
 * @param operation - record from {@link beginOperation}.
 * @param result - end sequence, terminal status, answer text, model and usage.
 * @returns the same record.
 */
export function finishOperation(operation: OperationRecord, result: OperationCompletion): OperationRecord {
  operation.seqEnd = result.seqEnd
  operation.status = result.status
  operation.endedAt = Date.now()
  operation.durationMs = operation.endedAt - operation.startedAt
  if (typeof result.text === 'string') operation.text = result.text
  if (result.model !== undefined) operation.model = result.model
  if (result.usage !== undefined) operation.usage = result.usage
  return operation
}

/**
 * Sum the token usage the session reported inside a sequence window.
 * @param ctx - Host context.
 * @param sessionId - session to read.
 * @param fromSeq - first sequence to include (exclusive).
 * @param toSeq - last sequence to include, when known.
 * @returns `{ inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens }`
 *   with only the counters the provider actually reported, or undefined when none did.
 */
export function sumUsage(
  ctx: UsageContext,
  sessionId: string,
  fromSeq: number,
  toSeq?: number,
): UsageCounters | undefined {
  const session = ctx.get('sessions')?.get?.(sessionId)
  if (session === undefined || session === null) return undefined
  const total: UsageCounters = {}
  let seen = false
  for (const event of session.snapshotEvents()) {
    const seq = Number(event.seq)
    if (seq <= fromSeq) continue
    if (toSeq !== undefined && seq > toSeq) continue
    if (event.type !== 'assistant/message') continue
    const usage = event.data?.usage
    if (usage === undefined || usage === null) continue
    for (const [key, value] of Object.entries(usage)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue
      total[key] = (total[key] ?? 0) + value
      seen = true
    }
  }
  return seen ? total : undefined
}

/**
 * The provider and model the session actually used inside a window.
 * @param ctx - Host context.
 * @param sessionId - session to read.
 * @param fromSeq - first sequence to include (exclusive).
 * @returns `{ provider, model }`, or undefined when the session never recorded one.
 */
export function modelInWindow(ctx: UsageContext, sessionId: string, fromSeq: number): SelectedModel | undefined {
  const session = ctx.get('sessions')?.get?.(sessionId)
  if (session === undefined || session === null) return undefined
  let found: SelectedModel | undefined
  for (const event of session.snapshotEvents()) {
    if (Number(event.seq) <= fromSeq) continue
    if (event.type !== 'request/context') continue
    const provider = event.data?.provider
    const model = event.data?.model
    if (typeof provider === 'string' && typeof model === 'string') found = { provider, model }
  }
  return found
}

/**
 * Public shape of one operation, as tools report it.
 * @param operation - record from {@link beginOperation}.
 * @returns the JSON-safe subset.
 */
export function operationReport(operation: OperationRecord): OperationReport
export function operationReport(operation: OperationRecord | undefined): OperationReport | undefined
export function operationReport(operation: OperationRecord | undefined): OperationReport | undefined {
  if (operation === undefined) return undefined
  const checks: ObservedCheck[] | undefined = operation.checks
  return {
    operationId: operation.operationId,
    requestId: operation.requestId,
    seqStart: operation.seqStart,
    ...(operation.workflowId ? { workflowId: operation.workflowId } : {}),
    ...(operation.failedChecks ? { failedChecks: true } : {}),
    ...(checks?.length ? { checks } : {}),
    ...(operation.skippedModels?.length ? { skippedModels: operation.skippedModels } : {}),
    ...(operation.toolScope ? { toolScope: operation.toolScope } : {}),
    ...(operation.errorCode ? { errorCode: operation.errorCode } : {}),
    ...(operation.retryOf ? { retryOf: operation.retryOf } : {}),
    ...(operation.nextOperationId ? { nextOperationId: operation.nextOperationId } : {}),
    ...(operation.fallbackError ? { fallbackError: operation.fallbackError } : {}),
    ...(operation.estimatedCost == null
      ? {}
      : { estimatedCost: operation.estimatedCost, currency: operation.currency }),
    ...(operation.budgetExceeded ? { budgetExceeded: true } : {}),
    ...(operation.worktree ? { worktree: operation.worktree } : {}),
    ...(operation.seqEnd === undefined ? {} : { seqEnd: operation.seqEnd }),
    ...(operation.durationMs === undefined ? {} : { durationMs: operation.durationMs }),
    ...(operation.model === undefined ? {} : { model: operation.model }),
    ...(operation.usage === undefined ? {} : { usage: operation.usage }),
  }
}
