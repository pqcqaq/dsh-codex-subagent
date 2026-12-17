// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { resolveWorker, saveWorkers } from './registry.js'
import { usageReport } from './routing.js'
import { workerStatus } from './sessions.js'
import { describe, nextActivity, outcome, refresh, refreshStored } from './tracking.js'
import { inspectTree } from './worktrees.js'
import type {
  AbortSignalLike,
  BridgeSettings,
  BridgeState,
  CancelArguments,
  CancelResult,
  HostContext,
  OperationKind,
  OperationLogEntry,
  OperationReport,
  OperationStatus,
  PendingApproval,
  PendingQuestion,
  UsageReport,
  UsageReportArgs,
  WorkerOutcome,
  WorkerListRow,
  WorktreeInspection,
} from './types.js'

/** Identify one worker (name or session id) or one operation by id. */
export interface WorkerLocator {
  worker?: string
  operationId?: string
}

/** Arguments accepted by `management.cancel`; also stored as `state.cancel`. */
export interface CancelRequest extends WorkerLocator {
  timeoutMs?: number
  signal?: AbortSignalLike
}

/** Arguments accepted by `management.logs`. */
export interface LogsRequest extends WorkerLocator {
  limit?: number
}

/** Arguments accepted by `management.worktree` (validated by `inspectTree`). */
export interface WorktreeRequest extends WorkerLocator {
  action?: string
  files?: string[]
  confirm?: boolean
}

/** Arguments accepted by `management.listWorkers`. */
export interface ListWorkersRequest {
  status?: string
  root?: string
  offset?: number
  limit?: number
  includeResults?: boolean
}

/**
 * JSON report returned for a worker lookup (`status`/`result`).
 * It mirrors `tracking.describe` plus the optional worktree inspection fields.
 */
export interface ManagementReport extends OperationReport {
  sessionId: string
  task_name?: string
  type?: string
  kind: OperationKind
  root?: string
  status?: OperationStatus
  startedAt: number
  endedAt?: number
  elapsedMs: number
  lastActivity?: string
  lastActivityAt: number
  step?: OperationLogEntry['step']
  pendingQuestion?: PendingQuestion
  pendingApproval?: PendingApproval
  budget?: number
  currency?: string
  changes?: WorktreeInspection
  changesWarning?: string
}

/** One row returned by `listWorkers`: live status plus the describe report. */
export type WorkerListEntry = WorkerListRow

const size = (value: number | undefined, fallback: number, maximum: number): number =>
  Number.isInteger(value) && Number(value) > 0 ? Math.min(Number(value), maximum) : fallback

export function management(ctx: HostContext, state: BridgeState, settings: BridgeSettings) {
  const get = ({ worker, operationId }: WorkerLocator) => {
    const record = worker ? resolveWorker(state, worker)?.record : undefined
    const id = operationId ?? record?.operationId
    const op = id === undefined ? undefined : state.operations.get(id)
    if (!op || (worker && record?.sessionId !== op.sessionId)) throw new Error('Unknown operation or worker')
    return op
  }
  const read = async (args: WorkerLocator) => {
    const op = get(args)
    if (refresh(ctx, state, settings, op, undefined, undefined) || (await refreshStored(ctx, state, settings, op)))
      await saveWorkers(settings, state)
    return op
  }
  const report = async (op: ReturnType<typeof get>, inspect: boolean): Promise<ManagementReport> => {
    const result: ManagementReport = describe(ctx, state, op)
    const worktree = op.worktree
    if (inspect && worktree && !worktree.removed) {
      try {
        result.changes = await inspectTree(worktree)
      } catch (error) {
        result.changesWarning = error instanceof Error ? error.message : String(error)
      }
    }
    return result
  }
  const cancel = async (args: CancelRequest): Promise<CancelResult> => {
    const op = await read(args)
    if (op.endedAt)
      return { accepted: false, confirmed: op.status === 'aborted', status: op.status ?? 'unknown' }
    const record = op.taskName === undefined ? undefined : state.workers.get(op.taskName)
    if (record?.operationId !== op.operationId || op.queued || op.status !== 'accepted') {
      throw new Error('Cannot cancel a queued, superseded or uncertain dispatch')
    }
    const controller = ctx.get('sessionController')
    if (typeof controller?.cancel !== 'function') throw new Error('Host does not support cancellation')
    if (ctx.get('agents')?.get?.(op.sessionId)?.status !== 'running') throw new Error('No active turn to cancel')
    if (!op.cancelRequested) {
      op.cancelRequested = true
      try {
        const receipt = await controller.cancel({ sessionId: op.sessionId })
        if (!receipt?.accepted) throw new Error('Host refused cancellation')
      } catch (error) {
        delete op.cancelRequested
        throw error
      }
    }
    const deadline = Date.now() + size(args.timeoutMs, 2000, 10000)
    while (!op.endedAt && !args.signal?.aborted) {
      refresh(ctx, state, settings, op, undefined, undefined)
      if (op.endedAt || Date.now() >= deadline) break
      await nextActivity(ctx, [op.sessionId], deadline - Date.now(), args.signal, state)
    }
    await saveWorkers(settings, state)
    return {
      accepted: true,
      confirmed: op.status === 'aborted',
      status: op.endedAt ? (op.status ?? 'unknown') : 'cancelling',
      operationId: op.operationId,
    }
  }
  state.cancel = cancel
  return {
    cancel,
    async status(args: WorkerLocator): Promise<ManagementReport> {
      return report(await read(args), true)
    },
    async logs(args: LogsRequest): Promise<{ operationId: string; events: OperationLogEntry[] }> {
      const op = await read(args)
      return { operationId: op.operationId, events: (op.logs ?? []).slice(-size(args.limit, 10, 50)) }
    },
    async result(args: WorkerLocator): Promise<ManagementReport & { text: string; truncated: boolean }> {
      const op = await read(args)
      return {
        ...(await report(op, !!op.endedAt)),
        text: op.text ?? '',
        truncated: op.truncated ?? false,
      }
    },
    async worktree(args: WorktreeRequest): Promise<WorktreeInspection> {
      const op = await read(args)
      const record = op.taskName === undefined ? undefined : state.workers.get(op.taskName)
      const tree = record?.worktree
      if (!tree || tree.path !== op.worktree?.path) throw new Error('Unknown worktree')
      if (args.action === 'apply' || args.action === 'cleanup') {
        const busy = [...state.operations.values()].some(
          (other) => other.worktree?.path === tree.path && !other.endedAt,
        )
        if (
          busy ||
          state.pendingDispatch.has(op.sessionId) ||
          ctx.get('agents')?.get?.(op.sessionId)?.status === 'running'
        ) {
          throw new Error('Worktree still in use')
        }
      }
      let result: WorktreeInspection = await inspectTree(tree, {
        action: args.action,
        files: args.files,
        confirm: args.confirm,
      })
      // The inspection result carries forward any approval checks recorded on the operation.
      if (op.checks?.length) result = { ...result, checks: op.checks }
      if (result.removed && record !== undefined) {
        for (const item of state.operations.values())
          if (item.worktree?.path === tree.path) item.worktree.removed = true
        record.status = 'closed'
        await saveWorkers(settings, state)
      }
      return result
    },
    async usage(args: UsageReportArgs = {}): Promise<UsageReport> {
      return usageReport(state, settings, args)
    },
    async listWorkers({
      status,
      root,
      offset = 0,
      limit = 50,
      includeResults = false,
    }: ListWorkersRequest = {}): Promise<WorkerListEntry[]> {
      const rows: WorkerListEntry[] = []
      let changed = false
      for (const record of [...state.workers.values()].reverse()) {
        if (root && root !== record.root) continue
        const op = record.operationId === undefined ? undefined : state.operations.get(record.operationId)
        if (op && refresh(ctx, state, settings, op, undefined, undefined)) changed = true
        const info: Partial<ManagementReport> = op ? describe(ctx, state, op) : {}
        const closed = record.status === 'closed'
        const answer: string | WorkerOutcome | undefined =
          outcome(op) ?? record.outcome ?? (op ? info.status : workerStatus(ctx, record.sessionId, state, settings))
        const value: string | WorkerOutcome = closed ? 'closed' : (answer ?? 'unknown')
        const phase: string =
          typeof answer === 'string'
            ? answer
            : answer === undefined
              ? 'unknown'
              : 'errored' in answer
                ? answer.errored === 'aborted'
                  ? 'cancelled'
                  : answer.errored !== undefined
                    ? 'errored'
                    : 'completed'
                : 'completed'
        if (status && (status === 'closed' ? !closed : phase !== status)) continue
        const { pendingQuestion: _pendingQuestion, checks: _checks, ...meta } = info
        const listedStatus: string | WorkerOutcome =
          !includeResults && typeof value === 'object' && 'completed' in value && value.completed.length > 160
            ? { completed: value.completed.slice(0, 160) + '…' }
            : value
        rows.push({
          ...meta,
          task_name: record.taskName,
          sessionId: record.sessionId,
          root: record.root ?? '(default)',
          phase,
          closed,
          status: listedStatus,
          ...(record.dispatchState === 'unknown' || record.dispatchState === 'dispatching'
            ? {
                dispatchState: record.dispatchState,
                requestId: record.requestId,
                operationId: record.operationId,
                ...(record.dispatchError ? { dispatchError: record.dispatchError } : {}),
              }
            : {}),
          ...(state.persistenceError ? { persistenceWarning: state.persistenceError } : {}),
        })
      }
      if (changed) await saveWorkers(settings, state)
      const start = Number.isInteger(offset) && offset > 0 ? offset : 0
      return rows.slice(start, start + size(limit, 50, 200))
    },
  }
}
