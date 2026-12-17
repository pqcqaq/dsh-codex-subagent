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
import type {
  BatchArgs,
  BridgeSettings,
  BridgeState,
  ObservedCheck,
  OperationRecord,
  OperationStatus,
  OrchestrationMode,
  PendingApproval,
  PendingQuestion,
  Preferences,
  RouteCandidateInput,
  RouteRetry,
  SelectedModel,
  SubmitResult,
  TaskInput,
  ToolScope,
  Workflow,
  WorkflowAction,
  WorkflowArgs,
  WorkflowAttempt,
  WorkflowConfigureArgs,
  WorkflowControl,
  WorkflowControlSummary,
  WorkflowJob,
  WorkflowJobRef,
  WorkflowJobStatus,
  WorkflowListEntry,
  WorkflowPolicyArgs,
  WorkflowReview,
  WorkflowReviewRole,
  WorkflowStage,
  WorkflowSummary,
  WorkflowTask,
  WorkflowTaskSummary,
  WorkflowTaskType,
  WorkflowVerdict,
  WorktreeInspection,
  WorktreeInfo,
} from './types.js'

/* ------------------------------------------------------------------ */
/* Public contracts                                                    */
/* ------------------------------------------------------------------ */

/** Route fields shared by every dispatch the workflow engine performs. */
export interface WorkflowRouteOptions {
  model?: string
  reasoningEffort?: string
  type?: WorkflowTaskType | 'review'
}

/** Input accepted by `api.spawn` from a workflow. */
export interface WorkflowSpawnInput extends WorkflowRouteOptions {
  taskName: string
  message: string
  cwd?: string
  workspace?: string | boolean
  isolation?: 'worktree'
  forkTurns?: 'none'
  permission?: string
  workflowId?: string
}

/** Input accepted by `api.followup` from a workflow. */
export interface WorkflowFollowupInput extends WorkflowRouteOptions {
  worker: string
  message: string
  retry?: RouteRetry
  permission?: string
  workflowId?: string
}

/** Receipt returned by a workflow dispatch. */
export interface WorkflowDispatchResult {
  accepted: boolean
  operationId?: string
  worktree?: WorktreeInfo
  model?: SelectedModel
}

/**
 * The result view consumed by the workflow engine. It mirrors the fields of
 * `management.result` (a `ManagementReport` plus text) while tolerating a
 * status that is not yet recorded.
 */
export interface WorkflowResult {
  operationId: string
  status?: OperationStatus
  endedAt?: number
  text: string
  truncated?: boolean
  pendingQuestion?: PendingQuestion
  pendingApproval?: PendingApproval
  model?: SelectedModel
  errorCode?: string
  skippedModels?: string[]
  toolScope?: ToolScope
  worktree?: WorktreeInfo
  checks?: ObservedCheck[]
  failedChecks?: boolean
  changes?: WorktreeInspection
  changesWarning?: string
  estimatedCost?: number | null
  budgetExceeded?: boolean
}

/**
 * The subset of the bridge API the workflow engine calls. `BridgeApi`
 * (api.ts) satisfies it structurally; the engine needs nothing else.
 */
export interface WorkflowApi {
  spawn(input: WorkflowSpawnInput): Promise<WorkflowDispatchResult>
  followup(input: WorkflowFollowupInput): Promise<WorkflowDispatchResult>
  result(input: { operationId: string }): Promise<WorkflowResult>
  close(input: { worker: string }): Promise<object>
  cancel(input: { operationId?: string; timeoutMs?: number }): Promise<object>
}

/** Result of the lightweight policy query used by the Codex hook. */
export interface WorkflowPolicyResult {
  mode: OrchestrationMode
  configured: boolean
}

/** Result of the full policy query used by the model. */
export interface WorkflowPolicyReport {
  bridgeVersion: string
  instructions: string
  profile: Preferences
}

/** Workflow functions merged into the bridge API. */
export interface WorkflowTools {
  policy(args?: WorkflowPolicyArgs): WorkflowPolicyResult | WorkflowPolicyReport
  configure(args: WorkflowConfigureArgs): Promise<Preferences>
  batch(args: BatchArgs): Promise<WorkflowSummary | SubmitResult>
  orchestrate(args: BatchArgs): Promise<WorkflowSummary | SubmitResult>
  workflow(args: WorkflowArgs): Promise<WorkflowSummary | WorkflowListEntry[]>
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const ACTIVE_JOB_STATUSES: readonly WorkflowJobStatus[] = ['running', 'dispatching', 'uncertain']
const FINAL_JOB_STATUSES: readonly WorkflowJobStatus[] = ['completed', 'failed', 'cancelled']
const TASK_TYPES: readonly WorkflowTaskType[] = ['coding', 'documentation', 'ui', 'review', 'research', 'complex']

const active = (job: WorkflowJob): boolean => ACTIVE_JOB_STATUSES.includes(job.status)
const isActiveJob = (job: WorkflowJobRef): boolean => ACTIVE_JOB_STATUSES.includes(job.status)
const isGeneratedType = (value: string): value is WorkflowTaskType =>
  (TASK_TYPES as readonly string[]).includes(value)

/** Executor tasks plus the planner/reviewer control job when it exists. */
function jobs(flow: Workflow): WorkflowJobRef[] {
  return flow.control === undefined ? [...flow.tasks] : [...flow.tasks, flow.control]
}

function running(flow: Workflow): WorkflowJobRef[] {
  return jobs(flow).filter(isActiveJob)
}

function integer(n: number, min: number, max: number): number {
  if (!Number.isInteger(n) || n < min || n > max) throw new Error('Expected an integer between ' + min + ' and ' + max)
  return n
}

function tasksFor(tasks: TaskInput[] | undefined, orchestrated: boolean, generated = false): WorkflowTask[] {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 24) throw new Error('Supply 1–24 tasks')
  const seen = new Set<string>()
  const built = tasks.map((t): WorkflowTask => {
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
    if (generated && (t.type === 'review' || t.type === 'research') && files?.length)
      throw new Error('Review and research must be read-only')
    if (generated && t.type !== undefined && !isGeneratedType(t.type)) throw new Error('Unknown generated task type')
    const type: WorkflowTaskType | undefined = generated
      ? (t.type ?? 'coding')
      : (t.type ?? (orchestrated ? 'coding' : undefined))
    return {
      name,
      dependsOn,
      files,
      message: requireString(t.message, 'message'),
      acceptance: orchestrated ? requireString(t.acceptance, 'acceptance') : (t.acceptance ?? 'Report verification'),
      type,
      status: 'queued',
      attempts: 0,
      ...(generated ? {} : { model: t.model, reasoningEffort: t.reasoningEffort }),
      ...(generated || t.isolation !== 'worktree' ? {} : { isolation: t.isolation }),
      ...(generated || t.permission === undefined ? {} : { permission: parsePermission(t.permission, 'permission') }),
    }
  })
  const ready = new Set<string>()
  for (let i = 0; i < built.length; ++i) {
    for (const job of built) if (job.dependsOn.every((dep) => ready.has(dep))) ready.add(job.name)
  }
  if (ready.size !== built.length) throw new Error('Missing dependency or cycle')
  return built
}

// Keep aliases such as /var and /private/var equivalent even for a
// prospective subdirectory which an earlier task has yet to create.
async function canonicalRoot(cwd: string): Promise<string> {
  const suffix: string[] = []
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

/** A workflow or task that may own files. */
interface FileOwner {
  name: string
  files?: string[]
}

function overlaps(owner: Workflow, a: FileOwner, flow: Workflow, b: FileOwner): boolean {
  const aFiles = a.files ?? []
  const bFiles = b.files ?? []
  if (!aFiles.length || !bFiles.length) return false
  const path = (run: Workflow, file: string): string => {
    const absolute = resolve(run.leaseRoot ?? run.cwd ?? '.', file)
    return ['darwin', 'win32'].includes(process.platform) ? absolute.toLowerCase() : absolute
  }
  const paths = bFiles.map((f) => path(flow, f))
  return aFiles.some((f) => {
    const x = path(owner, f)
    return paths.some((y) => x === y || x.startsWith(y + sep) || y.startsWith(x + sep))
  })
}

/** Structured planner/reviewer reply as parsed from the model's report text. */
interface WorkflowReport {
  blocked?: string
  tasks?: TaskInput[]
  task?: string
  reason?: string
  accept?: boolean
  evidence?: string
}

function parseReport(text: string | undefined): WorkflowReport {
  if (text === undefined) throw new Error('Report is missing')
  const value: WorkflowReport = JSON.parse(
    text
      .trim()
      .replace(/^\x60\x60\x60(?:json)?\s*/i, '')
      .replace(/\s*\x60\x60\x60$/, ''),
  )
  if (value.blocked) throw new Error(String(value.blocked))
  return value
}

interface CostSummary {
  spent: number | null
  pricedSubtotal?: number
  unpriced: number
}

function costs(flow: Workflow): CostSummary {
  const unpriced = flow.unpriced ?? 0
  return {
    spent: unpriced ? null : (flow.spent ?? 0),
    ...(unpriced && flow.spent ? { pricedSubtotal: flow.spent } : {}),
    unpriced,
  }
}

type PreviewFields = Pick<
  WorkflowTaskSummary,
  'text' | 'truncated' | 'retainedChars' | 'retentionLimitReached' | 'result'
>

function preview(text: string | undefined, operationId: string | undefined, limited: boolean | undefined): PreviewFields {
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

function summary(flow: Workflow): WorkflowSummary {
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
          (flow.waitingReceipt === true || jobs(flow).some((j) => j.status === 'blocked' && !j.operationId)))),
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
      }): WorkflowTaskSummary => ({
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

/* ------------------------------------------------------------------ */
/* Engine                                                              */
/* ------------------------------------------------------------------ */

export function workflows(api: WorkflowApi, state: BridgeState, settings: BridgeSettings): WorkflowTools {
  const runners = new Map<string, Promise<void>>()
  const persist = (): Promise<void> => saveWorkers(settings, state)
  const leased = (flow: Workflow, job: WorkflowTask): boolean =>
    [...state.workflows.values()].some((other) =>
      running(other).some((activeJob) => overlaps(other, activeJob, flow, job)),
    )
  // A budgeted workflow admits one operation at a time. The next dispatch
  // uses the remaining amount after all earlier usage has been accounted.
  const full = (flow: Workflow): boolean =>
    running(flow).length >= (flow.budget == null ? flow.concurrency : 1)
  const recordReview = (
    flow: Workflow,
    role: WorkflowReviewRole,
    verdict: WorkflowVerdict,
    feedback: string,
    task?: string,
    op?: string,
  ): void => {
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
  function checkCapacity(flow: Workflow): void {
    if (flow.autoClose) return
    const reserve = flow.orchestrated && (flow.planner !== 'caller' || flow.independentReview) ? 1 : 0
    if (flow.tasks.length + reserve > settings.maxWorkers) {
      throw new Error(
        'Plan exceeds available worker slots including review. Enable autoClose or reduce the number of tasks.',
      )
    }
  }
  const close = async (flow: Workflow, job: WorkflowJobRef): Promise<void> => {
    if ((flow.autoClose || job === flow.control) && job.worker !== undefined) {
      const worker = job.worker
      if (state.workers.get(worker)?.status === 'open') await api.close({ worker })
    }
  }

  async function launch(
    flow: Workflow,
    job: WorkflowJobRef,
    prompt: string,
    options: WorkflowRouteOptions = {},
  ): Promise<void> {
    const retry = !!job.worker && !!job.operationId
    const previousId = job.operationId
    job.error = undefined
    const worker = (job.worker ??= 'run_' + flow.id.slice(0, 12) + '_' + job.name)
    job.status = 'dispatching'
    job.attempts++
    await persist()
    if (flow.status !== 'running' || state.disposed) {
      job.status = 'queued'
      return
    }
    try {
      const route: WorkflowRouteOptions = {
        model: job.model,
        reasoningEffort: job.reasoningEffort,
        type: job.type,
        ...options,
      }
      const permission = job.permission ?? flow.permission
      const input = { ...route, message: prompt, workflowId: flow.id, ...(permission === undefined ? {} : { permission }) }
      // Keep the original session and selected model on revision unless explicitly escalated.
      const result = retry
        ? await api.followup({
            ...input,
            worker,
            type: job.retry ? job.type : job.escalated ? 'complex' : undefined,
            retry: job.retry,
            model: undefined,
          })
        : await api.spawn({
            ...input,
            taskName: worker,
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
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error(String(caught))
      job.error = error.message
      const recorded = state.workers.get(worker)
      if (recorded?.operationId && recorded.operationId !== previousId) {
        Object.assign(job, { operationId: recorded.operationId, worktree: recorded.worktree, status: 'uncertain' })
        delete job.retry
      } else if (/^rate limit:|^global worker limit/.test(error.message)) {
        job.attempts--
        job.status = 'queued'
        job.retryAt = Date.now() + Number(error.message.match(/retry in (\d+)s/)?.[1] ?? 2) * 1000
      } else {
        job.status = 'blocked'
        job.operationId = state.workers.get(worker)?.operationId ?? job.operationId
      }
    }
    await persist()
  }

  async function collect(flow: Workflow, job: WorkflowJobRef): Promise<void> {
    if (!['running', 'uncertain'].includes(job.status) || job.operationId === undefined) return
    const operationId = job.operationId
    const result = await api.result({ operationId })
    if (job.operationId === undefined || job.operationId !== result.operationId || !['running', 'uncertain'].includes(job.status)) return
    const currentId = job.operationId
    job.pendingQuestion = result.pendingQuestion
    job.pendingApproval = result.pendingApproval
    if (!result.endedAt) {
      if (result.status !== undefined && ['unknown', 'offline'].includes(result.status)) job.status = 'uncertain'
      return
    }
    delete job.pendingApproval
    const op = state.operations.get(currentId)
    const retry = fallbackFor(op)
    ;(job.history ??= []).push({
      operationId: currentId,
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
      changes: result.changes !== undefined && 'files' in result.changes ? result.changes : undefined,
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
      ['blocked', 'unknown', 'interrupted', 'forked'].includes(result.status ?? '') ||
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
      !op?.wasUncertain &&
      !op?.cancelRequested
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

  function mayEscalate(flow: Workflow): boolean {
    return (
      flow.escalate && flow.revisions === flow.maxRevisions && !!preferences(state, settings, flow.cwd).routes.complex
    )
  }

  function revise(flow: Workflow, name: string | undefined, feedback: string | undefined, role: WorkflowReviewRole = 'caller'): void {
    const task = flow.tasks.find((t) => t.name === name)
    if (flow.budgetExceeded) throw new Error('Workflow budget reached')
    if (!task || !['completed', 'blocked', 'failed'].includes(task.status) || running(flow).length)
      throw new Error('Revision needs a settled task and no unconfirmed workers')
    if (task.operationId === undefined || state.operations.get(task.operationId)?.endedAt === undefined)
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

  async function control(flow: Workflow): Promise<void> {
    const replan = flow.stage === 'replan'
    const plan = flow.stage === 'plan'
    const independent = flow.stage === 'independent'
    if (!flow.control) {
      const role: RouteCandidateInput | { type: 'review' } = independent ? { type: 'review' } : flow.planner
      let choice: WorkflowRouteOptions
      if (typeof role === 'string') choice = { model: role }
      else if ('model' in role) choice = { model: role.model, reasoningEffort: role.reasoningEffort }
      else choice = { type: 'review' }
      flow.control = { name: 'bridge_' + flow.stage + '_' + flow.revisions, status: 'queued', attempts: 0, ...choice }
    }
    const job = flow.control
    if (job.status === 'queued' && !(job.retryAt !== undefined && job.retryAt > Date.now())) {
      if (full(flow)) return
      await launch(
        flow,
        job,
        plan ? PLANNER + '\nGoal: ' + flow.goal : replan ? replanPrompt(flow) : reviewPrompt(flow),
      )
    }
    await collect(flow, job)
    if (job.status === 'uncertain') return blockUncertain(flow)
    if (active(job) || job.status === 'queued' || flow.status !== 'running') return
    if (job.status !== 'completed') throw new Error(job.error ?? 'Planner interrupted')
    return finishControl(flow)
  }

  async function finishControl(flow: Workflow): Promise<void> {
    const job = flow.control
    if (job === undefined) throw new Error('Missing control job')
    const { stage } = flow
    const plan = stage === 'plan'
    const replan = stage === 'replan'
    const independent = stage === 'independent'
    const value = parseReport(job.text)
    if (plan) {
      flow.tasks = tasksFor(value.tasks ?? [], true, true)
      checkCapacity(flow)
      flow.stage = 'execute'
      flow.control = undefined
    } else if (replan) {
      if (value.task !== flow.blocker) throw new Error('Replan must preserve the blocked task and its ownership')
      revise(flow, value.task, value.reason, 'replan')
    } else if (value.accept === true) {
      const review = requireString(value.evidence, 'review evidence')
      flow.review = review
      recordReview(flow, flow.stage, 'accept', review, undefined, job.operationId)
      if (independent && flow.planner !== 'caller') {
        flow.stage = 'review'
        flow.control = undefined
      } else flow.status = flow.planner === 'caller' ? 'awaiting_review' : 'completed'
    } else if (value.accept === false && independent) {
      const review = requireString(value.reason, 'review feedback')
      flow.review = review
      recordReview(flow, flow.stage, 'revise', review, value.task, job.operationId)
      if (flow.planner === 'caller') flow.status = 'awaiting_review'
      else {
        flow.stage = 'review'
        flow.control = undefined
      }
    } else if (value.accept === false) revise(flow, value.task, value.reason, 'review')
    else throw new Error('Review did not include a verdict')
    await persist()
  }

  async function blockUncertain(flow: Workflow): Promise<void> {
    if (flow.status !== 'running') return
    flow.status = 'blocked'
    flow.waitingReceipt = true
    flow.error = 'Waiting for an uncertain dispatch. Check results and resume after confirmation.'
    await persist()
  }

  // Paused workflows never dispatch. Continue collecting their receipts so a
  // late completion releases its file ownership and (when configured) slot.
  const reconciling = new Map<string, Promise<void>>()
  async function reconcile(flow: Workflow): Promise<void> {
    if (!['paused', 'blocked', 'cancelling'].includes(flow.status) || runners.has(flow.id)) return
    const pending = reconciling.get(flow.id)
    if (pending !== undefined) return pending
    const settle = async (): Promise<void> => {
      for (const job of jobs(flow)) {
        const latest = job.worker === undefined ? undefined : state.workers.get(job.worker)?.operationId
        if (job.status === 'dispatching' && latest && latest !== job.operationId) {
          job.operationId = latest
          job.status = 'uncertain'
        }
        if (
          job.status === 'blocked' &&
          job.operationId !== undefined &&
          state.operations.get(job.operationId)?.endedAt === undefined
        ) {
          job.status = 'uncertain'
          flow.waitingReceipt = true
        }
        if (job.status === 'dispatching' && !latest && !(job.worker !== undefined && state.reserved.has(job.worker))) {
          // No intent was journaled before shutdown. prompt() was never reached.
          job.status = 'queued'
        }
        if (job.operationId !== undefined && state.operations.has(job.operationId)) await collect(flow, job)
        if (flow.status === 'cancelling' && job.status === 'queued') job.status = 'cancelled'
      }
      if (flow.waitingReceipt && !running(flow).some((j) => j.status === 'uncertain') && flow.error) {
        flow.error = undefined
        await persist()
      }
      // Only finalize verified receipts. Never dispatch, replan, revise or
      // manufacture a caller verdict while recovering a paused workflow.
      if (
        flow.status === 'paused' &&
        !flow.budgetExceeded &&
        !flow.waitingReceipt &&
        flow.tasks.length &&
        flow.tasks.every((j) => {
          const op = j.operationId === undefined ? undefined : state.operations.get(j.operationId)
          return j.status === 'completed' && op?.status === 'completed' && op.endedAt !== undefined
        })
      ) {
        const control = flow.control
        if (
          flow.stage === 'execute' &&
          !control &&
          (!flow.orchestrated || (flow.planner === 'caller' && !flow.independentReview))
        ) {
          flow.status = flow.orchestrated ? 'awaiting_review' : 'completed'
          await persist()
        } else if (
          ((flow.stage === 'independent' && flow.planner === 'caller') || flow.stage === 'review') &&
          control?.status === 'completed' &&
          control.operationId !== undefined &&
          state.operations.get(control.operationId)?.endedAt !== undefined
        ) {
          try {
            // A negative planner verdict would start a new revision. Keep that
            // paused for explicit resume, even if the review receipt is complete.
            if (flow.stage !== 'review' || parseReport(control.text).accept === true) await finishControl(flow)
          } catch (caught) {
            flow.status = 'blocked'
            flow.error = caught instanceof Error ? caught.message : String(caught)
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
  state.reconcile = async (): Promise<void> => {
    if (state.disposed) return
    for (const flow of state.workflows.values()) {
      if (
        flow.status === 'cancelling' ||
        flow.status === 'paused' ||
        running(flow).length ||
        (flow.status === 'blocked' &&
          jobs(flow).some(
            (j) =>
              j.status === 'blocked' &&
              j.operationId !== undefined &&
              state.operations.get(j.operationId)?.endedAt === undefined,
          ))
      )
        await reconcile(flow)
    }
  }

  async function tick(flow: Workflow): Promise<void> {
    await state.reconcile?.()
    if (flow.status !== 'running' || state.disposed) return
    if (flow.stage !== 'execute') return control(flow)
    for (const job of flow.tasks) await collect(flow, job)
    if (flow.status !== 'running' || state.disposed) return
    if (flow.budgetExceeded)
      throw new Error(flow.unpriced ? 'Missing usage for a budgeted task' : 'Workflow budget reached')
    if (flow.tasks.some((t) => t.status === 'uncertain')) return blockUncertain(flow)
    const queued = flow.tasks.filter((t) => t.status === 'queued')
    const starts: Promise<void>[] = []
    for (const job of queued) {
      if (full(flow)) break
      if ((job.retryAt !== undefined && job.retryAt > Date.now()) || leased(flow, job)) continue
      const deps = job.dependsOn.map((name) => flow.tasks.find((t) => t.name === name))
      if (deps.some((d) => d?.status !== 'completed')) continue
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
          t.dependsOn.every((name) => flow.tasks.find((d) => d.name === name)?.status === 'completed'),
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

  function start(flow: Workflow): void {
    if (runners.has(flow.id)) return
    const run = async (): Promise<void> => {
      try {
        while (flow.status === 'running' && !state.disposed) {
          await tick(flow)
          if (flow.status === 'running') await sleep(350)
        }
      } catch (caught) {
        const error = caught instanceof Error ? caught : new Error(String(caught))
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

  async function wait(flow: Workflow, { timeoutMs = 0, waitFor = 'all', signal }: WorkflowArgs): Promise<WorkflowSummary> {
    const until = Date.now() + Math.min(240000, timeoutMs)
    while (!signal?.aborted && flow.status === 'running' && Date.now() < until) {
      if (flow.control?.pendingQuestion || flow.tasks.some((t) => t.pendingQuestion)) break
      if (flow.control?.pendingApproval || flow.tasks.some((t) => t.pendingApproval)) break
      if (waitFor === 'any' && flow.tasks.some((t) => FINAL_JOB_STATUSES.includes(t.status) || t.status === 'blocked'))
        break
      if (waitFor === 'first_success' && flow.tasks.some((t) => t.status === 'completed')) break
      await sleep(100)
    }
    return summary(flow)
  }

  async function submit(args: BatchArgs, orchestrated: boolean): Promise<WorkflowSummary | SubmitResult> {
    const { tasks, goal } = args
    checkBudget(state, settings, args.budget)
    const cwd = args.cwd && isAbsolute(args.cwd) ? resolve(args.cwd) : args.cwd
    const profile = preferences(state, settings, cwd)
    const planner = args.planner ?? profile.planner
    requireString(typeof planner === 'string' ? planner : planner?.model, 'planner model')
    if (args.isolation && args.isolation !== 'worktree') throw new Error('Unsupported isolation')
    if (args.waitFor && !['all', 'any', 'first_success'].includes(args.waitFor)) throw new Error('Unsupported wait mode')
    const permission = args.permission === undefined ? undefined : parsePermission(args.permission, 'permission')
    if (orchestrated) {
      if (profile.mode === 'off') throw new Error('Orchestration is disabled for this project')
      requireString(goal, 'goal')
      if (!isAbsolute(cwd ?? '')) throw new Error('Supply an absolute project directory')
      if (!tasks && planner === 'caller')
        return { status: 'plan_required', instructions: ORCHESTRATOR, format: PLANNER, profile }
    }
    const isolation: 'worktree' | undefined = args.isolation === 'worktree' ? 'worktree' : undefined
    const flow: Workflow = {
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
      ...(isolation === undefined ? {} : { isolation }),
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

  const tools: WorkflowTools = {
    policy(args: WorkflowPolicyArgs = {}): WorkflowPolicyResult | WorkflowPolicyReport {
      const { cwd, hook } = args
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
    async configure({ cwd, profile }: WorkflowConfigureArgs): Promise<Preferences> {
      if (cwd && !isAbsolute(cwd)) throw new Error('Expected an absolute project directory')
      state.preferences ??= {}
      state.preferences[cwd ? resolve(cwd) : '*'] = validatePreferences(profile)
      await persist()
      if (state.persistenceError) throw new Error(state.persistenceError)
      return preferences(state, settings, cwd)
    },
    batch: (args: BatchArgs): Promise<WorkflowSummary | SubmitResult> => submit(args, false),
    orchestrate: (args: BatchArgs): Promise<WorkflowSummary | SubmitResult> => submit(args, true),
    async workflow(args: WorkflowArgs): Promise<WorkflowSummary | WorkflowListEntry[]> {
      if (!args.workflowId && args.action && args.action !== 'status') throw new Error('workflowId required')
      await state.reconcile?.()
      const workflowId = args.workflowId
      if (!workflowId)
        return [...state.workflows.values()].reverse().map((f): WorkflowListEntry => ({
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
      const flow = state.workflows.get(workflowId)
      if (!flow) throw new Error('Unknown workflow')
      const action: WorkflowAction = args.action ?? 'status'
      if (action !== 'status' && flow.status !== 'running') await runners.get(flow.id)
      if (action === 'cancel' && flow.status === 'cancelled') return summary(flow)
      if (action === 'accept') {
        if (flow.status !== 'awaiting_review') throw new Error('Workflow is not ready for acceptance')
        const review = requireString(args.feedback, 'verification evidence')
        flow.review = review
        recordReview(flow, 'caller', 'accept', review)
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
          const blocked = jobs(flow).filter((j) => j.status === 'blocked')
          if (
            !blocked.length ||
            blocked.some(
              (job) =>
                job.operationId !== undefined || (job.worker !== undefined && state.workers.has(job.worker)),
            )
          ) {
            throw new Error('Inspect existing dispatches and revise settled work before resuming')
          }
          for (const job of blocked) Object.assign(job, { status: 'queued', error: undefined })
        }
        for (const job of jobs(flow)) {
          if (job.status === 'dispatching') {
            const op = job.worker === undefined ? undefined : state.workers.get(job.worker)?.operationId
            if (!op || op === job.operationId) throw new Error('Uncertain dispatch, inspect worker before retrying')
            job.operationId = op
            job.status = 'running'
          }
        }
        flow.status = 'running'
        flow.error = undefined
        flow.waitingReceipt = false
        start(flow)
      } else if (action === 'cancel' && !['completed', 'failed', 'cancelled'].includes(flow.status)) {
        flow.status = 'cancelling'
        await persist()
        await runners.get(flow.id)
        for (const job of jobs(flow)) {
          if (job.status === 'queued') job.status = 'cancelled'
          if (job.status === 'dispatching') {
            const latest = job.worker === undefined ? undefined : state.workers.get(job.worker)?.operationId
            if (!latest || latest === job.operationId) {
              job.error = 'Uncertain dispatch. Inspect the session before retrying.'
              continue
            }
            job.operationId = latest
            job.status = 'running'
          }
          if (!active(job)) continue
          try {
            const sessionId =
              (job.worker === undefined ? undefined : state.workers.get(job.worker)?.sessionId) ??
              (job.operationId === undefined ? undefined : state.operations.get(job.operationId)?.sessionId)
            if (sessionId) cancelApprovalsForSession(state, sessionId, 'workflow cancelled')
            await api.cancel({ operationId: job.operationId, timeoutMs: args.timeoutMs })
            await collect(flow, job)
          } catch (caught) {
            job.error = caught instanceof Error ? caught.message : String(caught)
          }
        }
        flow.status = jobs(flow).some((j) => active(j)) ? 'cancelling' : 'cancelled'
      } else if (action !== 'status') throw new Error('Unsupported workflow action')
      if (action !== 'status') await persist()
      return wait(flow, args)
    },
  }
  return tools
}
