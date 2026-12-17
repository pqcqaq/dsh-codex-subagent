// @ts-nocheck
// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { codexHooks } from './codex-hooks.js'
import { management } from './management.js'
import { checkBudget, estimate, fallbackFor, prepareRoute, routeModel } from './routing.js'
import { nextActivity, outcome, refresh } from './tracking.js'
import { createTree, inspectTree } from './worktrees.js'
import { workflows } from './workflows.js'
import { randomUUID } from 'node:crypto'
import { MAX_BLOCKING_SECONDS, MAX_WAIT_SECONDS } from './constants.js'
import { takeDispatchSlot } from './guards.js'
import { beginOperation, finishOperation, operationReport } from './operations.js'
import { withAssumptionPolicy } from './policy.js'
import { askable, attachQuestionAnswerer, pendingQuestion, releaseQuestions, questionOperation } from './questions.js'
import { assertCapacity, needsSlot, rememberOutcome, resolveWorker, saveWorkers } from './registry.js'
import { archiveUnused, attachToWorkspace, enableTeamMode, finalAnswer, firstDeliveredMessageSeq, isHostContext, lastTurn, readOnce, safeTitle, waitForTurnEnd, workerStatus, workspaceOptions } from './sessions.js'
import { scopeTools, releaseTools } from './context.js'
import { applyPermission, assertPermissionAvailable, permissionInfo, rememberPermission } from './permissions.js'
import { approvalList, cancelApprovalsForSession, decideApproval as resolveApprovalDecision, installApprovals, pendingApprovalFor, pendingApprovals } from './approvals.js'


/** Build a create request that forwards an agent preset only when one was named. */
function createRequest(cwd, agentPreset) {
  const request = {}
  if (cwd !== undefined) request.cwd = cwd
  if (typeof agentPreset === 'string' && agentPreset !== '') request.agentPreset = agentPreset
  return request
}

export function createApi(ctx, state, settings, options = {}) {
  /* Callers may hand in a bare bookkeeping object; fill in what the api needs. */
  state.dispatched = state.dispatched ?? new Set()
  state.owned ??= new Set()
  state.baseline = state.baseline ?? new Map()
  state.readFloor ??= new Map()
  state.operations ??= new Map()
  state.workflows ??= new Map()
  state.pendingDispatch ??= new Set()
  state.workers = state.workers ?? new Map()
  state.recent = state.recent ?? []
  state.pendingApprovals ??= new Map()
  state.approvalAudit ??= []
  state.approvalWaiters ??= new Set()
  state.onPersistenceError ??= (message) => {
    if (ctx.logger?.warn !== undefined) ctx.logger.warn(message)
    else console.warn(message)
  }
  const controller = () => ctx.get('sessionController')
  const sessions = () => ctx.get('sessions')
  const warning = () => state.persistenceError === undefined ? {} : { persistenceWarning: state.persistenceError }
  const markDispatched = (sessionId, before) => {
    state.dispatched.add(sessionId)
    state.baseline.set(sessionId, before)
    const floor = state.readFloor.get(sessionId)
    state.readFloor.set(sessionId, floor === undefined ? before : Math.min(floor, before))
  }
  const requireOwned = (sessionId) => {
    if (!state.owned.has(sessionId)) throw new Error('Only sessions created by this Bridge can be targeted')
    const record = [...state.workers.values()].find(w => w.sessionId === sessionId)
    const op = state.operations.get(record?.operationId)
    if (!record) return
    const live = sessions()?.get?.(sessionId)
    if (!op || typeof live?.snapshotEvents !== 'function')
      throw new Error('Cannot verify an offline session. Start a new worker.')
    refresh(ctx, state, settings, op)
    if (record.handedOff || op.handedOff || (op.endedAt && live?.snapshotEvents().some(e =>
      e.seq > op.seqEnd && (e.type === 'user/message' || e.type === 'turn/start') && !isHostContext(e)))) {
      throw new Error('Session continued outside the Bridge. Start a new worker.')
    }
  }
  const checkQuestions = sessionId => {
    if (state.openQuestions?.has(sessionId) || pendingQuestion(ctx, sessionId, state))
      throw new Error('Answer the pending question with dsh_answer before continuing or closing this worker')
  }
  const checkApprovals = sessionId => {
    if (pendingApprovalFor(state, sessionId))
      throw new Error('Decide the pending approval with dsh_decide_approval before continuing this worker')
  }
  const claimDispatch = (sessionId, created = false) => {
    if (state.disposed) throw new Error('Bridge stopped')
    if (!created) {
      requireOwned(sessionId)
      checkQuestions(sessionId)
      checkApprovals(sessionId)
    }
    if (state.pendingDispatch.has(sessionId) || resolveWorker(state, sessionId)?.record?.dispatchState === 'dispatching') throw new Error(`a dispatch to ${sessionId} is still being accepted; inspect it before retrying`)
    state.pendingDispatch.add(sessionId)
    return () => state.pendingDispatch.delete(sessionId)
  }
  const newRecord = (sessionId, root, taskName, countsTowardLimit = false) => {
    const baseName = taskName ?? `task_${sessionId.slice('session-'.length, 'session-'.length + 8)}`
    if (taskName !== undefined && state.workers.has(taskName)) throw new Error(`task_name ${JSON.stringify(taskName)} is already in use`)
    let name = baseName
    for (let suffix = 2; state.workers.has(name) || (taskName === undefined && state.reserved?.has(name)); suffix += 1) name = `${baseName}_${suffix}`
    return { taskName: name, sessionId, status: 'open', countsTowardLimit, root, createdAt: Date.now(), updatedAt: Date.now() }
  }
  // A prompt is retained only in memory, until its operation settles. Never
  // replay an asynchronous standalone call across a restart or a lost receipt.
  const pendingFallbacks = new WeakMap()
  const messages = new WeakMap()
  state.settled = (op) => {
    const retry = fallbackFor(op)
    const input = messages.get(op)
    messages.delete(op)
    if (!input || !retry) return
    const pending = new Promise(resolve => setImmediate(resolve)).then(async () => {
      await state.saving
      const worker = state.workers.get(op.taskName)
      if (state.disposed || worker?.status !== 'open' || worker.operationId !== op.operationId ||
          state.pendingDispatch.has(op.sessionId) || sessions()?.get?.(op.sessionId)?.seq !== op.endCursor) return
      try {
        await api.followup({ ...input, worker: op.taskName, retry })
      } catch (error) {
        op.fallbackError = error.message
        await saveWorkers(settings, state)
      }
    }).finally(() => pendingFallbacks.delete(op))
    pendingFallbacks.set(op, pending)
  }
  const protectWorkflow = (record, workflowId) => {
    if (!record?.workflowId || record.workflowId === workflowId) return
    const flow = state.workflows.get(record.workflowId)
    if (flow && !['completed','failed','cancelled'].includes(flow.status)) throw new Error('Worker owned by an active workflow. Use dsh_workflow instead.')
  }
  /* Record intent before sending. A lost response is not proof the Host rejected a prompt. */
  const prepareDispatch = (record, before, kind, mode, previousRecord, options = {}) => {
    if (state.disposed) throw new Error('Bridge stopped')
    const sessionId = record.sessionId
    if (!['spawn', 'task'].includes(kind)) {
      requireOwned(sessionId)
      checkQuestions(sessionId)
    }
    const previous = {
      record: previousRecord,
      dispatched: state.dispatched.has(sessionId),
      baseline: state.baseline.get(sessionId),
      floor: state.readFloor.get(sessionId),
    }
    const prior = state.operations.get(previousRecord?.operationId)
    const flow = state.workflows.get(options.workflowId)
    const selection = options.appliedModel ?? ctx.get('agents')?.get?.(sessionId)?.model?.current?.()
      ?? prior?.model ?? (flow?.budget == null ? undefined : ctx.get('agentDefaultModel')?.currentSelection?.())
    if (flow?.budgetExceeded) throw new Error('Workflow budget reached')
    if (flow?.budget != null && estimate(settings, selection, { inputTokens: 1, outputTokens: 1 }) == null) {
      throw new Error('Workflow budget requires prices for every selected model')
    }
    const operation = beginOperation(state, { sessionId, requestId: randomUUID(), kind, mode, seqStart: before })
    operation.status = 'dispatching'
    operation.queued = !!prior && !prior.endedAt
    Object.assign(operation, {
      taskName: record.taskName, root: record.root,
      type: options.type ?? (flow && prior?.type) ?? kind,
      workflowId: flow?.id, selectedModel: selection,
      model: selection, worktree: record.worktree, retryOf: options.retry?.retryOf,
      remaining: options.remaining, skippedModels: options.skippedModels,
      busyAtDispatch: kind !== 'spawn' && kind !== 'task' && ctx.get('agents')?.get?.(sessionId)?.status === 'running',
    })
    if (operation.retryOf && prior?.operationId === operation.retryOf) prior.nextOperationId = operation.operationId
    if (mode === 'steer' && operation.busyAtDispatch) {
      for (const other of state.operations.values()) {
        if (other !== operation && other.sessionId === sessionId && !other.endedAt) {
          (other.steers ??= []).push({ id: operation.requestId, after: before })
          state.heads?.delete(other.operationId)
        }
      }
    }
    const remainingBudget = flow?.budget == null ? Infinity : flow.budget - (flow.spent ?? 0)
    const budget = Math.min(settings.taskBudget ?? Infinity, options.budget ?? Infinity, remainingBudget)
    if (Number.isFinite(budget)) operation.budget = budget
    delete record.outcome
    delete record.dispatchError
    Object.assign(record, { requestId: operation.requestId, operationId: operation.operationId, dispatchState: 'dispatching', updatedAt: Date.now() })
    record.createdByBridge = true
    state.owned.add(sessionId)
    state.workers.set(record.taskName, record)
    markDispatched(sessionId, before)
    attachQuestionAnswerer(state, ctx.get('agents')?.get?.(sessionId))
    const rollback = (status = 'rejected') => {
      releaseTools(state, operation)
      releaseQuestions(state, operation)
      if (!previous.dispatched) state.owned.delete(sessionId)
      /* A concurrent close wins over the state captured before the request. */
      const closed = record.status === 'closed'
      if (previous.record === undefined) state.workers.delete(record.taskName)
      else {
        for (const key of Object.keys(record)) delete record[key]
        Object.assign(record, previous.record)
        if (closed) { record.status = 'closed'; record.updatedAt = Date.now() }
      }
      if (!previous.dispatched) state.dispatched.delete(sessionId)
      for (const [map, value] of [[state.baseline, previous.baseline], [state.readFloor, previous.floor]]) {
        if (value === undefined) map.delete(sessionId)
        else map.set(sessionId, value)
      }
      if (mode === 'steer') {
        for (const other of state.operations.values()) {
          if (other.steers) other.steers = other.steers.filter(s => s.id !== operation.requestId)
        }
      }
      finishOperation(operation, { status })
    }
    const unknown = async (error) => {
      record.dispatchState = 'unknown'
      record.dispatchError = String(error?.message ?? error)
      record.updatedAt = Date.now()
      operation.status = 'unknown'
      operation.wasUncertain = true
      releaseTools(state, operation)
      releaseQuestions(state, operation)
      refresh(ctx, state, settings, operation, state.earlyEnds?.get(operation))
      await saveWorkers(settings, state)
      return new Error(`dispatch outcome is unknown for session ${sessionId}, request ${operation.requestId}; inspect it before retrying: ${record.dispatchError}`)
    }
    const accepted = (result) => {
      if (result?.accepted === false) rollback()
      else {
        record.dispatchState = result?.accepted === true ? 'accepted' : 'unknown'
        record.updatedAt = Date.now()
        operation.status = record.dispatchState
        if (operation.status === 'unknown') {
          operation.wasUncertain = true
          releaseTools(state, operation)
          releaseQuestions(state, operation)
        }
        if (!operation.workflowId && operation.remaining?.length && options.message && operation.status === 'accepted') {
          messages.set(operation, { message: options.message, type: operation.type, budget: options.budget, reasoningEffort: options.reasoningEffort })
        }
        const earlyEnd = state.earlyEnds?.get(operation)
        if (earlyEnd || operation.queued || operation.busyAtDispatch || operation.remaining?.length) refresh(ctx, state, settings, operation, earlyEnd)
      }
    }
    const checkActive = () => {
      if (state.disposed) {
        rollback('cancelled')
        throw new Error('Bridge stopped')
      }
    }
    return { operation, rollback, unknown, accepted, checkActive }
  }

  /* Approval ownership is decided when the request reaches our prepended
   * `approval/request` listener. Only a live, still-open operation that the
   * Bridge itself dispatched is allowed to block on an approval; a handed-off
   * or externally continued session must keep using DSH's native routing. */
  const ownsApproval = (sessionId) => {
    if (state.disposed || !state.owned?.has(sessionId)) return false
    const record = [...state.workers.values()].find(w => w.sessionId === sessionId)
    if (!record || record.handedOff) return false
    let active = false
    for (const op of state.operations.values()) {
      if (op.sessionId !== sessionId || op.endedAt) continue
      if (refresh(ctx, state, settings, op)) void saveWorkers(settings, state)
      if (record.handedOff || op.handedOff || op.endedAt) continue
      if (op.status === 'accepted' || op.status === 'unknown' || op.status === 'dispatching') active = true
    }
    return active
  }
  const installApprovalRouting = () => {
    if (state.approvalRoutingInstalled) return
    state.approvalRoutingInstalled = true
    installApprovals(ctx, state, settings, ownsApproval)
  }
  /* The plugin entry defers this until the bridge is actually online: a
   * failed port bind or a registry error must not leave an approval
   * waterfall behind. Direct createApi() callers (tests, embedders) get the
   * listener immediately unless they opt into deferral. */
  if (options?.deferApprovals === true) state.installApprovalRouting = installApprovalRouting
  else installApprovalRouting()

  const api = {
    ...management(ctx, state, settings),
    codexHooks: codexHooks(settings, state),
    async permissions() {
      return {
        ...permissionInfo(ctx),
        approvalRouting: settings.approvals === false ? 'native' : (state.approvalRouting ?? 'bridge'),
      }
    },
    async approvals(args = {}) {
      let sessionId
      if (args.worker !== undefined) {
        const target = resolveWorker(state, args.worker)
        if (target === undefined) throw new Error(`unknown worker ${JSON.stringify(args.worker)}`)
        sessionId = target.sessionId
      }
      return approvalList(state, sessionId)
    },
    async decideApproval(args) {
      return resolveApprovalDecision(settings, state, args)
    },
    async listSessions() {
      const service = controller()
      if (service === undefined || service === null) throw new Error('session controller is unavailable')
      /* The service answers `{ items }`; older shapes returned the array itself. */
      const listed = await service.list({}, undefined)
      const items = Array.isArray(listed) ? listed : Array.isArray(listed?.items) ? listed.items : []
      const titleService = ctx.get('sessionTitle')
      return items.filter(item => state.owned.has(item.sessionId)).map((item) => {
        /* A live session folds its title from the log; cold rows simply have none. */
        const live = sessions()?.get?.(item.sessionId)
        const derived = live === undefined || live === null ? undefined : safeTitle(titleService, live)
        const title = typeof item.title === 'string' ? item.title : derived
        return {
          sessionId: item.sessionId,
          ...(typeof title === 'string' ? { title } : {}),
          ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
          running: item.running === true,
          blank: item.blank === true,
          updatedAt: item.updatedAt ?? null,
        }
      })
    },

    async spawn({ taskName, message, forkTurns, from, cwd, agentPreset, model, reasoningEffort, workspace, mode, team, type, budget, isolation, workflowId, permission }) {
      checkBudget(state, settings, budget)
      if (permission !== undefined) assertPermissionAvailable(ctx, permission)
      const service = controller()
      if (service === undefined || service === null) throw new Error('session controller is unavailable')
      state.reserved ??= new Map()
      if (state.workers.has(taskName) || state.reserved.has(taskName)) throw new Error(`task_name ${JSON.stringify(taskName)} is already in use`)
      const root = typeof cwd === 'string' && cwd !== '' ? cwd : forkTurns === 'all' ? `fork:${String(from)}` : '(default)'
      if (isolation === 'worktree' && forkTurns === 'all') throw new Error('Fork and worktree isolation cannot be combined')
      let tree, sessionId, admissionAttempted, release, permissionResult
      state.reserved.set(taskName, root)
      try {
        assertCapacity(state, settings, taskName)
        takeDispatchSlot(state, settings)
        let placed
        const plan = await prepareRoute(ctx, state, settings, root, { type, model, reasoningEffort })
        if (forkTurns === 'all') {
          requireOwned(from)
          sessionId = (await service.fork({ sessionId: from }))?.sessionId
          if (typeof sessionId !== 'string' || sessionId === '') throw new Error('forking returned no session id')
        } else {
          if (isolation === 'worktree') tree = await createTree(settings, cwd)
          sessionId = (await service.create(createRequest(tree?.path ?? cwd, agentPreset)))?.sessionId
          if (typeof sessionId !== 'string' || sessionId === '') throw new Error('session controller did not return a session id')
        }
        /* Pin the preset before the first prompt is admitted: permission-presets'
         * `set()` applies it to this live session immediately. */
        if (permission !== undefined) permissionResult = applyPermission(ctx, state, settings, sessionId, permission)
        release = claimDispatch(sessionId, true)
        const { appliedModel, remaining, skippedModels } = await routeModel(ctx, state, settings, sessionId, root, { plan, reasoningEffort })
        if (team === true) await enableTeamMode(ctx, sessionId)
        if (forkTurns !== 'all') placed = await attachToWorkspace(ctx, sessionId, cwd, workspaceOptions(workspace))
        const before = Number(sessions()?.get?.(sessionId)?.seq ?? 0)
        const deliveryMode = mode === 'steer' ? 'steer' : 'queue'
        const record = newRecord(sessionId, root, taskName, true)
        if (permission !== undefined) rememberPermission(record, permission)
        if (tree) record.worktree = tree
        if (workflowId) record.workflowId = workflowId
        const transaction = prepareDispatch(record, before, 'spawn', deliveryMode, undefined, { type, appliedModel, remaining, skippedModels, budget, message, reasoningEffort, workflowId })
        /* The registry now holds the slot; do not count the reservation twice. */
        state.reserved.delete(taskName)
        await saveWorkers(settings, state)
        transaction.checkActive()
        if (record.status === 'closed') {
          transaction.rollback('cancelled')
          await saveWorkers(settings, state)
          throw new Error('that worker was closed before dispatch')
        }
        let accepted
        try {
          scopeTools(ctx, state, transaction.operation)
          admissionAttempted = true
          accepted = await service.prompt(
            { sessionId, requestId: transaction.operation.requestId, mode: deliveryMode, content: [{ type: 'text', text: record.workflowId ? message : withAssumptionPolicy(settings, message) }] },
            AbortSignal.timeout(30000),
          )
        } catch (error) { throw await transaction.unknown(error) }
        transaction.accepted(accepted)
        await saveWorkers(settings, state)
        return {
          task_name: taskName, sessionId, accepted: accepted?.accepted === true, fork_turns: forkTurns,
          ...(appliedModel === undefined ? {} : { model: appliedModel }),
          ...(permissionResult?.applied === undefined ? {} : { permission: permissionResult.applied }),
          ...(placed === undefined ? {} : { workspace: placed }),
          ...operationReport(transaction.operation), ...warning(),
        }
      } finally {
        release?.()
        state.reserved.delete(taskName)
        if (!admissionAttempted && forkTurns !== 'all') await archiveUnused(ctx, sessionId)
        if (tree && !state.workers.has(taskName)) await inspectTree(tree, { action: 'cleanup', confirm: true }).catch(() => {})
      }
    },

    async followup({ worker, message, model, reasoningEffort, mode, type, budget, retry, workflowId, permission }) {
      checkBudget(state, settings, budget)
      if (permission !== undefined) assertPermissionAvailable(ctx, permission)
      const target = resolveWorker(state, worker)
      if (target === undefined) throw new Error(`unknown worker ${JSON.stringify(worker)}`)
      const service = controller()
      if (service === undefined || service === null) throw new Error('session controller is unavailable')
      protectWorkflow(target.record, workflowId)
      const release = claimDispatch(target.sessionId)
      const existing = target.record
      const previous = existing === undefined ? undefined : { ...existing }
      const record = existing ?? newRecord(target.sessionId, '(default)')
      let transaction, permissionResult
      try {
        /* Retain main's reopen behavior, but roll it back if no prompt is accepted. */
        if (record.worktree?.removed) throw new Error('Worktree has been removed')
        if (needsSlot(record, settings)) assertCapacity(state, settings)
        takeDispatchSlot(state, settings)
        if (permission !== undefined) permissionResult = applyPermission(ctx, state, settings, target.sessionId, permission)
        if (permission !== undefined && record !== undefined) rememberPermission(record, permission)
        record.status = 'open'
        record.updatedAt = Date.now()
        const { appliedModel, remaining, skippedModels } = await routeModel(ctx, state, settings, target.sessionId, record.root, { type, model, reasoningEffort, remaining: retry?.remaining })
        if (record.status === 'closed') throw new Error('that worker was closed before dispatch')
        const before = Number(sessions()?.get?.(target.sessionId)?.seq ?? 0)
        const deliveryMode = mode === 'steer' ? 'steer' : 'queue'
        transaction = prepareDispatch(record, before, 'followup', deliveryMode, previous, { type, appliedModel, remaining, skippedModels, budget, message, reasoningEffort, retry, workflowId })
        await saveWorkers(settings, state)
        transaction.checkActive()
        if (record.status === 'closed') {
          transaction.rollback('cancelled')
          await saveWorkers(settings, state)
          throw new Error('that worker was closed before dispatch')
        }
        let accepted
        try {
          scopeTools(ctx, state, transaction.operation)
          accepted = await service.prompt(
            { sessionId: target.sessionId, requestId: transaction.operation.requestId, mode: deliveryMode, content: [{ type: 'text', text: record.workflowId ? message : withAssumptionPolicy(settings, message) }] },
            AbortSignal.timeout(30000),
          )
        } catch (error) { throw await transaction.unknown(error) }
        transaction.accepted(accepted)
        await saveWorkers(settings, state)
        return {
          worker: target.taskName ?? target.sessionId, sessionId: target.sessionId, accepted: accepted?.accepted === true,
          ...(appliedModel === undefined ? {} : { model: appliedModel }),
          ...(permissionResult?.applied === undefined ? {} : { permission: permissionResult.applied }),
          ...operationReport(transaction.operation), ...warning(),
        }
      } catch (error) {
        if (transaction === undefined && previous !== undefined && record.status !== 'closed') {
          Object.assign(record, previous)
          await saveWorkers(settings, state)
        }
        throw error
      } finally { release() }
    },

    async close({ worker }) {
      const target = resolveWorker(state, worker)
      if (target === undefined) throw new Error(`unknown worker ${JSON.stringify(worker)}`)
      if (target.record !== undefined) checkQuestions(target.sessionId)
      /* Closing is an explicit cancellation signal for any turn blocked on our
       * approval route; never leave the worker parked on an orphaned request. */
      const cancelledApprovals = cancelApprovalsForSession(state, target.sessionId, 'worker closed')
      if (target.record !== undefined) {
        state.questionAnswerers?.get(target.sessionId)?.()
        state.questionAnswerers?.delete(target.sessionId)
        target.record.status = 'closed'
        target.record.updatedAt = Date.now()
        await saveWorkers(settings, state)
      } else if (cancelledApprovals > 0) await saveWorkers(settings, state)
      return { worker: target.taskName ?? target.sessionId, sessionId: target.sessionId, status: 'closed', ...(cancelledApprovals > 0 ? { cancelledApprovals } : {}) }
    },

    async task({ prompt, cwd, sessionId, agentPreset, timeoutSeconds, model, reasoningEffort, workspace, mode, team, signal, type, budget, isolation, retry, permission }) {
      checkBudget(state, settings, budget)
      if (permission !== undefined) assertPermissionAvailable(ctx, permission)
      if (isolation === 'worktree' && sessionId) throw new Error('Isolation requires a new session')
      const service = controller()
      if (service === undefined || service === null) throw new Error('session controller is unavailable')
      if (signal?.aborted) throw new Error('caller cancelled before dispatch')
      const seconds = Math.min(MAX_BLOCKING_SECONDS,
        Math.max(1, Number.isFinite(timeoutSeconds) ? timeoutSeconds : Number.isFinite(settings.taskTimeoutSeconds) ? settings.taskTimeoutSeconds : MAX_BLOCKING_SECONDS))
      takeDispatchSlot(state, settings)
      const started = Date.now()
      let placed
      let targetId = sessionId, tree, plan, admissionAttempted, permissionResult
      const created = targetId === undefined
      if (created) {
        plan = await prepareRoute(ctx, state, settings, cwd || '(default)', { type, model, reasoningEffort, remaining: retry?.remaining })
        if (isolation === 'worktree') tree = await createTree(settings, cwd)
        try {
          targetId = (await service.create(createRequest(tree?.path ?? cwd, agentPreset)))?.sessionId
          if (!targetId) throw new Error('session controller did not return a session id')
          if (permission !== undefined) permissionResult = applyPermission(ctx, state, settings, targetId, permission)
        } catch (error) {
          if (tree) await inspectTree(tree, { action: 'cleanup', confirm: true }).catch(() => {})
          await archiveUnused(ctx, targetId)
          throw error
        }
        if (typeof targetId !== 'string' || targetId === '') throw new Error('session controller did not return a session id')
      } else if (mode !== 'steer' && ctx.get('agents')?.get?.(targetId)?.status === 'running') {
        throw new Error('that session is running; pass mode:"steer" to insert into that turn, or use dsh_dispatch plus dsh_read_result')
      }
      protectWorkflow(resolveWorker(state, targetId)?.record)
      const release = claimDispatch(targetId, created)
      const existing = resolveWorker(state, targetId)?.record
      const record = existing ?? newRecord(targetId, typeof cwd === 'string' && cwd !== '' ? cwd : '(default)')
      const deliveryMode = mode === 'steer' ? 'steer' : 'queue'
      let transaction, before, finished, accepted
      const waitController = new AbortController()
      try {
        if (!created && permission !== undefined) permissionResult = applyPermission(ctx, state, settings, targetId, permission)
        if (permission !== undefined) rememberPermission(record, permission)
        if (record.status === 'closed') throw new Error('that worker is closed; reopen it with dsh_followup')
        if (needsSlot(record, settings)) {
          assertCapacity(state, settings)
          record.updatedAt = Date.now()
        }
        if (tree) record.worktree = tree
        const { appliedModel, remaining, skippedModels } = await routeModel(ctx, state, settings, targetId, record.root, { plan, type, model, reasoningEffort, remaining: retry?.remaining })
        if (team === true) await enableTeamMode(ctx, targetId)
        if (signal?.aborted) throw new Error('caller cancelled before dispatch')
        if (record.status === 'closed') throw new Error('that worker was closed before dispatch')
        if (created) placed = await attachToWorkspace(ctx, targetId, cwd, workspaceOptions(workspace))
        const turnBefore = lastTurn(ctx, targetId)
        const waitAfter = deliveryMode === 'steer' ? Math.max(0, turnBefore - 1) : turnBefore
        before = Number(sessions()?.get?.(targetId)?.seq ?? 0)
        transaction = prepareDispatch(record, before, created ? 'task' : 'task-continue', deliveryMode, existing === undefined ? undefined : { ...existing }, { type, appliedModel, remaining, skippedModels, budget, retry })
        await saveWorkers(settings, state)
        transaction.checkActive()
        if (signal?.aborted || record.status === 'closed') {
          transaction.rollback('cancelled')
          await saveWorkers(settings, state)
          throw new Error(signal?.aborted ? 'caller cancelled before dispatch' : 'that worker was closed before dispatch')
        }
        const waitSignal = signal === undefined ? waitController.signal : AbortSignal.any([signal, waitController.signal])
        finished = waitForTurnEnd(ctx, targetId, waitAfter, seconds * 1000, waitSignal, state)
        try {
          admissionAttempted = true
          const promptSignal = signal === undefined ? AbortSignal.timeout(30000) : AbortSignal.any([signal, AbortSignal.timeout(30000)])
          accepted = await service.prompt(
            { sessionId: targetId, requestId: transaction.operation.requestId, mode: deliveryMode, content: [{ type: 'text', text: withAssumptionPolicy(settings, prompt) }] },
            promptSignal,
          )
        } catch (error) { throw await transaction.unknown(error) }
        transaction.accepted(accepted)
        if (accepted?.accepted === false) waitController.abort()
        await saveWorkers(settings, state)
      } catch (error) {
        waitController.abort()
        throw error
      } finally {
        release()
        if (created && !admissionAttempted) await archiveUnused(ctx, targetId)
        if (tree && !state.workers.has(record.taskName)) await inspectTree(tree, { action: 'cleanup', confirm: true }).catch(() => {})
      }
      let end = await finished
      if (end?.question) end = undefined
      if (end?.approval) end = undefined
      const answerFrom = deliveryMode === 'steer' ? firstDeliveredMessageSeq(ctx, targetId, before) : before
      const op = transaction.operation
      if (accepted?.accepted === true) {
        refresh(ctx, state, settings, op, end && { seq: end.seq, data: end })
        if (op.endedAt) await saveWorkers(settings, state)
      }
      const asked = !op.endedAt && !op.queued ? pendingQuestion(ctx, targetId, state) : undefined
      const pendingApproval = !op.endedAt && record.status === 'open' ? pendingApprovalFor(state, targetId) : undefined
      const nextRoute = fallbackFor(op)
      const timeLeft = seconds - (Date.now() - started) / 1000
      if (nextRoute && !signal?.aborted && timeLeft >= 1 && record.operationId === op.operationId &&
          record.status === 'open' && sessions()?.get?.(targetId)?.seq === op.endCursor) {
        const next = await api.task({ prompt, sessionId: targetId, type, reasoningEffort, retry: nextRoute, budget, signal, timeoutSeconds: timeLeft })
        return { ...next, created, ...(placed && { workspace: placed }), durationMs: Date.now() - started }
      }
      const collected = accepted?.accepted !== true || op.queued ? { text: '', truncated: false } : op.endedAt ? op : finalAnswer(ctx, targetId, answerFrom, settings)
      const status = accepted?.accepted === false ? 'not-accepted' : pendingApproval ? 'waiting_approval' : asked && !op.endedAt ? 'waiting' : !op.endedAt ? (signal?.aborted ? 'cancelled' : 'timeout')
        : op.status === 'completed' ? 'completed' : 'turn-' + op.status
      const report = operationReport(op)
      if (op.endedAt && op.worktree && !op.worktree.removed) {
        const { changes, changesWarning } = await api.status({ operationId: op.operationId })
        Object.assign(report, { changes, changesWarning })
      }
      return {
        sessionId: targetId, created, status,
        ...(permissionResult?.applied === undefined ? {} : { permission: permissionResult.applied }),
        ...(status === 'waiting_approval' ? {
          running: true, pendingApproval, pendingApprovals: pendingApprovals(state, targetId),
          next: 'An approval is pending for this worker. Call dsh_decide_approval with the pendingApproval.id (decision "allow-once" or "reject"), then call dsh_wait to continue.',
        } : status === 'waiting' ? {
          running: true, pendingQuestion: asked,
          ...(pendingApproval === undefined ? {} : { pendingApproval, pendingApprovals: pendingApprovals(state, targetId) }),
          next: 'Use dsh_answer then dsh_wait.',
        } : status === 'timeout' ? {
          running: true,
          next: `the worker is still running; do not end the turn. Call dsh_wait({targets:["${targetId}"],timeoutMs:${String(MAX_BLOCKING_SECONDS * 1000)}}) and repeat until it is not "running".`,
        } : status === 'cancelled' ? {
          ...(ctx.get('agents')?.get?.(targetId)?.status === 'running' ? { running: true } : {}),
          next: 'waiting was cancelled; the worker may continue. Check it with dsh_wait before retrying.',
        } : {}),
        ...report,
        ...(placed === undefined ? {} : { workspace: placed }),
        mode: deliveryMode, text: collected.text, truncated: collected.truncated, turns: lastTurn(ctx, targetId),
        accepted: accepted?.accepted === true, durationMs: Date.now() - started, ...warning(),
      }
    },

    async wait({ targets, timeoutMs, signal }) {
      const budget = Math.min(
        MAX_BLOCKING_SECONDS * 1000,
        Math.max(1000, Number.isFinite(timeoutMs) ? timeoutMs : (settings.waitTimeoutMs ?? 240000)),
      )
      const started = Date.now()
      const reports = {}
      for (;;) {
        if (signal?.aborted === true) throw new Error('cancelled by the caller')
        const status = {}
        const ids = []
        const pending = new Map()
        let settled = false
        for (const target of targets) {
          const resolved = resolveWorker(state, target)
          const sessionId = resolved === undefined ? target : resolved.sessionId
          ids.push(sessionId)
          const pendingHere = pendingApprovals(state, sessionId)
          for (const approval of pendingHere) pending.set(approval.id, approval)
          let op = state.operations.get(resolved?.record?.operationId)
          if (op && refresh(ctx, state, settings, op)) await saveWorkers(settings, state)
          if (op && !op.endedAt && !op.queued && resolved.record?.status !== 'closed')
            attachQuestionAnswerer(state, ctx.get('agents')?.get?.(sessionId))
          while (pendingFallbacks.has(op)) {
            await pendingFallbacks.get(op)
            op = state.operations.get(resolved.record.operationId)
          }
          let value
          if (!resolved) value = 'not_found'
          else if (resolved.record?.status === 'closed') value = 'closed'
          else if (pendingHere.length > 0) value = 'waiting_approval'
          else if (op && !op.endedAt) value = !sessions()?.get?.(sessionId) ? 'offline' :
            ctx.get('agents')?.get?.(sessionId)?.status === 'running' ? 'running' : 'pending'
          else value = outcome(op) ?? resolved.record?.outcome ?? workerStatus(ctx, sessionId, state, settings)
          if (resolved && typeof value !== 'string') {
            await rememberOutcome(settings, state, sessionId, value)
            reports[target] = operationReport(op) ?? {}
            if (op?.worktree && !op.worktree.removed) {
              const { changes, changesWarning } = await api.status({ operationId: op.operationId })
              Object.assign(reports[target], { changes, changesWarning })
            }
          }
          status[target] = value
          /* `not_found`, `closed` and `offline` are final too: waiting cannot change them. */
          const final = value === 'not_found' || value === 'closed' || value === 'offline'
          if (typeof value !== 'string' || final) settled = true
        }
        const waitedMs = Date.now() - started
        const asked = askable(state, ctx, targets)
        const approvals = [...pending.values()]
        if (settled || asked !== undefined || approvals.length > 0) {
          const next = approvals.length > 0
            ? `Decide each pendingApproval with dsh_decide_approval ("allow-once" or "reject")${asked === undefined ? '' : ', answer pendingQuestion with dsh_answer'}, then call dsh_wait again.`
            : 'Answer with dsh_answer, then call dsh_wait.'
          return {
            status,
            timedOut: false,
            waitedMs,
            ...(asked === undefined ? {} : { pendingQuestion: asked, next: 'Answer with dsh_answer, then call dsh_wait.' }),
            ...(approvals.length === 0 ? {} : { pendingApprovals: approvals, pendingApproval: approvals[0], next }),
            ...(reports === undefined ? {} : { report: reports }),
          }
        }
        if (waitedMs >= budget) {
          const still = targets.filter((target) => status[target] === 'running' || status[target] === 'pending' || status[target] === 'waiting_approval')
          return {
            status,
            timedOut: true,
            waitedMs,
            ...(asked === undefined ? {} : { pendingQuestion: asked }),
            ...(approvals.length === 0 ? {} : { pendingApprovals: approvals, pendingApproval: approvals[0] }),
            ...(still.length === 0
              ? {}
              : {
                  running: true,
                  next:
                    approvals.length > 0
                      ? 'blocked on approval: call dsh_decide_approval for each pendingApproval, then dsh_wait again'
                      : asked === undefined
                      ? `still running: ${still.join(', ')}; call dsh_wait again with the same targets until none of them are "running"`
                      : `blocked on a question: answer it with dsh_answer, or call dsh_wait again`,
                }),
          }
        }
        await nextActivity(ctx, ids, budget - waitedMs, signal, state)
      }
    },

    async answer({ worker, sessionId, answers }) {
      const target = worker === undefined ? sessionId : (resolveWorker(state, worker)?.sessionId ?? worker)
      if (typeof target !== 'string' || target === '') throw new Error('name a worker or a sessionId')
      requireOwned(target)
      const op = questionOperation(state, target)
      if (!op || refresh(ctx, state, settings, op) || op.queued) throw new Error('No active Bridge question for this worker')
      const open = state.openQuestions?.get(target)
      if (open !== undefined) {
        /* The tool call is still blocked, so hand the batch straight to its waiter. */
        const ids = new Set(answers.map(a => a.id))
        if (answers.length !== open.questions.length || !open.questions.every(q => ids.has(q.id))) {
          throw new Error('Supply each question id exactly once')
        }
        open.settle({ answers })
        return { answered: true, callId: `open:${target}`, sessionId: target }
      }
      const asked = pendingQuestion(ctx, target, state)
      if (asked === undefined) throw new Error('that worker is not waiting on a question')
      const service = ctx.get('userQuestions')
      const agent = ctx.get('agents')?.get?.(target)
      if (service === undefined || service === null || agent === undefined) {
        throw new Error('the question service is unavailable')
      }
      const accepted = service.answer(agent, asked.callId, { answers })
      return { answered: accepted === true, callId: asked.callId, sessionId: target }
    },

    async dispatch({ sessionId, text, mode }) {
      checkBudget(state, settings)
      const service = controller()
      if (service === undefined || service === null) throw new Error('session controller is unavailable')
      protectWorkflow(resolveWorker(state, sessionId)?.record)
      const release = claimDispatch(sessionId)
      try {
        const existing = resolveWorker(state, sessionId)?.record
        const previous = existing === undefined ? undefined : { ...existing }
        const record = existing ?? newRecord(sessionId, '(default)')
        if (record.worktree?.removed) throw new Error('Worktree has been removed')
        if (needsSlot(record, settings)) assertCapacity(state, settings)
        takeDispatchSlot(state, settings)
        record.status = 'open'
        const before = Number(sessions()?.get?.(sessionId)?.seq ?? 0)
        const transaction = prepareDispatch(record, before, 'dispatch', mode, previous)
        await saveWorkers(settings, state)
        transaction.checkActive()
        if (record.status === 'closed') {
          transaction.rollback('cancelled')
          await saveWorkers(settings, state)
          throw new Error('that worker was closed before dispatch')
        }
        let result
        try {
          result = await service.prompt(
            { sessionId, requestId: transaction.operation.requestId, mode, content: [{ type: 'text', text }] },
            AbortSignal.timeout(30000),
          )
        } catch (error) { throw await transaction.unknown(error) }
        transaction.accepted(result)
        await saveWorkers(settings, state)
        return {
          accepted: result?.accepted === true, sessionId, mode, seqAtDispatch: before,
          ...operationReport(transaction.operation), ...warning(),
        }
      } finally { release() }
    },

    async readResult({ sessionId, sinceSeq, waitSeconds, signal }) {
      if (!state.dispatched.has(sessionId)) {
        throw new Error('refused: this bridge has not dispatched to that session')
      }
      sinceSeq = Math.max(Number.isFinite(sinceSeq) ? sinceSeq : 0, state.readFloor.get(sessionId) ?? state.baseline.get(sessionId) ?? 0)
      const requestedWait = waitSeconds === undefined ? settings.readWaitSeconds : waitSeconds
      const seconds = Number.isFinite(requestedWait) ? Math.max(0, requestedWait) : 0
      const budgetMs = Math.min(MAX_WAIT_SECONDS, seconds) * 1000
      const started = Date.now()
      for (;;) {
        const windows = []
        for (const op of state.operations.values()) {
          if (op.sessionId !== sessionId) continue
          if (!op.endedAt && refresh(ctx, state, settings, op)) await saveWorkers(settings, state)
          if (!op.queued && (Number.isFinite(op.seqEnd) || op.status === 'accepted'))
            windows.push([op.readFrom ?? op.seqStart, op.seqEnd ?? Infinity])
        }
        const snapshot = readOnce(ctx, sessionId, sinceSeq, settings, windows)
        const waitedMs = Date.now() - started
        if (snapshot.text !== '' || (!snapshot.running && Number(snapshot.lastSeq) > sinceSeq)) {
          return { ...snapshot, timedOut: false, waitedMs }
        }
        const remaining = budgetMs - waitedMs
        if (remaining <= 0) return { ...snapshot, timedOut: true, waitedMs }
        if (signal?.aborted === true) return { ...snapshot, timedOut: true, waitedMs, aborted: true }
        await nextActivity(ctx, [sessionId], remaining, signal, state)
      }
    },
  }
  return Object.assign(api, workflows(api, state, settings))
}
