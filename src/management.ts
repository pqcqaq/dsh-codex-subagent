// @ts-nocheck
// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { resolveWorker, saveWorkers } from './registry.js'
import { usageReport } from './routing.js'
import { workerStatus } from './sessions.js'
import { describe, nextActivity, outcome, refresh, refreshStored } from './tracking.js'
import { inspectTree } from './worktrees.js'

const size = (value, fallback, maximum) => (Number.isInteger(value) && value > 0 ? Math.min(value, maximum) : fallback)

export function management(ctx, state, settings) {
  const get = ({ worker, operationId }) => {
    const record = worker ? resolveWorker(state, worker)?.record : undefined
    const op = state.operations.get(operationId ?? record?.operationId)
    if (!op || (worker && record?.sessionId !== op.sessionId)) throw new Error('Unknown operation or worker')
    return op
  }
  const read = async (args) => {
    const op = get(args)
    if (refresh(ctx, state, settings, op) || (await refreshStored(ctx, state, settings, op)))
      await saveWorkers(settings, state)
    return op
  }
  const report = async (op, inspect) => {
    const result = describe(ctx, state, op)
    if (inspect && op.worktree && !op.worktree.removed) {
      try {
        result.changes = await inspectTree(op.worktree)
      } catch (error) {
        result.changesWarning = error.message
      }
    }
    return result
  }
  const cancel = async (args) => {
    const op = await read(args)
    if (op.endedAt) return { accepted: false, confirmed: op.status === 'aborted', status: op.status }
    if (state.workers.get(op.taskName)?.operationId !== op.operationId || op.queued || op.status !== 'accepted') {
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
      refresh(ctx, state, settings, op)
      if (op.endedAt || Date.now() >= deadline) break
      await nextActivity(ctx, [op.sessionId], deadline - Date.now(), args.signal)
    }
    await saveWorkers(settings, state)
    return {
      accepted: true,
      confirmed: op.status === 'aborted',
      status: op.endedAt ? op.status : 'cancelling',
      operationId: op.operationId,
    }
  }
  state.cancel = cancel
  return {
    cancel,
    async status(args) {
      return report(await read(args), true)
    },
    async logs(args) {
      const op = await read(args)
      return { operationId: op.operationId, events: (op.logs ?? []).slice(-size(args.limit, 10, 50)) }
    },
    async result(args) {
      const op = await read(args)
      return { ...(await report(op, !!op.endedAt)), text: op.text ?? '', truncated: op.truncated ?? false }
    },
    async worktree(args) {
      const op = await read(args)
      const record = state.workers.get(op.taskName)
      const tree = record?.worktree
      if (!tree || tree.path !== op.worktree?.path) throw new Error('Unknown worktree')
      if (['apply', 'cleanup'].includes(args.action)) {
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
      const result = await inspectTree(tree, args)
      if (op.checks?.length) result.checks = op.checks
      if (result.removed) {
        for (const item of state.operations.values())
          if (item.worktree?.path === tree.path) item.worktree.removed = true
        record.status = 'closed'
        await saveWorkers(settings, state)
      }
      return result
    },
    async usage(args = {}) {
      return usageReport(state, settings, args)
    },
    async listWorkers({ status, root, offset = 0, limit = 50, includeResults = false } = {}) {
      const rows = []
      let changed = false
      for (const record of [...state.workers.values()].reverse()) {
        if (root && root !== record.root) continue
        const op = state.operations.get(record.operationId)
        if (op && refresh(ctx, state, settings, op)) changed = true
        const info = op ? describe(ctx, state, op) : {}
        const closed = record.status === 'closed'
        const answer =
          outcome(op) ?? record.outcome ?? (op ? info.status : workerStatus(ctx, record.sessionId, state, settings))
        const value = closed ? 'closed' : answer
        const phase =
          typeof answer === 'string'
            ? answer
            : answer.errored === 'aborted'
              ? 'cancelled'
              : answer.errored !== undefined
                ? 'errored'
                : 'completed'
        if (status && (status === 'closed' ? !closed : phase !== status)) continue
        const { pendingQuestion, checks, ...meta } = info
        rows.push({
          ...meta,
          task_name: record.taskName,
          sessionId: record.sessionId,
          root: record.root ?? '(default)',
          phase,
          closed,
          status:
            !includeResults && value?.completed?.length > 160
              ? { completed: value.completed.slice(0, 160) + '…' }
              : value,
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
