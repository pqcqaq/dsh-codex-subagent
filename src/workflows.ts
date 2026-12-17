// @ts-nocheck
// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, posix, resolve, sep } from 'node:path'
import { PACKAGE_VERSION } from './constants.js'
import { saveWorkers } from './registry.js'
import { checkBudget, fallbackFor, preferences, validatePreferences } from './routing.js'
import { assignment, ORCHESTRATOR, PLANNER, replanPrompt, reviewPrompt } from './prompts.js'
import { requireString, sleep } from './utils.js'
import { parsePermission } from './permissions.js'
import { cancelApprovalsForSession } from './approvals.js'

const active = new Set(['running', 'dispatching', 'uncertain'])
const jobs = (flow) => [...flow.tasks, flow.control].filter(Boolean)
const running = (flow) => jobs(flow).filter((job) => active.has(job.status))
const final = new Set(['completed', 'failed', 'cancelled'])
const integer = (n, min, max) => {
  if (!Number.isInteger(n) || n < min || n > max) throw new Error('Expected an integer between ' + min + ' and ' + max)
  return n
}
function tasksFor(tasks, orchestrated, generated = false) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 24) throw new Error('Supply 1–24 tasks')
  const seen = new Set()
  const jobs = tasks.map((t) => {
    const name = requireString(t.name, 'name')
    if (!/^[a-z][a-z0-9_]{0,47}$/.test(name) || name.startsWith('bridge_') || seen.has(name))
      throw new Error('Duplicate or invalid task name: ' + name)
    seen.add(name)
    const dependsOn = t.dependsOn ?? []
    if (!Array.isArray(dependsOn)) throw new Error('Expected dependsOn array')
    if (t.files !== undefined && !Array.isArray(t.files)) throw new Error('Expected files array')
    if (!generated && t.isolation !== undefined && t.isolation !== 'worktree') throw new Error('Unsupported isolation')
    const files = t.files?.map((f) => {
      const path = posix.normalize(requireString(f, 'file').replaceAll('\\', '/')).replace(/\/$/, '')
      if (
        !path ||
        path === '..' ||
        path.startsWith('../') ||
        /^[a-z]:/i.test(path) ||
        path.includes('\0') ||
        posix.isAbsolute(path)
      )
        throw new Error('Expected relative file ownership')
      return path
    })
    if (orchestrated && !files) throw new Error('Declare files for each task, or [] for read-only work')
    if (generated && ['review', 'research'].includes(t.type) && files?.length)
      throw new Error('Review and research must be read-only')
    if (generated && !['coding', 'documentation', 'ui', 'review', 'research', 'complex'].includes(t.type ?? 'coding'))
      throw new Error('Unknown generated task type')
    return {
      name,
      dependsOn,
      files,
      message: requireString(t.message, 'message'),
      acceptance: orchestrated ? requireString(t.acceptance, 'acceptance') : (t.acceptance ?? 'Report verification'),
      type: t.type ?? (orchestrated ? 'coding' : undefined),
      status: 'queued',
      attempts: 0,
      ...(generated ? {} : { model: t.model, reasoningEffort: t.reasoningEffort, isolation: t.isolation }),
      ...(generated || t.permission === undefined ? {} : { permission: parsePermission(t.permission, 'permission') }),
    }
  })
  const ready = new Set()
  for (let i = 0; i < jobs.length; ++i) {
    for (const job of jobs) if (job.dependsOn.every((dep) => ready.has(dep))) ready.add(job.name)
  }
  if (ready.size !== jobs.length) throw new Error('Missing dependency or cycle')
  return jobs
}

// Keep aliases such as /var and /private/var equivalent even for a
// prospective subdirectory which an earlier task has yet to create.
async function canonicalRoot(cwd) {
  const suffix = []
  let dir = resolve(cwd)
  for (;;) {
    try {
      return resolve(await realpath(dir), ...suffix)
    } catch {
      if (dirname(dir) === dir) return resolve(cwd)
      suffix.unshift(basename(dir))
      dir = dirname(dir)
    }
  }
}

function overlaps(owner, a, flow, b) {
  if (!a.files?.length || !b.files?.length) return false
  const path = (run, file) => {
    const absolute = resolve(run.leaseRoot ?? run.cwd ?? '.', file)
    return ['darwin', 'win32'].includes(process.platform) ? absolute.toLowerCase() : absolute
  }
  const paths = b.files.map((f) => path(flow, f))
  return a.files.some((f) => {
    const x = path(owner, f)
    return paths.some((y) => x === y || x.startsWith(y + sep) || y.startsWith(x + sep))
  })
}
function parseReport(text) {
  const value = JSON.parse(
    text
      .trim()
      .replace(/^\x60\x60\x60(?:json)?\s*/i, '')
      .replace(/\s*\x60\x60\x60$/, ''),
  )
  if (value.blocked) throw new Error(String(value.blocked))
  return value
}
function costs(flow) {
  const unpriced = flow.unpriced ?? 0
  return {
    spent: unpriced ? null : (flow.spent ?? 0),
    ...(unpriced && flow.spent ? { pricedSubtotal: flow.spent } : {}),
    unpriced,
  }
}

function preview(text, operationId, limited) {
  if (text == null) return {}
  if (text.length <= 1500 && !limited) return { text }
  return {
    text: text.slice(0, 1500),
    truncated: true,
    retainedChars: text.length,
    ...(limited && { retentionLimitReached: true }),
    result: { tool: 'dsh_result', arguments: { operationId } },
  }
}

function summary(flow) {
  const { id: workflowId, status, goal, error, tasks, stage, review, revisions, control, cwd } = flow
  const pendingApprovals = jobs(flow).flatMap((job) => (job.pendingApproval ? [job.pendingApproval] : []))
  return {
    workflowId,
    status,
    stage,
    goal,
    cwd,
    error,
    ...(flow.permission === undefined ? {} : { permission: flow.permission }),
    ...(pendingApprovals.length ? { pendingApprovals } : {}),
    review,
    revisions,
    reviews: flow.reviews ?? [],
    canResume:
      !flow.budgetExceeded &&
      !running(flow).some((j) => j.status === 'uncertain') &&
      (status === 'paused' ||
        (status === 'blocked' &&
          (flow.waitingReceipt || jobs(flow).some((j) => j.status === 'blocked' && !j.operationId)))),
    ...costs(flow),
    budget: flow.budget,
    currency: flow.currency,
    budgetExceeded: flow.budgetExceeded,
    control: control && {
      worker: control.worker,
      model: control.modelUsed,
      skippedModels: control.skippedModels,
      toolScope: control.toolScope,
      checks: control.checks,
      history: control.history,
      operationId: control.operationId,
      pendingQuestion: control.pendingQuestion,
      pendingApproval: control.pendingApproval,
      status: control.status,
      error: control.error,
    },
    tasks: tasks.map(
      ({
        name,
        type,
        worker,
        status,
        operationId,
        text,
        error,
        worktree,
        pendingQuestion,
        pendingApproval,
        permission,
        attempts,
        modelUsed,
        skippedModels,
        toolScope,
        limited,
        checks,
        changes,
        changesWarning,
        history,
        files,
        dependsOn,
        acceptance,
      }) => ({
        name,
        type,
        files,
        dependsOn,
        acceptance,
        worker,
        status,
        operationId,
        ...preview(text, operationId, limited),
        skippedModels,
        toolScope,
        error,
        worktree,
        pendingQuestion,
        pendingApproval,
        permission,
        attempts,
        model: modelUsed,
        checks,
        changes,
        changesWarning,
        history,
      }),
    ),
    ...(pendingApprovals.length
      ? { next: 'Approval is pending for this workflow. Call dsh_approvals, resolve each request with dsh_decide_approval, then call dsh_workflow status or dsh_wait again.' }
      : status === 'awaiting_review'
      ? {
          next: 'Check the actual files and observed checks. Model summaries are unverified. For truncated reports use dsh_result with operationId. Accept with evidence or revise.',
        }
      : {}),
  }
}

export function workflows(api, state, settings) {
  const runners = new Map()
  const persist = () => saveWorkers(settings, state)
  const leased = (flow, job) =>
    [...state.workflows.values()].some((other) =>
      running(other).some((activeJob) => overlaps(other, activeJob, flow, job)),
    )
  // A budgeted workflow admits one operation at a time. The next dispatch
  // uses the remaining amount after all earlier usage has been accounted.
  const full = (flow) => running(flow).length >= (flow.budget == null ? flow.concurrency : 1)
  const recordReview = (flow, role, verdict, feedback, task, op) => {
    ;(flow.reviews ??= []).push({
      at: Date.now(),
      role,
      verdict,
      feedback,
      task,
      operationId: op,
      revision: flow.revisions,
    })
  }
  function checkCapacity(flow) {
    if (flow.autoClose) return
    const reserve = flow.orchestrated && (flow.planner !== 'caller' || flow.independentReview) ? 1 : 0
    if (flow.tasks.length + reserve > settings.maxWorkers) {
      throw new Error(
        'Plan exceeds available worker slots including review. Enable autoClose or reduce the number of tasks.',
      )
    }
  }
  const close = async (flow, job) => {
    if ((flow.autoClose || job === flow.control) && job.worker && state.workers.get(job.worker)?.status === 'open')
      await api.close({ worker: job.worker })
  }

  async function launch(flow, job, prompt, options = {}) {
    const retry = !!job.worker && !!job.operationId
    const previousId = job.operationId
    job.error = undefined
    job.worker ??= 'run_' + flow.id.slice(0, 12) + '_' + job.name
    job.status = 'dispatching'
    job.attempts++
    await persist()
    if (flow.status !== 'running' || state.disposed) {
      job.status = 'queued'
      return
    }
    try {
      const route = { model: job.model, reasoningEffort: job.reasoningEffort, type: job.type, ...options }
      const permission = job.permission ?? flow.permission
      const input = { ...route, message: prompt, workflowId: flow.id, ...(permission === undefined ? {} : { permission }) }
      // Keep the original session and selected model on revision unless explicitly escalated.
      const result = retry
        ? await api.followup({
            ...input,
            worker: job.worker,
            type: job.retry ? job.type : job.escalated ? 'complex' : undefined,
            retry: job.retry,
            model: undefined,
          })
        : await api.spawn({
            ...input,
            taskName: job.worker,
            cwd: flow.cwd,
            workspace: flow.workspace,
            isolation: job.isolation ?? (job !== flow.control ? flow.isolation : undefined),
            forkTurns: 'none',
          })
      if (!result.accepted) throw new Error('Dispatch refused')
      delete job.retry
      Object.assign(job, {
        operationId: result.operationId,
        worktree: result.worktree,
        modelUsed: result.model ?? job.modelUsed,
        status: 'running',
      })
    } catch (error) {
      job.error = error.message
      const worker = state.workers.get(job.worker)
      if (worker?.operationId && worker.operationId !== previousId) {
        Object.assign(job, { operationId: worker.operationId, worktree: worker.worktree, status: 'uncertain' })
        delete job.retry
      } else if (/^rate limit:|^global worker limit/.test(error.message)) {
        job.attempts--
        job.status = 'queued'
        job.retryAt = Date.now() + Number(error.message.match(/retry in (\d+)s/)?.[1] ?? 2) * 1000
      } else {
        job.status = 'blocked'
        job.operationId = state.workers.get(job.worker)?.operationId ?? job.operationId
      }
    }
    await persist()
  }

  async function collect(flow, job) {
    if (!['running', 'uncertain'].includes(job.status) || !job.operationId) return
    const result = await api.result({ operationId: job.operationId })
    if (job.operationId !== result.operationId || !['running', 'uncertain'].includes(job.status)) return
    job.pendingQuestion = result.pendingQuestion
    job.pendingApproval = result.pendingApproval
    if (!result.endedAt) {
      if (['unknown', 'offline'].includes(result.status)) job.status = 'uncertain'
      return
    }
    delete job.pendingApproval
    const op = state.operations.get(job.operationId)
    const retry = fallbackFor(op)
    ;(job.history ??= []).push({
      operationId: job.operationId,
      model: result.model,
      status: result.status,
      errorCode: result.errorCode,
      skippedModels: result.skippedModels,
      cost: result.estimatedCost,
      endedAt: result.endedAt,
    })
    Object.assign(job, {
      text: result.text,
      limited: result.truncated,
      skippedModels: result.skippedModels,
      toolScope: result.toolScope,
      modelUsed: result.model,
      worktree: result.worktree,
      checks: result.checks,
      changes: result.changes,
      changesWarning: result.changesWarning,
      error: undefined,
    })
    if (result.budgetExceeded) {
      job.status = 'blocked'
      job.error = flow.unpriced ? 'Usage missing for a budgeted workflow' : 'Spending limit reached'
    } else if (flow.orchestrated && result.status === 'completed' && result.failedChecks) {
      job.status = 'blocked'
      job.error = 'Observed check failed. Verify the failing command and revise before accepting.'
    } else if (result.status === 'completed' && !/^BLOCKED:/i.test(result.text.trim())) job.status = 'completed'
    else if (
      ['blocked', 'unknown', 'interrupted', 'forked'].includes(result.status) ||
      /^BLOCKED:/i.test(result.text.trim())
    ) {
      job.status = 'blocked'
      job.error = result.status === 'completed' ? result.text.slice(0, 600) : result.status
    } else if (result.status === 'aborted') job.status = 'cancelled'
    else if (retry && flow.status !== 'cancelling') {
      job.retry = retry
      job.status = 'queued'
    } else if (
      flow.status !== 'cancelling' &&
      (job.failures ?? 0) < flow.retries &&
      !op.wasUncertain &&
      !op.cancelRequested
    ) {
      job.failures = (job.failures ?? 0) + 1
      job.status = 'queued'
      job.correction = 'Previous attempt ended with ' + result.status + '. Inspect existing changes before retrying.'
    } else {
      job.status = 'failed'
      job.error = result.errorCode ?? result.status
    }
    await close(flow, job)
    await persist()
  }

  function mayEscalate(flow) {
    return (
      flow.escalate && flow.revisions === flow.maxRevisions && !!preferences(state, settings, flow.cwd).routes.complex
    )
  }

  function revise(flow, name, feedback, role = 'caller') {
    const task = flow.tasks.find((t) => t.name === name)
    if (flow.budgetExceeded) throw new Error('Workflow budget reached')
    if (
      !task ||
      !['completed', 'blocked', 'failed'].includes(task.status) ||
      !state.operations.get(task.operationId)?.endedAt ||
      running(flow).length
    )
      throw new Error('Revision needs a settled task and no unconfirmed workers')
    const correction = requireString(feedback, 'feedback')
    if (flow.revisions >= flow.maxRevisions) {
      if (!mayEscalate(flow)) {
        if (role !== 'caller') recordReview(flow, role, 'revise', correction, name, flow.control?.operationId)
        throw new Error('Revision limit reached')
      }
      task.escalated = true
    }
    recordReview(flow, role, 'revise', correction, name, flow.control?.operationId)
    flow.revisions++
    const dirty = new Set([task.name])
    for (let size = 0; size !== dirty.size;) {
      size = dirty.size
      for (const job of flow.tasks) if (job.dependsOn.some((dep) => dirty.has(dep))) dirty.add(job.name)
    }
    for (const job of flow.tasks) {
      if (!dirty.has(job.name)) continue
      Object.assign(job, {
        status: 'queued',
        error: undefined,
        text: undefined,
        limited: undefined,
        skippedModels: undefined,
        toolScope: undefined,
        changes: undefined,
        checks: undefined,
        changesWarning: undefined,
        retry: undefined,
        retryAt: undefined,
        failures: 0,
        pendingQuestion: undefined,
        correction:
          job === task
            ? correction
            : 'Dependency ' + task.name + ' was revised. Recheck all acceptance criteria against the new results.',
      })
    }
    Object.assign(flow, {
      stage: 'execute',
      status: 'running',
      control: undefined,
      error: undefined,
      review: undefined,
      blocker: undefined,
    })
  }

  async function control(flow) {
    const replan = flow.stage === 'replan'
    const plan = flow.stage === 'plan'
    const independent = flow.stage === 'independent'
    if (!flow.control) {
      const role = independent ? { type: 'review' } : flow.planner
      const choice =
        typeof role === 'string'
          ? { model: role }
          : { model: role.model, reasoningEffort: role.reasoningEffort, type: role.type }
      flow.control = { name: 'bridge_' + flow.stage + '_' + flow.revisions, status: 'queued', attempts: 0, ...choice }
    }
    const job = flow.control
    if (job.status === 'queued' && !(job.retryAt > Date.now())) {
      if (full(flow)) return
      await launch(
        flow,
        job,
        plan ? PLANNER + '\nGoal: ' + flow.goal : replan ? replanPrompt(flow) : reviewPrompt(flow),
      )
    }
    await collect(flow, job)
    if (job.status === 'uncertain') return blockUncertain(flow)
    if (active.has(job.status) || job.status === 'queued' || flow.status !== 'running') return
    if (job.status !== 'completed') throw new Error(job.error ?? 'Planner interrupted')
    return finishControl(flow)
  }

  async function finishControl(flow) {
    const job = flow.control
    const { stage } = flow
    const plan = stage === 'plan'
    const replan = stage === 'replan'
    const independent = stage === 'independent'
    const value = parseReport(job.text)
    if (plan) {
      flow.tasks = tasksFor(value.tasks, true, true)
      checkCapacity(flow)
      flow.stage = 'execute'
      flow.control = undefined
    } else if (replan) {
      if (value.task !== flow.blocker) throw new Error('Replan must preserve the blocked task and its ownership')
      revise(flow, value.task, value.reason, 'replan')
    } else if (value.accept === true) {
      flow.review = requireString(value.evidence, 'review evidence')
      recordReview(flow, flow.stage, 'accept', flow.review, undefined, job.operationId)
      if (independent && flow.planner !== 'caller') {
        flow.stage = 'review'
        flow.control = undefined
      } else flow.status = flow.planner === 'caller' ? 'awaiting_review' : 'completed'
    } else if (value.accept === false && independent) {
      flow.review = requireString(value.reason, 'review feedback')
      recordReview(flow, flow.stage, 'revise', flow.review, value.task, job.operationId)
      if (flow.planner === 'caller') flow.status = 'awaiting_review'
      else {
        flow.stage = 'review'
        flow.control = undefined
      }
    } else if (value.accept === false) revise(flow, value.task, value.reason, 'review')
    else throw new Error('Review did not include a verdict')
    await persist()
  }

  async function blockUncertain(flow) {
    if (flow.status !== 'running') return
    flow.status = 'blocked'
    flow.waitingReceipt = true
    flow.error = 'Waiting for an uncertain dispatch. Check results and resume after confirmation.'
    await persist()
  }

  // Paused workflows never dispatch. Continue collecting their receipts so a
  // late completion releases its file ownership and (when configured) slot.
  const reconciling = new Map()
  async function reconcile(flow) {
    if (!['paused', 'blocked', 'cancelling'].includes(flow.status) || runners.has(flow.id)) return
    if (reconciling.has(flow.id)) return reconciling.get(flow.id)
    const settle = async () => {
      for (const job of jobs(flow)) {
        const latest = state.workers.get(job.worker)?.operationId
        if (job.status === 'dispatching' && latest && latest !== job.operationId) {
          job.operationId = latest
          job.status = 'uncertain'
        }
        if (job.status === 'blocked' && job.operationId && !state.operations.get(job.operationId)?.endedAt) {
          job.status = 'uncertain'
          flow.waitingReceipt = true
        }
        if (job.status === 'dispatching' && !latest && !state.reserved?.has(job.worker)) {
          // No intent was journaled before shutdown. prompt() was never reached.
          job.status = 'queued'
        }
        if (job.operationId && state.operations.has(job.operationId)) await collect(flow, job)
        if (flow.status === 'cancelling' && job.status === 'queued') job.status = 'cancelled'
      }
      if (flow.waitingReceipt && !running(flow).some((j) => j.status === 'uncertain') && flow.error) {
        flow.error = undefined
        await persist()
      }
      // Only finalize verified receipts. Never dispatch, replan, revise or
      // manufacture a caller verdict while recovering a paused workflow.
      if (flow.status === 'paused' && !flow.budgetExceeded && !flow.waitingReceipt &&
          flow.tasks.length && flow.tasks.every(j => j.status === 'completed' &&
            state.operations.get(j.operationId)?.status === 'completed' && state.operations.get(j.operationId).endedAt)) {
        if (flow.stage === 'execute' && !flow.control &&
            (!flow.orchestrated || (flow.planner === 'caller' && !flow.independentReview))) {
          flow.status = flow.orchestrated ? 'awaiting_review' : 'completed'
          await persist()
        } else if (((flow.stage === 'independent' && flow.planner === 'caller') || flow.stage === 'review') &&
            flow.control?.status === 'completed' && state.operations.get(flow.control.operationId)?.endedAt) {
          try {
            // A negative planner verdict would start a new revision. Keep that
            // paused for explicit resume, even if the review receipt is complete.
            if (flow.stage !== 'review' || parseReport(flow.control.text).accept === true) await finishControl(flow)
          } catch (error) {
            flow.status = 'blocked'
            flow.error = error.message
            await persist()
          }
        }
      }
      if (flow.status === 'cancelling' && !running(flow).length) {
        flow.status = 'cancelled'
        await persist()
      }
    }
    const promise = settle().finally(() => reconciling.delete(flow.id))
    reconciling.set(flow.id, promise)
    return promise
  }
  state.reconcile = async () => {
    if (state.disposed) return
    for (const flow of state.workflows.values()) {
      if (
        flow.status === 'cancelling' ||
        flow.status === 'paused' ||
        running(flow).length ||
        (flow.status === 'blocked' &&
          jobs(flow).some(
            (j) => j.status === 'blocked' && j.operationId && !state.operations.get(j.operationId)?.endedAt,
          ))
      )
        await reconcile(flow)
    }
  }

  async function tick(flow) {
    await state.reconcile()
    if (flow.status !== 'running' || state.disposed) return
    if (flow.stage !== 'execute') return control(flow)
    for (const job of flow.tasks) await collect(flow, job)
    if (flow.status !== 'running' || state.disposed) return
    if (flow.budgetExceeded)
      throw new Error(flow.unpriced ? 'Missing usage for a budgeted task' : 'Workflow budget reached')
    if (flow.tasks.some((t) => t.status === 'uncertain')) return blockUncertain(flow)
    const queued = flow.tasks.filter((t) => t.status === 'queued')
    const starts = []
    for (const job of queued) {
      if (full(flow)) break
      if (job.retryAt > Date.now() || leased(flow, job)) continue
      const deps = job.dependsOn.map((name) => flow.tasks.find((t) => t.name === name))
      if (deps.some((d) => d.status !== 'completed')) continue
      job.error = undefined
      const prompt = flow.orchestrated || deps.length || job.files ? assignment(flow, job) : job.message
      starts.push(launch(flow, job, prompt))
    }
    await Promise.all(starts)
    if (flow.tasks.some((t) => t.status === 'uncertain')) return blockUncertain(flow)
    if (running(flow).length || flow.status !== 'running') return
    if (
      flow.tasks.some(
        (t) =>
          t.status === 'queued' &&
          t.dependsOn.every((name) => flow.tasks.find((d) => d.name === name).status === 'completed'),
      )
    )
      return
    if (flow.tasks.some((t) => t.status !== 'completed')) {
      const blocker = flow.tasks.find((t) => t.status === 'blocked' && /^BLOCKED:/i.test(t.text?.trim() ?? ''))
      if (
        blocker &&
        flow.orchestrated &&
        flow.planner !== 'caller' &&
        (flow.revisions < flow.maxRevisions || mayEscalate(flow))
      ) {
        flow.blocker = blocker.name
        flow.stage = 'replan'
        flow.control = undefined
      } else
        flow.status = flow.tasks.some((t) => t.status === 'blocked' || t.status === 'queued') ? 'blocked' : 'failed'
    } else if (!flow.orchestrated) flow.status = 'completed'
    else if (flow.planner === 'caller' && !flow.independentReview) flow.status = 'awaiting_review'
    else flow.stage = flow.independentReview ? 'independent' : 'review'
    await persist()
  }

  function start(flow) {
    if (runners.has(flow.id)) return
    const run = async () => {
      try {
        while (flow.status === 'running' && !state.disposed) {
          await tick(flow)
          if (flow.status === 'running') await sleep(350)
        }
      } catch (error) {
        if (flow.status !== 'running') return
        flow.status = 'blocked'
        flow.error = error.message
        if (flow.control)
          recordReview(flow, flow.stage, 'blocked', error.message, flow.blocker, flow.control.operationId)
        await persist()
      } finally {
        runners.delete(flow.id)
      }
    }
    runners.set(flow.id, run())
  }

  async function wait(flow, { timeoutMs = 0, waitFor = 'all', signal }) {
    const until = Date.now() + Math.min(240000, timeoutMs)
    while (!signal?.aborted && flow.status === 'running' && Date.now() < until) {
      if (flow.control?.pendingQuestion || flow.tasks.some((t) => t.pendingQuestion)) break
      if (flow.control?.pendingApproval || flow.tasks.some((t) => t.pendingApproval)) break
      if (waitFor === 'any' && flow.tasks.some((t) => final.has(t.status) || t.status === 'blocked')) break
      if (waitFor === 'first_success' && flow.tasks.some((t) => t.status === 'completed')) break
      await sleep(100)
    }
    return summary(flow)
  }

  async function submit(args, orchestrated) {
    const { tasks, goal } = args
    checkBudget(state, settings, args.budget)
    const cwd = args.cwd && isAbsolute(args.cwd) ? resolve(args.cwd) : args.cwd
    const profile = preferences(state, settings, cwd)
    const planner = args.planner ?? profile.planner
    requireString(typeof planner === 'string' ? planner : planner?.model, 'planner model')
    if (args.isolation && args.isolation !== 'worktree') throw new Error('Unsupported isolation')
    if (args.waitFor && !['all', 'any', 'first_success'].includes(args.waitFor))
      throw new Error('Unsupported wait mode')
    const permission = args.permission === undefined ? undefined : parsePermission(args.permission, 'permission')
    if (orchestrated) {
      if (profile.mode === 'off') throw new Error('Orchestration is disabled for this project')
      requireString(goal, 'goal')
      if (!isAbsolute(cwd ?? '')) throw new Error('Supply an absolute project directory')
      if (!tasks && planner === 'caller')
        return { status: 'plan_required', instructions: ORCHESTRATOR, format: PLANNER, profile }
    }
    const flow = {
      id: randomUUID(),
      createdAt: Date.now(),
      cwd,
      leaseRoot: cwd ? await canonicalRoot(cwd) : undefined,
      goal: goal ?? 'Batch',
      planner,
      orchestrated,
      tasks: tasks ? tasksFor(tasks, orchestrated) : orchestrated ? [] : tasksFor([], false),
      concurrency: integer(args.concurrency ?? profile.concurrency, 1, 32),
      retries: integer(args.retries ?? 0, 0, 2),
      revisions: 0,
      maxRevisions: integer(args.maxRevisions ?? profile.maxRevisions, 0, 5),
      independentReview: args.independentReview ?? profile.independentReview,
      compactTools: orchestrated && (args.compactTools ?? profile.compactTools) !== false,
      escalate: profile.escalate === true,
      stage: tasks ? 'execute' : 'plan',
      status: 'running',
      budget: args.budget,
      spent: 0,
      currency: settings.currency ?? 'USD',
      ...(permission === undefined ? {} : { permission }),
      reviews: [],
      autoClose: args.autoClose !== false,
      isolation: args.isolation,
      workspace: args.workspace ?? false,
    }
    if (!orchestrated && profile.executor) {
      for (const job of flow.tasks) job.type ??= 'coding'
    }
    checkCapacity(flow)
    state.workflows.set(flow.id, flow)
    await persist()
    start(flow)
    return wait(flow, { timeoutMs: orchestrated ? 0 : 240000, ...args })
  }

  return {
    policy({ cwd, hook } = {}) {
      const profile = preferences(state, settings, cwd)
      if (hook !== undefined) {
        if (!['UserPromptSubmit', 'PreToolUse'].includes(hook)) throw new Error('Unknown Codex event')
        if (hook === 'UserPromptSubmit') state.lastCodexHookAt = Date.now()
        return { mode: profile.mode, configured: !!profile.executor || Object.keys(profile.routes).length > 0 }
      }
      return {
        bridgeVersion: PACKAGE_VERSION,
        instructions: profile.mode === 'off' ? 'Orchestration is disabled for this project.' : ORCHESTRATOR,
        profile,
      }
    },
    async configure({ cwd, profile }) {
      if (cwd && !isAbsolute(cwd)) throw new Error('Expected an absolute project directory')
      state.preferences ??= {}
      state.preferences[cwd ? resolve(cwd) : '*'] = validatePreferences(profile)
      await persist()
      if (state.persistenceError) throw new Error(state.persistenceError)
      return preferences(state, settings, cwd)
    },
    batch: (args) => submit(args, false),
    orchestrate: (args) => submit(args, true),
    async workflow(args) {
      if (!args.workflowId && args.action && args.action !== 'status') throw new Error('workflowId required')
      await state.reconcile()
      if (!args.workflowId)
        return [...state.workflows.values()].reverse().map((f) => ({
          workflowId: f.id,
          goal: f.goal.slice(0, 120),
          status: f.status,
          stage: f.stage,
          ...costs(f),
          budget: f.budget,
          currency: f.currency,
          budgetExceeded: f.budgetExceeded,
          createdAt: f.createdAt,
        }))
      const flow = state.workflows.get(args.workflowId)
      if (!flow) throw new Error('Unknown workflow')
      const action = args.action ?? 'status'
      if (action !== 'status' && flow.status !== 'running') await runners.get(flow.id)
      if (action === 'cancel' && flow.status === 'cancelled') return summary(flow)
      if (action === 'accept') {
        if (flow.status !== 'awaiting_review') throw new Error('Workflow is not ready for acceptance')
        flow.review = requireString(args.feedback, 'verification evidence')
        recordReview(flow, 'caller', 'accept', flow.review)
        flow.status = 'completed'
      } else if (action === 'revise') {
        if (!['awaiting_review', 'blocked', 'failed'].includes(flow.status))
          throw new Error('Workflow is not awaiting revision')
        revise(flow, args.task, args.feedback)
        start(flow)
      } else if (action === 'resume') {
        if (!['paused', 'blocked'].includes(flow.status)) throw new Error('Only paused or blocked runs may resume')
        if (flow.budgetExceeded) throw new Error('Workflow budget reached')
        if (running(flow).some((j) => j.status === 'uncertain'))
          throw new Error('Uncertain dispatch, wait for a confirmed outcome')
        if (flow.status === 'blocked' && !flow.waitingReceipt) {
          const blocked = [...flow.tasks, flow.control].filter((j) => j?.status === 'blocked')
          if (!blocked.length || blocked.some((job) => job.operationId || state.workers.has(job.worker))) {
            throw new Error('Inspect existing dispatches and revise settled work before resuming')
          }
          for (const job of blocked) Object.assign(job, { status: 'queued', error: undefined })
        }
        for (const job of [...flow.tasks, flow.control].filter(Boolean)) {
          if (job.status === 'dispatching') {
            const op = state.workers.get(job.worker)?.operationId
            if (!op || op === job.operationId) throw new Error('Uncertain dispatch, inspect worker before retrying')
            job.operationId = op
            job.status = 'running'
          }
        }
        flow.status = 'running'
        flow.error = undefined
        flow.waitingReceipt = false
        start(flow)
      } else if (action === 'cancel' && !final.has(flow.status)) {
        flow.status = 'cancelling'
        await persist()
        await runners.get(flow.id)
        for (const job of [...flow.tasks, flow.control].filter(Boolean)) {
          if (job.status === 'queued') job.status = 'cancelled'
          if (job.status === 'dispatching') {
            const latest = state.workers.get(job.worker)?.operationId
            if (!latest || latest === job.operationId) {
              job.error = 'Uncertain dispatch. Inspect the session before retrying.'
              continue
            }
            job.operationId = latest
            job.status = 'running'
          }
          if (!active.has(job.status)) continue
          try {
            const sessionId = state.workers.get(job.worker)?.sessionId ?? state.operations.get(job.operationId)?.sessionId
            if (sessionId) cancelApprovalsForSession(state, sessionId, 'workflow cancelled')
            await api.cancel({ operationId: job.operationId, timeoutMs: args.timeoutMs })
            await collect(flow, job)
          } catch (error) {
            job.error = error.message
          }
        }
        flow.status = [...flow.tasks, flow.control].some((j) => active.has(j?.status)) ? 'cancelling' : 'cancelled'
      } else if (action !== 'status') throw new Error('Unsupported workflow action')
      if (action !== 'status') await persist()
      return wait(flow, args)
    },
  }
}
