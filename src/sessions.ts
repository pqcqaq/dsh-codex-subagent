// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { mkdir, realpath } from 'node:fs/promises'
import { basename } from 'node:path'
import { addApprovalListener, pendingApprovalFor } from './approvals.js'
import type {
  AbortSignalLike,
  BridgeSettings,
  BridgeState,
  HostContext,
  QuestionAnswerPayload,
  QuestionRequest,
  SelectedModel,
  TrackingEvent,
  TrackingEventData,
  WorkerOutcome,
  WorkerRecord,
} from './types.js'

/* ------------------------------------------------------------------ */
/* Host services used by this module and by the rest of the bridge     */
/* ------------------------------------------------------------------ */

/** A live session as read by the bridge: its head sequence and event log. */
export interface SessionLike {
  id?: string
  seq?: number
  snapshotEvents(): readonly TrackingEvent[]
}

/** Model selector surface exposed by a live DSH agent. */
export interface AgentModelLike {
  current?(): SelectedModel | undefined
  select?(selection: SelectedModel): Promise<void> | void
}

/** The minimal waterfall surface of a live agent context used for questions. */
export interface AgentContextLike {
  on?(
    event: 'user-questions/request',
    listener: UserQuestionsHandler,
    options?: { prepend?: boolean },
  ): (() => void) | undefined
  on?(event: string, listener: (...args: object[]) => void): (() => void) | undefined
}

/** A live DSH agent that can report status and expose its model selector. */
export interface AgentLike {
  id?: string
  status?: string
  ctx?: AgentContextLike
  model?: AgentModelLike
}

/**
 * Shape of one `user-questions/request` waterfall callback. `next` continues
 * to the host's own prompt; returning a promise lets the bridge answer later.
 */
export interface UserQuestionRequestLike {
  questions?: readonly QuestionRequest[]
  signal?: AbortSignalLike
}

export type UserQuestionsNext = () => Promise<QuestionAnswerPayload | undefined> | QuestionAnswerPayload | undefined

export type UserQuestionsHandler = (
  request: UserQuestionRequestLike,
  next: UserQuestionsNext,
) => Promise<QuestionAnswerPayload | undefined> | QuestionAnswerPayload | undefined

export interface SessionsService {
  get?(sessionId: string): SessionLike | null | undefined
}

export interface AgentsService {
  get?(sessionId: string): AgentLike | null | undefined
}

export interface AgentTeamsService {
  setEnabled?(agent: AgentLike, enabled: boolean): Promise<void> | void
}

export interface AgentDefaultModelService {
  currentSelection?(): SelectedModel | undefined
  saveSelection?: (selection: SelectedModel) => Promise<void> | void
}

/** Model call configuration resolved by the host for a selected model. */
export interface ResolvedCallConfig {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface LlmModelEntry {
  id: string
}

export interface LlmService {
  isModelInCatalog?(provider: string, model: string): Promise<boolean> | boolean
  listModels?(provider: string): Promise<readonly LlmModelEntry[]> | readonly LlmModelEntry[]
  resolveCallConfig?(selection: SelectedModel): Promise<ResolvedCallConfig> | ResolvedCallConfig
}

export interface CreateSessionRequest {
  cwd?: string
  agentPreset?: string
}

export interface PromptRequest {
  sessionId: string
  requestId?: string
  mode: 'queue' | 'steer'
  content: Array<{ type: 'text'; text: string }>
}

export interface PromptAccepted {
  accepted?: boolean
}

export interface SessionListEntry {
  sessionId: string
  title?: string
  cwd?: string
  running?: boolean
  blank?: boolean
  updatedAt?: number | null
}

export interface SessionListResult {
  items?: SessionListEntry[]
}

export interface CancelRequest {
  sessionId: string
}

export interface CancelReceipt {
  accepted?: boolean
}

export interface SelectModelRequest extends SelectedModel {
  sessionId: string
}

export interface SelectModelResult {
  selected?: SelectedModel
}

export interface ResolvedAgentResult {
  agent?: AgentLike | null
}

/** Controller-side model selection helpers for the worker's next request. */
export interface SessionControllerAgents {
  selectForNextRequest?(agent: AgentLike, selection: SelectedModel): Promise<void> | void
  serializeImageAdmission?<T>(agent: AgentLike, callback: () => Promise<T>): Promise<T>
}

export interface SessionControllerService {
  list?(filter?: Record<string, never>, signal?: AbortSignal): Promise<SessionListEntry[] | SessionListResult>
  fork?(request: { sessionId: string }): Promise<{ sessionId?: string } | undefined>
  create?(request: CreateSessionRequest): Promise<{ sessionId?: string } | undefined>
  prompt?(request: PromptRequest, signal?: AbortSignal): Promise<PromptAccepted | boolean | undefined>
  cancel?(request: CancelRequest): Promise<CancelReceipt | undefined | null>
  resolveAgent?(sessionId: string): Promise<ResolvedAgentResult | undefined | null>
  selectModel?(request: SelectModelRequest): Promise<SelectModelResult | undefined | null>
  agents?: SessionControllerAgents
}

export interface WorkspaceRecord {
  id?: string
  title?: string
  path?: string
  attachSession?(sessionId: string): Promise<void> | void
}

export interface WorkspaceRegistryService {
  resolveByPath?(cwd: string): Promise<WorkspaceRecord | null | undefined> | WorkspaceRecord | null | undefined
  list?(): readonly (WorkspaceRecord | null | undefined)[] | null | undefined
  create?(cwd: string, title?: string): Promise<WorkspaceRecord | null | undefined> | WorkspaceRecord | null | undefined
  archiveSession?(sessionId: string): Promise<void> | void
}

export interface TitleSnapshot {
  title?: string
}

export interface SessionTitleService {
  get?(session: SessionLike): TitleSnapshot | null | undefined
}

export interface UserQuestionsService {
  answer(agent: AgentLike, callId: string, payload: QuestionAnswerPayload): boolean | undefined
}

/** One read of a persisted session log via the optional session query service. */
export interface SessionObservation {
  cursor: number
  events?: readonly TrackingEvent[]
  data?: {
    readEvents?: (from: number, to: number) => Promise<readonly TrackingEvent[]> | readonly TrackingEvent[]
  }
  [Symbol.dispose]?(): void
}

export interface SessionQueryService {
  observeSession?(
    sessionId: string,
    options: { projectionMode?: string; signal?: AbortSignal },
  ): Promise<SessionObservation | undefined>
}

declare module './types.js' {
  interface BridgeServices {
    sessions: SessionsService
    agents: AgentsService
    agentTeams: AgentTeamsService
    agentDefaultModel: AgentDefaultModelService
    llm: LlmService
    sessionController: SessionControllerService
    workspaceRegistry: WorkspaceRegistryService
    sessionTitle: SessionTitleService
    userQuestions: UserQuestionsService
    sessionQuery: SessionQueryService
  }
}

/* ------------------------------------------------------------------ */
/* Session event helpers                                               */
/* ------------------------------------------------------------------ */

// DSH records host-generated reminders as user messages. Never infer the
// source from text or exempt an unknown source or a request with an ID.
const contextKinds: ReadonlySet<string> = new Set(['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context'])

/** Correlation id of a user message, when the host recorded one. */
export function requestIdOf(event: TrackingEvent): string | undefined {
  return event.data?.source?.rpcId ?? event.data?.requestId ?? event.data?.message?.source?.rpcId
}

/** Whether a user message is host-injected context without a caller request. */
export function isHostContext(event: TrackingEvent): boolean {
  const kind = event.data?.source?.kind
  return event.type === 'user/message' && typeof kind === 'string' && contextKinds.has(kind) && requestIdOf(event) == null
}

/** Text blocks of one assistant message, trimmed; empty when it carries none. */
function assistantText(event: TrackingEvent): string {
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const value: string | undefined = block?.text
    if (block?.type === 'text' && typeof value === 'string') parts.push(value)
  }
  return parts.join('\n').trim()
}

/** Best-effort message for a caught value without widening it to `any`. */
function caughtMessage(error: object): string {
  if ('message' in error) {
    const message = error.message
    if (message !== undefined && message !== null) return String(message)
  }
  return String(error)
}

function describeError(error: object | string | number | boolean | null | undefined): string {
  return error !== null && typeof error === 'object' ? caughtMessage(error) : String(error)
}

/** Number of the latest started turn in a live session, or 0 when none. */
export function lastTurn(ctx: HostContext, sessionId: string): number {
  const session = ctx.get('sessions')?.get?.(sessionId)
  if (session === undefined || session === null) return 0
  let turn = 0
  for (const event of session.snapshotEvents()) {
    const started = Number(event.data?.turn)
    if (event.type === 'turn/start' && started > turn) turn = started
  }
  return turn
}

/**
 * Result of waiting for a dispatched turn: either the `turn/end` payload with
 * its sequence, or a flag telling the caller that human input is now needed.
 */
export interface TurnWaitResult extends TrackingEventData {
  seq?: number
  approval?: boolean
  question?: boolean
}

/**
 * Resolve when the session finishes the turn that this dispatch starts.
 * Subscribes before the prompt so a fast turn cannot be missed.
 * @param ctx - Host context.
 * @param sessionId - session to watch.
 * @param afterTurn - ignore turns at or below this number.
 * @param timeoutMs - bounded wait.
 * @param signal - cancels the wait.
 * @param state - dispatch bookkeeping for approval listeners.
 * @returns the `turn/end` payload, an approval/question marker, or undefined on timeout.
 */
export function waitForTurnEnd(
  ctx: HostContext,
  sessionId: string,
  afterTurn: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  state: BridgeState | undefined,
): Promise<TurnWaitResult | undefined> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let off: () => void = () => {}
    let offApproval: () => void = () => {}
    const abort = (): void => finish(undefined)
    const finish = (value: TurnWaitResult | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      off()
      offApproval()
      signal?.removeEventListener('abort', abort)
      resolve(value)
    }
    if (state !== undefined) {
      offApproval = addApprovalListener(state, () => {
        if (pendingApprovalFor(state, sessionId)) finish({ approval: true })
      })
    }
    off = ctx.on?.('session/event', (session: SessionLike, event: TrackingEvent) => {
      if (session?.id !== sessionId) return
      if (event?.type === 'tool/call' && event.data?.name === 'ask_user_question') return finish({ question: true })
      if (event?.type !== 'turn/end') return
      if (Number(event.data?.turn) <= afterTurn) return
      finish({ ...(event.data ?? {}), seq: event.seq ?? session.seq })
    }) ?? (() => {})
    if (settled) return off()
    timer = setTimeout(() => finish(undefined), Math.max(1000, timeoutMs))
    if (signal?.aborted) finish(undefined)
    else signal?.addEventListener('abort', abort, { once: true })
  })
}

/** Assistant text collected from a session snapshot. */
export interface AssistantText {
  text: string
  truncated: boolean
}

/**
 * Collect assistant text produced after a sequence number.
 * @param ctx - Host context.
 * @param sessionId - session to read.
 * @param sinceSeq - only count messages after this sequence.
 * @param settings - resolved settings.
 * @param windows - optional `[start, end]` sequence windows to include.
 * @returns the joined text and whether it was trimmed.
 */
export function collectAssistant(
  ctx: HostContext,
  sessionId: string,
  sinceSeq: number,
  settings: BridgeSettings,
  windows?: ReadonlyArray<readonly number[]>,
): AssistantText {
  const session = ctx.get('sessions')?.get?.(sessionId)
  if (session === undefined || session === null) return { text: '', truncated: false }
  const texts: string[] = []
  const events = session.snapshotEvents()
  const offset = events[0]?.seq === 0 ? 1 : 0
  for (const event of events) {
    if (Number(event.seq) + offset <= sinceSeq) continue
    if (windows !== undefined && !windows.some(([start, end]) => event.seq > start && event.seq <= end)) continue
    if (event.type !== 'assistant/message') continue
    const value = assistantText(event)
    if (value !== '') texts.push(value)
  }
  const joined = texts.join('\n\n')
  return {
    text: joined.length > settings.maxResultChars ? joined.slice(-settings.maxResultChars) : joined,
    truncated: joined.length > settings.maxResultChars,
  }
}

/** Sequence of the first caller-delivered user message after `sinceSeq`. */
export function firstDeliveredMessageSeq(ctx: HostContext, sessionId: string, sinceSeq: number): number {
  const session = ctx.get('sessions')?.get?.(sessionId)
  if (session === undefined || session === null) return sinceSeq
  for (const event of session.snapshotEvents()) {
    if (Number(event.seq) <= sinceSeq) continue
    if (event.type !== 'user/message' || isHostContext(event)) continue
    return Number(event.seq)
  }
  return sinceSeq
}

/* ------------------------------------------------------------------ */
/* Model selection                                                     */
/* ------------------------------------------------------------------ */

export interface ModelSpec {
  provider: string
  model: string
}

/** A selected model and the effective call configuration resolved for it. */
export interface PreparedModel {
  selected: SelectedModel
  effective: SelectedModel
}

/** Parse `[provider/]model` and fill a missing provider from the default selection. */
export function parseModelSpec(ctx: HostContext, spec: string): ModelSpec {
  const raw = String(spec).trim()
  if (raw === '') throw new Error('model must not be empty')
  if (raw.startsWith('/') || raw.endsWith('/') || raw.includes('//')) {
    throw new Error(`model must look like "provider/model", got ${JSON.stringify(spec)}`)
  }
  const slash = raw.indexOf('/')
  if (slash > 0) {
    const provider = raw.slice(0, slash).trim()
    const model = raw.slice(slash + 1).trim()
    if (provider === '' || model === '') throw new Error(`model must look like "provider/model", got ${JSON.stringify(spec)}`)
    return { provider, model }
  }
  const current = ctx.get('agentDefaultModel')?.currentSelection?.()
  const provider = typeof current?.provider === 'string' ? current.provider : ''
  if (provider === '') throw new Error('model without a provider needs a default selection; pass "provider/model"')
  return { provider, model: raw }
}

/**
 * Enable Team mode on a worker's root session before its first prompt.
 * The selection is saved as `team/mode` and takes effect immediately; descendants
 * inherit the live root's mode, so a worker's teammates see the task board too.
 * @param ctx - Host context.
 * @param sessionId - root session that receives the selection.
 * @returns fulfillment after the selection flushes.
 */
export async function enableTeamMode(ctx: HostContext, sessionId: string): Promise<void> {
  const team = ctx.get('agentTeams')
  if (team === undefined || team === null || typeof team.setEnabled !== 'function') {
    throw new Error('Team mode is unavailable: this Host does not compose the agentTeams service')
  }
  const agent = ctx.get('agents')?.get?.(sessionId)
  if (agent === undefined || agent === null) {
    throw new Error('Team mode needs a live root session; the worker has no running Agent yet')
  }
  try {
    await team.setEnabled(agent, true)
  } catch (error) {
    throw new Error(`cannot enable Team mode for ${String(sessionId)}: ${describeError(error instanceof Error ? error : String(error))}`)
  }
}

// Resolve before creating a session. Never retain the provider's call config.
export async function prepareModel(ctx: HostContext, spec: string, reasoningEffort?: string): Promise<PreparedModel> {
  const { provider, model } = parseModelSpec(ctx, spec)
  const selected: SelectedModel = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
  const llm = ctx.get('llm')
  let known: boolean
  if (llm !== undefined && llm.isModelInCatalog !== undefined) {
    known = await llm.isModelInCatalog(provider, model)
  } else if (llm === undefined || llm.listModels === undefined) {
    known = true
  } else {
    known = (await llm.listModels(provider)).some(entry => entry.id === model)
  }
  if (!known) throw new Error('Model unavailable: ' + provider + '/' + model)
  let effective: SelectedModel = selected
  if (llm !== undefined && llm.resolveCallConfig !== undefined) {
    const resolved = await llm.resolveCallConfig(selected)
    effective = {
      provider: resolved.provider,
      model: resolved.model,
      ...(resolved.reasoningEffort ? { reasoningEffort: resolved.reasoningEffort } : {}),
    }
  }
  return { selected, effective }
}

// DSH exposes archival, not deletion. Never archive forks, existing sessions,
// or any session after prompt admission was attempted.
export async function archiveUnused(ctx: HostContext, sessionId: string | undefined): Promise<void> {
  if (!sessionId) return
  try {
    const registry = ctx.get('workspaceRegistry')
    if (typeof registry?.archiveSession !== 'function') return
    const listing = await ctx.get('sessionController')?.list?.({}, undefined)
    const listed = Array.isArray(listing) ? listing : listing?.items
    const item = listed?.find(entry => entry.sessionId === sessionId)
    if (!item?.blank || item.running) return
    const session = ctx.get('sessions')?.get?.(sessionId)
    if (!session || ctx.get('agents')?.get?.(sessionId)?.status === 'running') return
    if (session.snapshotEvents().some(e => ['user/message', 'assistant/message', 'turn/start', 'tool/call'].includes(e.type))) return
    await registry.archiveSession(sessionId)
  } catch {
    ctx.logger?.warn?.('dsh-codex-subagent: could not archive unused worker ' + sessionId)
  }
}

// The desktop controller also persists the user's default. Apply the selection
// only to the worker, including on older hosts.
export async function applyModelSpec(
  ctx: HostContext,
  sessionId: string,
  spec: string | undefined,
  reasoningEffort?: string,
  prepared?: PreparedModel,
): Promise<SelectedModel | undefined> {
  if (typeof spec !== 'string' || spec.trim() === '') return undefined
  const { selected, effective } = prepared ?? await prepareModel(ctx, spec, reasoningEffort)
  const { provider, model } = selected
  try {
    const service = ctx.get('sessionController')
    const agent = ctx.get('agents')?.get?.(sessionId) ?? (await service?.resolveAgent?.(sessionId))?.agent
    const localModel = agent?.model
    const selectLocal = localModel !== undefined && typeof localModel.select === 'function' ? localModel : undefined
    const controller = service?.agents
    if (selectLocal !== undefined || (agent !== undefined && agent !== null && typeof controller?.selectForNextRequest === 'function')) {
      const select = async (): Promise<SelectedModel> => {
        if (selectLocal !== undefined) {
          await selectLocal.select?.(selected)
          return selected
        }
        // 0.2 records both an event and an in-memory selection for assembly.
        if (agent !== undefined && agent !== null && controller !== undefined && typeof controller.selectForNextRequest === 'function') {
          await controller.selectForNextRequest(agent, effective)
          return effective
        }
        return selected
      }
      return await (controller?.serializeImageAdmission && agent !== undefined && agent !== null
        ? controller.serializeImageAdmission(agent, select)
        : select())
    }
    if (!service) throw new Error('session controller is unavailable')
    if (typeof service.selectModel !== 'function') throw new Error('this Host does not expose selectModel; update DeepSeek Harness')
    if (ctx.get('agentDefaultModel')?.saveSelection) throw new Error('No session-local model selector for this worker')
    // Older controllers without default persistence only change this session.
    return (await service.selectModel({ sessionId, ...selected }))?.selected ?? selected
  } catch (error) {
    throw new Error(`cannot switch ${String(sessionId)} to ${provider}/${model}: ${describeError(error instanceof Error ? error : String(error))}`)
  }
}

/* ------------------------------------------------------------------ */
/* Workspace placement                                                 */
/* ------------------------------------------------------------------ */

export interface WorkspaceOptions {
  create?: boolean
  title?: string
}

/** Result of trying to place a new session in a workspace project. */
export interface WorkspacePlacement {
  id?: string
  title?: string
  path?: string
  skipped?: boolean
  reason?: 'duplicate-title'
  existingPath?: string
}

/**
 * Translate the `workspace` argument into attach options.
 * - absent / `false` → never create, only reuse an existing project for the directory
 * - `true` → create a project titled after the directory when none owns it
 * - a string → same, with that title
 * @param workspace - raw argument from the tool call.
 * @returns options for {@link attachToWorkspace}.
 */
export function workspaceOptions(workspace: string | boolean | undefined): WorkspaceOptions {
  if (workspace === true) return { create: true }
  if (typeof workspace === 'string' && workspace.trim() !== '') return { create: true, title: workspace.trim() }
  return {}
}

/**
 * Place a freshly created session in the workspace its directory belongs to.
 * `sessionController.create` only records a working directory; the sidebar groups
 * live in a separate registry, so without this step a worker shows up as ungrouped.
 * @param ctx - Host context.
 * @param sessionId - session just created.
 * @param cwd - directory the session was opened in.
 * @param options - whether the project may be created and its title.
 * @returns the placed project, a duplicate-title notice, or undefined.
 */
export async function attachToWorkspace(
  ctx: HostContext,
  sessionId: string,
  cwd: string | undefined,
  options: WorkspaceOptions = {},
): Promise<WorkspacePlacement | undefined> {
  if (!options.create) return place(ctx, sessionId, cwd, options)
  const previous = workspaceWrites.get(ctx) ?? Promise.resolve()
  const write: Promise<WorkspacePlacement | undefined> = previous.then(() => place(ctx, sessionId, cwd, options))
  workspaceWrites.set(ctx, write)
  try { return await write }
  finally { if (workspaceWrites.get(ctx) === write) workspaceWrites.delete(ctx) }
}

/** Canonical spelling of a directory, falling back to the raw value when it cannot resolve. */
async function canonicalPath(path: string | undefined): Promise<string> {
  if (typeof path === 'string') {
    try { return await realpath(path) } catch { return String(path) }
  }
  return String(path)
}

/** Find a project that already owns this display title at a different directory. */
async function titleOwner(registry: WorkspaceRegistryService, title: string, cwd: string): Promise<WorkspaceRecord | undefined> {
  if (typeof registry.list !== 'function') return undefined
  const target = await canonicalPath(cwd)
  for (const workspace of registry.list() ?? []) {
    if (workspace === undefined || workspace === null || workspace.title !== title) continue
    if ((await canonicalPath(workspace.path)) !== target) return workspace
  }
  return undefined
}

const workspaceWrites = new WeakMap<HostContext, Promise<WorkspacePlacement | undefined>>()

async function place(
  ctx: HostContext,
  sessionId: string,
  cwd: string | undefined,
  options: WorkspaceOptions,
): Promise<WorkspacePlacement | undefined> {
  if (typeof cwd !== 'string' || cwd === '') return undefined
  try {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || registry === null) return undefined

    /* Only create when the caller asked for it: an existing project is reused either way,
     * because `create` returns the record that already owns the canonical path. */
    let workspace: WorkspaceRecord | null | undefined
    if (options.create === true && typeof registry.create === 'function') {
      /* The registry rejects a directory that does not exist yet, and a brand-new project
       * is exactly that, so the path is materialised first. */
      await mkdir(cwd, { recursive: true }).catch(() => {})
      const title = typeof options.title === 'string' && options.title.trim() !== '' ? options.title.trim() : undefined
      const owner = await registry.resolveByPath?.(cwd)
      if (owner !== undefined && owner !== null) {
        workspace = owner
      } else {
        /* The registry dedupes by canonical path only, so one title can name several
         * projects. Refuse that: the caller asked to group this directory, not to create a
         * second project with a name that already means somewhere else. */
        const named = title ?? basename(cwd)
        const clash = named === undefined || named === '' ? undefined : await titleOwner(registry, named, cwd)
        if (clash !== undefined) {
          return { skipped: true, reason: 'duplicate-title', title: named, existingPath: clash.path, path: cwd }
        }
        workspace = await registry.create(cwd, title)
      }
    } else {
      workspace = await registry.resolveByPath?.(cwd)
    }

    await workspace?.attachSession?.(sessionId)
    return workspace === undefined || workspace === null
      ? undefined
      : { id: workspace.id, title: workspace.title, path: workspace.path }
  } catch {
    /* Grouping is cosmetic: a failure here must not fail the dispatch. */
    return undefined
  }
}

/* ------------------------------------------------------------------ */
/* Result and status helpers                                           */
/* ------------------------------------------------------------------ */

/** Final answer text for a worker: the head of its last non-empty message. */
export function finalAnswer(ctx: HostContext, sessionId: string, sinceSeq: number, settings: BridgeSettings): AssistantText {
  const session = ctx.get('sessions')?.get?.(sessionId)
  if (session === undefined || session === null) return { text: '', truncated: false }
  let last = ''
  for (const event of session.snapshotEvents()) {
    if (Number(event.seq) <= sinceSeq) continue
    if (event.type !== 'assistant/message') continue
    const value = assistantText(event)
    if (value !== '') last = value
  }
  if (last.length <= settings.maxResultChars) return { text: last, truncated: false }
  /* Keep the head: a conclusion states its verdict first. */
  return { text: `${last.slice(0, settings.maxResultChars)}\n\n…`, truncated: true }
}

/** A worker state string or its terminal outcome, as reported by wait helpers. */
export type SessionWorkerStatus = 'not_found' | 'closed' | 'running' | 'pending' | 'offline' | WorkerOutcome

/**
 * Describe one worker the way `wait_agent` does: a string state, or its final answer.
 * @param ctx - Host context.
 * @param sessionId - worker session.
 * @param state - dispatch bookkeeping.
 * @param settings - resolved settings.
 * @returns 'not_found' | 'running' | 'pending' | 'offline' | 'closed' | { completed } | { errored }.
 */
export function workerStatus(ctx: HostContext, sessionId: string, state: BridgeState, settings: BridgeSettings): SessionWorkerStatus {
  if (!state.dispatched.has(sessionId)) return 'not_found'
  let record: WorkerRecord | undefined
  for (const candidate of state.workers.values()) {
    if (candidate.sessionId === sessionId) record = candidate
  }
  if (record?.status === 'closed') return 'closed'
  if (record?.outcome !== undefined) return record.outcome
  const session = ctx.get('sessions')?.get?.(sessionId)
  if (session === undefined || session === null) {
    /* After a restart the session is cold; a cached terminal outcome is still valid. */
    if (record?.outcome !== undefined) return record.outcome
    return 'offline'
  }
  if (ctx.get('agents')?.get?.(sessionId)?.status === 'running') return 'running'
  const since = Number(state.baseline.get(sessionId) ?? 0)
  const end = lastTurnEnd(session, since)
  if (end == null) return 'pending'
  const reason = end.reason?.kind ?? 'unknown'
  if (reason !== 'completed') return { errored: String(reason) }
  const answer = finalAnswer(ctx, sessionId, since, settings)
  return { completed: answer.text }
}

/**
 * Latest `turn/end` after a sequence, with its reason.
 * @param session - live session.
 * @param sinceSeq - only consider turns that ended after this event.
 * @returns the payload, or undefined when the turn has not ended yet.
 */
export function lastTurnEnd(session: SessionLike, sinceSeq: number): TrackingEventData | null | undefined {
  let found: TrackingEventData | null | undefined
  for (const event of session.snapshotEvents()) {
    if (Number(event.seq) <= sinceSeq) continue
    if (event.type === 'turn/end') found = event.data
  }
  return found
}

/** One read of a session: collected text plus its run state and head sequence. */
export interface ReadSnapshot extends AssistantText {
  sessionId: string
  running: boolean
  lastSeq: number
}

/**
 * Read one session snapshot without waiting.
 * @param ctx - Host context.
 * @param sessionId - session to read.
 * @param sinceSeq - only count assistant messages after this sequence.
 * @param settings - resolved settings.
 * @param windows - optional `[start, end]` sequence windows to include.
 * @returns text, run state, and the session head sequence.
 */
export function readOnce(
  ctx: HostContext,
  sessionId: string,
  sinceSeq: number,
  settings: BridgeSettings,
  windows?: ReadonlyArray<readonly number[]>,
): ReadSnapshot {
  const session = ctx.get('sessions')?.get?.(sessionId)
  if (session === undefined || session === null) throw new Error(`session ${sessionId} is not live`)
  const collected = collectAssistant(ctx, sessionId, sinceSeq, settings, windows)
  return {
    sessionId,
    running: ctx.get('agents')?.get?.(sessionId)?.status === 'running',
    lastSeq: Number(session.seq ?? 0),
    truncated: collected.truncated,
    text: collected.text,
  }
}

/** Title the host derives for a live session, when it exposes one. */
export function safeTitle(service: SessionTitleService | null | undefined, session: SessionLike): string | undefined {
  try {
    const snapshot = service?.get?.(session)
    return typeof snapshot?.title === 'string' && snapshot.title !== '' ? snapshot.title : undefined
  } catch {
    return undefined
  }
}
