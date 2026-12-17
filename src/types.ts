// Shared data model for the bridge. Every field here is modelled after the
// values the bridge actually reads or writes at runtime.
import type { ObservedCheck } from './checks.js'
export type { ObservedCheck } from './checks.js'

/* ------------------------------------------------------------------ */
/* Host context                                                        */
/* ------------------------------------------------------------------ */

/** Minimal logger surface used by the bridge. */
export interface HostLogger {
  debug?(message: string): void
  info?(message: string): void
  warn?(message: string): void
  error?(message: string): void
}

/**
 * Services the bridge reads from the DSH host context, keyed by the name
 * passed to `ctx.get(name)`. Modules that own a host service augment this
 * interface with `declare module './types.js' { interface BridgeServices { ... } }`.
 */
export interface BridgeServices {}

/** Structural view of the DSH host context used by bridge modules. */
export interface HostContext {
  get<K extends keyof BridgeServices>(name: K): BridgeServices[K] | undefined
  get<T extends object>(name: string): T | undefined
  on?<A extends object[], R>(
    event: string,
    listener: (...args: A) => R,
    options?: { prepend?: boolean },
  ): (() => void) | undefined
  effect?(callback: () => (() => void) | void, label?: string): void
  logger?: HostLogger
}

/* ------------------------------------------------------------------ */
/* Routing, models, usage                                              */
/* ------------------------------------------------------------------ */

export type OrchestrationMode = 'auto' | 'manual' | 'off' | 'strict'

/** One concrete model choice. */
export interface ModelCandidate {
  model: string
  reasoningEffort?: string
}

/** Model actually selected for a session, as reported by the host. */
export interface SelectedModel {
  provider: string
  model: string
  reasoningEffort?: string
}

/** A candidate before normalisation: a model id or a candidate object. */
export type RouteCandidateInput = string | ModelCandidate

export type RouteStrategy = 'round_robin' | 'random'

/** A route as accepted from configuration (un-normalised). */
export type RouteInput =
  | RouteCandidateInput
  | RouteCandidateInput[]
  | {
      pool?: RouteCandidateInput[]
      fallback?: RouteCandidateInput[]
      strategy?: RouteStrategy
    }

/** A validated route with concrete candidate lists. */
export interface NormalizedRoute {
  pool: ModelCandidate[]
  fallback: ModelCandidate[]
  strategy: RouteStrategy
}

export interface PriceRates {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

/** Raw orchestration preferences accepted from config or the configure tool. */
export interface PreferencesInput {
  mode?: OrchestrationMode
  planner?: 'caller' | RouteCandidateInput
  executor?: RouteInput | null
  routes?: Record<string, RouteInput>
  concurrency?: number
  maxRevisions?: number
  independentReview?: boolean
  escalate?: boolean
  compactTools?: boolean
}

/** Validated orchestration preferences. */
export interface Preferences {
  mode: OrchestrationMode
  planner: 'caller' | RouteCandidateInput
  /** A validated route, or raw merged settings for the current project. */
  executor?: RouteInput | null
  /** Normalized or raw routes; callers always run them through `normalizeRoute`. */
  routes: Record<string, RouteInput>
  concurrency: number
  maxRevisions: number
  independentReview: boolean
  escalate: boolean
  compactTools: boolean
}

/** Token usage counters reported by the provider. */
export interface UsageCounters {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
  [counter: string]: number | undefined
}

/** Normalised token usage behind one model call. */
export interface NormalizedUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reported: boolean
}

/** Cost estimation for a usage record. */
export interface CostEstimate {
  cost: number | null
  currency: string
  unpriced?: boolean
  missing?: string[]
}

/** Report produced by the routing budget helpers. */
export interface BudgetCheck {
  limit: number | null
  spent: number
  remaining: number | null
  exceeded: boolean
  currency: string
}

export interface UsageGroup {
  root?: string
  type?: string
  model: string
  count: number
  durationMs: number
  estimatedCost: number | null
  pricedSubtotal?: number | null
  unpriced: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
}

export interface UsageReport {
  currency: string
  groups: UsageGroup[]
  today: number | null
  todayUnpriced: number
  todayPricedSubtotal?: number
  dailyBudget: number | null
  retainedOperations: number
}

export interface UsageReportArgs {
  root?: string
  type?: string
  model?: string
  day?: string
}

/** Remaining model choices for a retry after the selected model failed. */
export interface RouteRetry {
  remaining: ModelCandidate[]
  retryOf: string
}

/** Outcome of applying a route to a dispatch. */
export interface RouteOutcome {
  appliedModel?: SelectedModel
  skippedModels?: string[]
  fallbackError?: string
}

/** Result of resolving a model spec before a session is created. */
export interface PreparedModel {
  selected: SelectedModel
  effective: SelectedModel
}

export interface RoutePreparation {
  prepared?: PreparedModel
  choices: ModelCandidate[]
  skipped?: string[]
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

/** Fully resolved bridge settings (see `resolveSettings`). */
export interface BridgeSettings {
  enabled: boolean
  dashboard: boolean
  orchestrator: Partial<PreferencesInput>
  routes: Record<string, RouteInput>
  projectRoutes: Record<string, Record<string, RouteInput>>
  prices: Record<string, PriceRates>
  currency: string
  dailyBudget: number | null
  taskBudget: number | null
  worktreeRoot: string
  port: number
  endpointFile: string
  maxResultChars: number
  readWaitSeconds: number
  assumeDefaults: boolean
  assumptionPolicy: string
  taskTimeoutSeconds: number
  waitTimeoutMs: number
  maxWorkers: number
  workerTtlMs: number
  maxHops: number
  dispatchPerMinute: number
  dispatchWindowMs: number
  workersFile: string
  approvals: boolean
  approvalTimeoutSeconds: number
}

/* ------------------------------------------------------------------ */
/* Questions and approvals                                             */
/* ------------------------------------------------------------------ */

export interface QuestionOption {
  label: string
  description?: string
}

export interface QuestionItem {
  id: string
  question: string
  header?: string
  multiSelect?: boolean
  options?: QuestionOption[]
}

/** Raw question as received from the host's user-questions request. */
export interface QuestionRequest {
  id?: string | number
  question?: string
  header?: string
  multiSelect?: boolean
  options?: ReadonlyArray<{ label?: string; description?: string }>
}

export interface QuestionAnswer {
  id: string
  selected: string[]
}

export interface QuestionAnswerPayload {
  answers: QuestionAnswer[]
}

/** The question a worker is currently blocked on. */
export interface PendingQuestion {
  callId: string
  questions: QuestionItem[]
}

/** Waiter stored in `state.openQuestions` while a worker waits for an answer. */
export interface OpenQuestionWaiter {
  operationId: string
  questions: QuestionRequest[]
  settle(answer: QuestionAnswerPayload): void
  fail(error: Error): void
  cleanup(): void
}

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled'
export type ApprovalDecision = 'allow-once' | 'reject'

/** Public shape of a pending approval (does not expose the abort signal). */
export interface PendingApproval {
  id: string
  worker: string
  taskName: string
  sessionId: string
  toolName: string
  callId?: string
  /** Decoded arguments of this exact tool call, resolved from the DSH session log. */
  toolArguments?: TrackingValue
  /** The tool description sent to the DSH model, when its request header provides it. */
  toolDescription?: string
  /** The tool's JSON parameter schema, resolved from the same request header. */
  toolParameters?: TrackingValue
  /** Why the bridge could not attach the pending call's input. Never an implicit allow. */
  toolInputUnavailable?: string
  reason?: string
  displayReason?: string
  requestedAt: number
  expiresAt: number
}

/** Persisted audit entry for one approval request. */
export interface ApprovalAuditEntry {
  id: string
  sessionId: string
  taskName?: string
  toolName: string
  callId?: string
  toolArguments?: TrackingValue
  toolDescription?: string
  toolParameters?: TrackingValue
  toolInputUnavailable?: string
  reason?: string
  displayReason?: string
  requestedAt: number
  expiresAt: number
  decision?: ApprovalDecision | 'cancelled'
  outcome?: ApprovalOutcome
  resolution?: string
  resolvedAt?: number
}

/** In-memory waiter for one pending approval. */
export interface ApprovalWaiter extends ApprovalAuditEntry {
  signal?: AbortSignalLike
  settled: boolean
  resolve(outcome: ApprovalOutcome): void
  settle?: (outcome: ApprovalOutcome, resolution?: string) => boolean
  onAbort?: () => void
  timer?: ReturnType<typeof setTimeout>
}

/** Minimal AbortSignal surface accepted by approval routing. */
export interface AbortSignalLike {
  readonly aborted: boolean
  addEventListener?(type: 'abort', listener: () => void, options?: { once?: boolean }): void
  removeEventListener?(type: 'abort', listener: () => void): void
}

export type ApprovalListener = () => void

/* ------------------------------------------------------------------ */
/* Operations and workers                                              */
/* ------------------------------------------------------------------ */

export type OperationStatus =
  | 'dispatching'
  | 'accepted'
  | 'unknown'
  | 'completed'
  | 'aborted'
  | 'cancelled'
  | 'rejected'
  | 'blocked'
  | 'interrupted'
  | 'forked'
  | 'unverified'
  | (string & {})

export type OperationKind = 'spawn' | 'task' | 'followup' | 'task-continue' | 'dispatch' | 'continue' | (string & {})

export type DeliveryMode = 'queue' | 'steer'

export interface OperationLogEntry {
  seq: number
  event: string
  label: string
  [key: string]: string | number | boolean | null | undefined
}

export type ToolScope = { available: number; selected: number } | { unsupported: true }

export interface OperationStep {
  seq: number
  at?: number
  kind?: string
  label?: string
  status?: string
}

/** One bridge-managed operation on a worker session. */
export interface OperationRecord {
  operationId: string
  requestId: string
  sessionId: string
  kind: OperationKind
  mode?: DeliveryMode
  seqStart: number
  startedAt: number
  seqEnd?: number
  endedAt?: number
  durationMs?: number
  status?: OperationStatus
  taskName?: string
  root?: string
  workflowId?: string
  type?: string
  text?: string
  truncated?: boolean
  queued?: boolean
  busyAtDispatch?: boolean
  wasUncertain?: boolean
  cancelRequested?: boolean
  handedOff?: boolean
  retryable?: boolean
  errorCode?: string
  retryOf?: string
  nextOperationId?: string
  fallbackError?: string
  remaining?: ModelCandidate[]
  skippedModels?: string[]
  toolScope?: ToolScope
  checks?: ObservedCheck[]
  failedChecks?: boolean
  worktree?: WorktreeInfo
  model?: SelectedModel
  selectedModel?: SelectedModel
  usage?: UsageCounters
  estimatedCost?: number | null
  currency?: string
  budget?: number
  budgetExceeded?: boolean
  logs?: OperationLogEntry[]
  lastActivityAt?: number
  readFrom?: number
  endCursor?: number
  steers?: { id: string; after: number }[]
  chargeUntil?: number
  pendingQuestion?: PendingQuestion
  pendingApproval?: PendingApproval
  steps?: OperationStep[]
}

export interface OperationReport {
  operationId: string
  requestId: string
  workflowId?: string
  failedChecks?: boolean
  checks?: ObservedCheck[]
  skippedModels?: string[]
  toolScope?: ToolScope
  errorCode?: string
  retryOf?: string
  nextOperationId?: string
  fallbackError?: string
  estimatedCost?: number | null
  currency?: string
  budgetExceeded?: boolean
  worktree?: WorktreeInfo
  seqStart: number
  seqEnd?: number
  durationMs?: number
  model?: SelectedModel
  usage?: UsageCounters
}

export interface OperationResult {
  operationId: string
  status: OperationStatus
  endedAt?: number
  text: string
  truncated?: boolean
  pendingQuestion?: PendingQuestion
  pendingApproval?: PendingApproval
  pendingApprovals?: PendingApproval[]
  model?: SelectedModel
  errorCode?: string
  skippedModels?: string[]
  toolScope?: ToolScope
  worktree?: WorktreeInfo
  checks?: ObservedCheck[]
  failedChecks?: boolean
  changes?: ChangeSummary
  changesWarning?: string
  estimatedCost?: number | null
  budgetExceeded?: boolean
  running?: boolean
  accepted?: boolean
  created?: boolean
  durationMs?: number
}

export interface OperationInfo extends Omit<OperationResult, 'operationId'> {
  operationId: string
  requestId?: string
  seqStart?: number
  seqEnd?: number
  worker?: string
  status: string
  queued?: boolean
  history?: OperationStep[]
}

export type WorkerStatus = 'open' | 'closed'

export type WorkerOutcome = { completed: string } | { errored: string }

export type DispatchState = 'dispatching' | 'accepted' | 'unknown'

export interface WorkerRecord {
  taskName: string
  sessionId: string
  status: WorkerStatus
  countsTowardLimit: boolean
  /** Project root used for routing; old persisted records may omit it. */
  root?: string
  createdAt: number
  updatedAt: number
  createdByBridge?: boolean
  handedOff?: boolean
  workflowId?: string
  permission?: string
  operationId?: string
  worktree?: WorktreeInfo
  outcome?: WorkerOutcome
  dispatchState?: DispatchState
  requestId?: string
  dispatchError?: string
  lastActiveAt?: number
  previousSessionIds?: string[]
}

/**
 * One row returned by the worker listing. It flattens a described operation
 * with the registry record and may carry list-specific fields such as
 * `phase`, `closed`, and the dispatch-state diagnostics for an uncertain
 * dispatch. Optional operation fields are present only when a receipt exists.
 */
export interface WorkerListRow {
  task_name: string
  sessionId: string
  root: string
  phase: string
  closed: boolean
  status: string | WorkerOutcome
  operationId?: string
  requestId?: string
  workflowId?: string
  type?: string
  kind?: OperationKind
  dispatchState?: DispatchState
  dispatchError?: string
  persistenceWarning?: string
  startedAt?: number
  endedAt?: number
  elapsedMs?: number
  durationMs?: number
  seqStart?: number
  seqEnd?: number
  errorCode?: string
  failedChecks?: boolean
  skippedModels?: string[]
  toolScope?: ToolScope
  retryOf?: string
  nextOperationId?: string
  fallbackError?: string
  budget?: number
  budgetExceeded?: boolean
  estimatedCost?: number | null
  currency?: string
  worktree?: WorktreeInfo
  model?: SelectedModel
  usage?: UsageCounters
  lastActivity?: string
  lastActivityAt?: number
  step?: OperationLogEntry['step']
  pendingApproval?: PendingApproval
  [key: string]: string | number | boolean | null | undefined | object
}

/* ------------------------------------------------------------------ */
/* Worktrees and changes                                               */
/* ------------------------------------------------------------------ */

export interface WorktreeInfo {
  path: string
  repo: string
  base: string
  branch: string
  removed?: boolean
}

export interface ChangeSummary {
  files: string[]
  stat: string
  branch: string
  base: string
  conflicts?: boolean
  issue?: string
  diff?: string
  truncated?: boolean
  applied?: boolean
  removed?: boolean
  checks?: ObservedCheck[]
}

/** Result of removing a worktree: the checked-out branch is still reported. */
export interface WorktreeRemoval {
  removed: true
  branch: string
}

/** Result of inspecting a worktree: a change summary, or a removal receipt. */
export type WorktreeInspection = ChangeSummary | WorktreeRemoval

/* ------------------------------------------------------------------ */
/* Workflows                                                           */
/* ------------------------------------------------------------------ */

export type WorkflowTaskType = 'coding' | 'documentation' | 'ui' | 'review' | 'research' | 'complex'

export type WorkflowJobStatus =
  | 'queued'
  | 'dispatching'
  | 'running'
  | 'uncertain'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type WorkflowStatus =
  | 'running'
  | 'paused'
  | 'blocked'
  | 'awaiting_review'
  | 'completed'
  | 'failed'
  | 'cancelling'
  | 'cancelled'

export type WorkflowStage = 'plan' | 'execute' | 'replan' | 'independent' | 'review'

export type WorkflowReviewRole = WorkflowStage | 'caller'

export type WorkflowVerdict = 'accept' | 'revise' | 'blocked'

export interface WorkflowReview {
  at: number
  role: WorkflowReviewRole
  verdict: WorkflowVerdict
  feedback: string
  task?: string
  operationId?: string
  revision: number
}

export interface WorkflowAttempt {
  operationId?: string
  model?: SelectedModel
  status?: OperationStatus
  errorCode?: string
  skippedModels?: string[]
  cost?: number | null
  endedAt?: number
}

/** Fields shared by executor tasks and the bridge's own control job. */
export interface WorkflowJob {
  name: string
  status: WorkflowJobStatus
  attempts: number
  worker?: string
  operationId?: string
  error?: string
  retryAt?: number
  model?: string
  reasoningEffort?: string
  type?: WorkflowTaskType | 'review'
  modelUsed?: SelectedModel
  skippedModels?: string[]
  toolScope?: ToolScope
  checks?: ObservedCheck[]
  worktree?: WorktreeInfo
  pendingQuestion?: PendingQuestion
  pendingApproval?: PendingApproval
  permission?: string
  limited?: boolean
  text?: string
  changes?: ChangeSummary
  changesWarning?: string
  history?: WorkflowAttempt[]
  failures?: number
  retry?: RouteRetry
  correction?: string
  escalated?: boolean
  isolation?: 'worktree'
}

/** One executor task in a workflow. */
export interface WorkflowTask extends WorkflowJob {
  dependsOn: string[]
  files?: string[]
  message: string
  acceptance: string
  type?: WorkflowTaskType
}

/** The planner / independent reviewer job owned by the bridge. */
export interface WorkflowControl extends WorkflowJob {
  type?: WorkflowTaskType | 'review'
}

export type WorkflowJobRef = WorkflowTask | WorkflowControl

/** A running or historical workflow. */
export interface Workflow {
  id: string
  createdAt: number
  cwd?: string
  leaseRoot?: string
  goal: string
  planner: 'caller' | RouteCandidateInput
  orchestrated: boolean
  tasks: WorkflowTask[]
  concurrency: number
  retries: number
  revisions: number
  maxRevisions: number
  independentReview: boolean
  compactTools: boolean
  escalate: boolean
  stage: WorkflowStage
  status: WorkflowStatus
  budget?: number
  spent: number
  unpriced?: number
  currency: string
  permission?: string
  reviews: WorkflowReview[]
  autoClose: boolean
  isolation?: 'worktree'
  workspace: string | boolean
  control?: WorkflowControl
  review?: string
  error?: string
  blocker?: string
  waitingReceipt?: boolean
  budgetExceeded?: boolean
}

/** Structural alias used by prompt builders (a workflow is the flow). */
export type WorkflowFlow = Workflow

export interface TaskInput {
  name?: string
  message?: string
  dependsOn?: string[]
  files?: string[]
  acceptance?: string
  type?: WorkflowTaskType
  model?: string
  reasoningEffort?: string
  isolation?: string
  permission?: string
}

export type WorkflowAction = 'status' | 'cancel' | 'accept' | 'revise' | 'resume'

export type WorkflowWaitFor = 'all' | 'any' | 'first_success'

export interface WorkflowArgs {
  workflowId?: string
  action?: WorkflowAction
  feedback?: string
  task?: string
  timeoutMs?: number
  waitFor?: WorkflowWaitFor
  signal?: AbortSignalLike
}

export interface BatchArgs extends WorkflowArgs {
  cwd?: string
  goal?: string
  tasks?: TaskInput[]
  planner?: 'caller' | RouteCandidateInput
  concurrency?: number
  retries?: number
  maxRevisions?: number
  independentReview?: boolean
  compactTools?: boolean
  budget?: number
  permission?: string
  autoClose?: boolean
  isolation?: string
  workspace?: string | boolean
}

export interface WorkflowPolicyArgs {
  cwd?: string
  hook?: string
}

export interface WorkflowConfigureArgs {
  cwd?: string
  profile?: PreferencesInput
}

export interface WorkflowSummary {
  workflowId: string
  status: WorkflowStatus
  stage: WorkflowStage
  goal: string
  cwd?: string
  error?: string
  permission?: string
  pendingApprovals?: PendingApproval[]
  review?: string
  revisions: number
  reviews: WorkflowReview[]
  canResume: boolean
  spent: number | null
  pricedSubtotal?: number
  unpriced: number
  budget?: number
  currency: string
  budgetExceeded?: boolean
  control?: WorkflowControlSummary
  tasks: WorkflowTaskSummary[]
  next?: string
}

export interface WorkflowControlSummary {
  worker?: string
  model?: SelectedModel
  skippedModels?: string[]
  toolScope?: ToolScope
  checks?: ObservedCheck[]
  history?: WorkflowAttempt[]
  operationId?: string
  pendingQuestion?: PendingQuestion
  pendingApproval?: PendingApproval
  status: WorkflowJobStatus
  error?: string
}

export interface WorkflowTaskSummary {
  name: string
  type?: WorkflowTaskType | 'review'
  files?: string[]
  dependsOn: string[]
  acceptance: string
  worker?: string
  status: WorkflowJobStatus
  operationId?: string
  text?: string
  truncated?: boolean
  retainedChars?: number
  retentionLimitReached?: boolean
  result?: { tool: string; arguments: { operationId?: string } }
  skippedModels?: string[]
  toolScope?: ToolScope
  error?: string
  worktree?: WorktreeInfo
  pendingQuestion?: PendingQuestion
  pendingApproval?: PendingApproval
  permission?: string
  attempts: number
  model?: SelectedModel
  checks?: ObservedCheck[]
  changes?: ChangeSummary
  changesWarning?: string
  history?: WorkflowAttempt[]
}

export interface WorkflowListEntry {
  workflowId: string
  goal: string
  status: WorkflowStatus
  stage: WorkflowStage
  spent: number | null
  pricedSubtotal?: number
  unpriced: number
  budget?: number
  currency: string
  budgetExceeded?: boolean
  createdAt: number
}

export interface SubmitResult {
  status: 'plan_required'
  instructions: string
  format: string
  profile: Preferences
}

/* ------------------------------------------------------------------ */
/* Bridge state                                                        */
/* ------------------------------------------------------------------ */

export interface CancelArguments {
  worker?: string
  operationId?: string
  timeoutMs?: number
  signal?: AbortSignalLike
}

export interface CancelResult {
  accepted: boolean
  confirmed: boolean
  status: string
  operationId?: string
}

/**
 * Mutable bridge state shared by all modules. `createApi` (api.ts) and
 * `createBridgeState` (registry.ts) populate every required field; optional
 * fields are created lazily by the module that owns them.
 */
export interface BridgeState {
  // --- required: created exactly once when the bridge starts ---
  dispatched: Set<string>
  owned: Set<string>
  baseline: Map<string, number>
  readFloor: Map<string, number>
  operations: Map<string, OperationRecord>
  workflows: Map<string, Workflow>
  workers: Map<string, WorkerRecord>
  pendingDispatch: Set<string>
  reserved: Map<string, string>
  pendingApprovals: Map<string, ApprovalWaiter>
  approvalAudit: ApprovalAuditEntry[]
  approvalWaiters: Set<ApprovalListener>
  recent: number[]

  // --- preferences and persistence ---
  preferences?: Record<string, Partial<Preferences>>
  cursors?: Record<string, number>
  daily?: Record<string, number>
  dailyUnpriced?: Record<string, number>
  saves?: number
  saving?: Promise<void>
  persistenceError?: string
  registryError?: string
  disposed?: boolean

  // --- tracking / questions / scope ---
  heads?: Map<string, number | null>
  earlyEnds?: WeakMap<OperationRecord, TrackingEvent>
  coldReads?: WeakMap<OperationRecord, number>
  scopedTools?: Map<string, () => void>
  openQuestions?: Map<string, OpenQuestionWaiter>
  questionAnswerers?: Map<string, () => void>

  // --- approvals ---
  approvalRouting?: 'bridge' | 'native' | 'unavailable'
  approvalRoutingInstalled?: boolean
  installApprovalRouting?: () => void
  approvalCleanup?: () => void

  // --- services wired by api/management/workflows ---
  lastCodexHookAt?: number
  reconcile?: () => Promise<void>
  settled?: (operation: OperationRecord) => void
  cancel?: (args: CancelArguments) => Promise<CancelResult>
  onPersistenceError?: (message: string) => void
}

/* ------------------------------------------------------------------ */
/* Session tracking events (minimal structural shapes)                 */
/* ------------------------------------------------------------------ */

/** Recursive JSON value shape carried inside session events. */
export type TrackingValue = string | number | boolean | null | TrackingValue[] | { [key: string]: TrackingValue }

export interface TrackingMessageBlock {
  type?: string
  text?: string
}

export interface TrackingTurnReason {
  kind?: string
  error?: { code?: string; message?: string }
}

/** Event payload; the fields the tracker observes, modelled explicitly. */
export interface TrackingEventData {
  name?: string
  callId?: string
  subCallId?: string
  parentCallId?: string
  rootCallId?: string
  arguments?: TrackingValue
  run_in_background?: TrackingValue
  message?: {
    content?: TrackingMessageBlock[]
    toolCallId?: string
    isError?: boolean
    source?: { rpcId?: string; kind?: string }
  } | null
  meta?: { exitCode?: number | string | null } | null
  exitCode?: number | string | null
  error?: TrackingValue
  reason?: TrackingTurnReason
  step?: number
  header?: { config?: { provider?: string; model?: string } }
  provider?: string
  model?: string
  usage?: UsageCounters | null
  source?: { rpcId?: string; kind?: string }
  requestId?: string
  turn?: number
}

/** A session event as observed by tracking hooks. */
export interface TrackingEvent {
  seq: number
  type: string
  data?: TrackingEventData | null
}

export interface TrackingSession {
  id?: string
  seq?: number
  snapshotEvents?(): readonly TrackingEvent[]
}
