// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { dirname, resolve } from 'node:path'
import { applyModelSpec, prepareModel } from './sessions.js'
import type {
  BridgeSettings,
  BridgeState,
  HostContext,
  ModelCandidate,
  NormalizedRoute,
  OperationRecord,
  OrchestrationMode,
  Preferences,
  PreferencesInput,
  PreparedModel,
  PriceRates,
  RouteCandidateInput,
  RouteInput,
  RoutePreparation,
  RouteRetry,
  RouteStrategy,
  SelectedModel,
  UsageCounters,
  UsageGroup,
  UsageReport,
  UsageReportArgs,
} from './types.js'

/** Candidate model lists as configured: an id, an object, or a full route. */
interface RouteSpec {
  pool?: RouteCandidateInput[]
  fallback?: RouteCandidateInput[]
  strategy?: RouteStrategy
}

/** Options accepted when preparing or applying a route. */
export interface PrepareRouteOptions {
  type?: string
  model?: string
  reasoningEffort?: string
  remaining?: ModelCandidate[]
}

export interface RouteModelOptions extends PrepareRouteOptions {
  plan?: RoutePreparation
}

export interface RouteModelResult {
  appliedModel?: SelectedModel
  remaining?: ModelCandidate[]
  skippedModels?: string[]
}

/** One usage row while it is being aggregated. */
interface UsageAccumulator {
  root?: string
  type?: string
  model: string
  count: number
  durationMs: number
  estimatedCost: number
  unpriced: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
}

function candidate(entry: RouteInput | null | undefined): ModelCandidate {
  const value = typeof entry === 'string' ? { model: entry } : entry
  if (
    value === null ||
    value === undefined ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('model' in value) ||
    typeof value.model !== 'string' ||
    !value.model.trim()
  )
    throw new Error('Each candidate needs a model')
  return { model: value.model.trim(), reasoningEffort: value.reasoningEffort }
}

/** Interpret a route input as a pool/fallback/strategy object when it is one. */
function routeSpec(route: RouteInput | null | undefined): RouteSpec | undefined {
  if (route === null || route === undefined || typeof route === 'string') return undefined
  if (Array.isArray(route)) return { pool: route }
  if ('pool' in route || 'fallback' in route || 'strategy' in route) return route
  return undefined
}

export function normalizeRoute(entry: RouteInput | null | undefined): NormalizedRoute {
  const spec = routeSpec(entry)
  const pool: (RouteInput | null | undefined)[] = spec?.pool ?? [entry]
  const fallback: (RouteInput | null | undefined)[] = spec?.fallback ?? []
  if (!Array.isArray(pool) || !pool.length || pool.length > 32 || !Array.isArray(fallback) || fallback.length > 32)
    throw new Error('Invalid model pool')
  return {
    pool: pool.map(candidate),
    fallback: fallback.map(candidate),
    strategy: spec?.strategy === 'random' ? 'random' : 'round_robin',
  }
}

export const modes: readonly OrchestrationMode[] = ['auto', 'manual', 'off', 'strict']

// Merge from the filesystem root to the current directory. Route-only
// overrides must not reset inherited orchestration or hook policies.
export function preferences(state: BridgeState, settings: BridgeSettings, root?: string): Preferences {
  const defaults = settings.orchestrator ?? {}
  const global = state.preferences?.['*'] ?? {}
  const base: Partial<Preferences> = {
    planner: 'caller',
    concurrency: 8,
    maxRevisions: 1,
    mode: 'auto',
    ...defaults,
    ...global,
    routes: { ...settings.routes, ...(defaults.routes ?? {}), ...(global.routes ?? {}) },
  }
  const profile: Partial<Preferences> & Pick<Preferences, 'routes'> = {
    ...base,
    routes: base.routes ?? { ...settings.routes },
  }
  const dirs: string[] = []
  for (let dir = root ? resolve(root) : undefined; dir; dir = dirname(dir)) {
    dirs.push(dir)
    if (dirname(dir) === dir) break
  }
  for (const dir of dirs.reverse()) {
    const { routes, ...local } = state.preferences?.[dir] ?? {}
    Object.assign(profile, local)
    Object.assign(profile.routes, settings.projectRoutes?.[dir], routes)
  }
  return profile as Preferences
}

export function validatePreferences(input: PreferencesInput | undefined): Partial<Preferences> {
  const source: PreferencesInput = input ?? {}
  const mode: OrchestrationMode = source.mode ?? 'auto'
  if (!modes.includes(mode)) throw new Error('Invalid orchestration mode')
  const routes: Record<string, RouteInput> = {}
  const result: Partial<Preferences> = {
    ...(source.mode == null ? {} : { mode }),
    planner: source.planner === 'caller' ? 'caller' : candidate(source.planner),
    executor: source.executor == null && mode === 'off' ? undefined : normalizeRoute(source.executor),
    routes,
    concurrency: source.concurrency ?? 8,
    maxRevisions: source.maxRevisions ?? 1,
    independentReview: source.independentReview === true,
    escalate: source.escalate === true,
    // Workflows treat an omitted value as enabled; persist the choice so the
    // native settings page and model-facing policy see the same value.
    compactTools: source.compactTools !== false,
  }
  if (
    !Number.isInteger(result.concurrency) ||
    result.concurrency === undefined ||
    result.concurrency < 1 ||
    result.concurrency > 32 ||
    !Number.isInteger(result.maxRevisions) ||
    result.maxRevisions === undefined ||
    result.maxRevisions < 0 ||
    result.maxRevisions > 5
  )
    throw new Error('Invalid concurrency or revisions')
  for (const [key, route] of Object.entries(source.routes ?? {})) {
    if (!/^[a-z][a-z0-9_-]{0,40}$/.test(key)) throw new Error('Invalid task type')
    routes[key] = normalizeRoute(route)
  }
  return result
}

function candidates(
  state: BridgeState,
  settings: BridgeSettings,
  root: string | undefined,
  type: string | undefined,
): ModelCandidate[] {
  const profile = preferences(state, settings, root)
  const lookup = type ?? 'undefined'
  const named = Object.hasOwn(profile.routes, lookup)
  const route = named ? profile.routes[lookup] : profile.executor
  if (!route) throw new Error('Configure an executor or a route for ' + type)
  const { pool, fallback, strategy } = normalizeRoute(route)
  const cursorKey = JSON.stringify([root, named ? lookup : '*'])
  state.cursors ??= {}
  const start =
    strategy === 'random' ? Math.floor(Math.random() * pool.length) : (state.cursors[cursorKey] ?? 0) % pool.length
  state.cursors[cursorKey] = start + 1
  // A named route with no separate reserve may use the configured executor.
  // Never infer a provider, cross task categories or change a pinned model.
  if (named && !fallback.length && profile.executor) {
    const reserve = normalizeRoute(profile.executor)
    fallback.push(...reserve.pool, ...reserve.fallback)
  }
  return [...pool.slice(start), ...pool.slice(0, start), ...fallback]
}

// Freeze the order once, before a new workspace, checkout or session is allocated.
// Prepare only the first viable choice. A controller can still reject it locally.
export async function prepareRoute(
  ctx: HostContext,
  state: BridgeState,
  settings: BridgeSettings,
  root: string | undefined,
  options: PrepareRouteOptions,
): Promise<RoutePreparation> {
  const { type, model, reasoningEffort, remaining } = options
  if (!model && !type && !remaining) return { choices: [] }
  const choices: ModelCandidate[] = model ? [{ model }] : remaining ?? candidates(state, settings, root, type)
  const unique = choices.filter((choice, i) => choices.findIndex((c) => c.model === choice.model) === i)
  const skipped: string[] = []
  for (const [i, choice] of unique.entries()) {
    try {
      const prepared: PreparedModel = await prepareModel(ctx, choice.model, reasoningEffort ?? choice.reasoningEffort)
      return { prepared, choices: unique.slice(i), skipped }
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error(String(caught))
      skipped.push(choice.model)
      if (i === unique.length - 1) {
        if (model) throw error
        throw new Error('No available model for ' + String(type) + ' (' + skipped.join(', ') + '). Configure a fallback. ' + error.message)
      }
    }
  }
  throw new Error('No remaining route candidates')
}

export async function routeModel(
  ctx: HostContext,
  state: BridgeState,
  settings: BridgeSettings,
  sessionId: string,
  root: string | undefined,
  options: RouteModelOptions,
): Promise<RouteModelResult> {
  const { prepared, choices, skipped = [] } = options.plan ?? (await prepareRoute(ctx, state, settings, root, options))
  if (!choices.length) return {}
  for (const [i, choice] of choices.entries()) {
    try {
      const appliedModel = await applyModelSpec(
        ctx,
        sessionId,
        choice.model,
        options.reasoningEffort ?? choice.reasoningEffort,
        i === 0 ? prepared : undefined,
      )
      return { appliedModel, remaining: choices.slice(i + 1), skippedModels: skipped.length ? skipped : undefined }
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error(String(caught))
      skipped.push(choice.model)
      if (i === choices.length - 1) throw error
    }
  }
  return {}
}

export function fallbackFor(op: OperationRecord | undefined): RouteRetry | undefined {
  if (
    !op?.endedAt ||
    !op.retryable ||
    op.budgetExceeded ||
    op.cancelRequested ||
    op.busyAtDispatch ||
    op.mode === 'steer' ||
    !op.remaining?.length ||
    op.nextOperationId
  )
    return
  return { remaining: op.remaining, retryOf: op.operationId }
}

export const modelKey = (model: SelectedModel | undefined | null): string =>
  model ? model.provider + '/' + model.model : '(unknown)'
export const dayKey = (now: number | undefined = Date.now()): string => new Date(now).toISOString().slice(0, 10)

// DSH accounts for uncached input and cache reads/writes separately.
export function estimate(
  settings: BridgeSettings,
  model: SelectedModel | undefined | null,
  usage: UsageCounters | undefined | null,
): number | null {
  const rates: PriceRates | undefined = settings.prices?.[modelKey(model)]
  if (!rates || !usage || !Number.isFinite(usage.inputTokens) || !Number.isFinite(usage.outputTokens)) return null
  let amount = 0
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    const count = usage[key + 'Tokens'] ?? 0
    if (!count) continue
    const rate = rates[key] ?? (key.startsWith('cache') ? rates.input : undefined)
    if (rate === undefined || !Number.isFinite(rate) || rate < 0 || count < 0) return null
    amount += (count * rate) / 1e6
  }
  return amount
}

export function checkBudget(state: BridgeState, settings: BridgeSettings, limit: number | null | undefined): void {
  if (limit != null && (!Number.isFinite(limit) || limit <= 0)) throw new Error('budget must be positive')
  if (settings.taskBudget === 0) throw new Error('Task budget is zero')
  if (settings.dailyBudget != null && (state.daily?.[dayKey()] ?? 0) >= settings.dailyBudget) {
    throw new Error('Daily estimated spending limit reached')
  }
}

export function account(state: BridgeState, settings: BridgeSettings, op: OperationRecord): void {
  const day = dayKey(op.endedAt)
  state.daily ??= {}
  state.daily[day] = (state.daily[day] ?? 0) + (op.estimatedCost ?? 0)
  state.dailyUnpriced ??= {}
  if (op.estimatedCost == null && !op.retryable && op.status !== 'aborted')
    state.dailyUnpriced[day] = (state.dailyUnpriced[day] ?? 0) + 1
  for (const date of Object.keys(state.daily)) {
    if (date < dayKey(Date.now() - 31 * 86400000)) {
      delete state.daily[date]
      delete state.dailyUnpriced[date]
    }
  }
  if (op.estimatedCost != null && op.estimatedCost >= (op.budget ?? Infinity)) op.budgetExceeded = true
  const flow = op.workflowId === undefined ? undefined : state.workflows.get(op.workflowId)
  if (!flow) return
  flow.spent = (flow.spent ?? 0) + (op.estimatedCost ?? 0)
  if (op.estimatedCost == null && !op.retryable && op.status !== 'aborted') flow.unpriced = (flow.unpriced ?? 0) + 1
  if (flow.budget != null && (flow.spent >= flow.budget || flow.unpriced)) {
    flow.budgetExceeded = true
    op.budgetExceeded = true
  }
}

export function usageReport(state: BridgeState, settings: BridgeSettings, args: UsageReportArgs = {}): UsageReport {
  const { root, type, model, day } = args
  const groups = new Map<string, UsageAccumulator>()
  for (const op of state.operations.values()) {
    if (!op.endedAt || ['rejected', 'cancelled'].includes(op.status ?? '')) continue
    if ((day && dayKey(op.endedAt) !== day) || (root && root !== op.root) || (type && type !== op.type)) continue
    const name = modelKey(op.model)
    if (model && name !== model) continue
    const key = JSON.stringify([op.root, op.type, name])
    let row = groups.get(key)
    if (row === undefined) {
      row = {
        root: op.root,
        type: op.type,
        model: name,
        count: 0,
        durationMs: 0,
        estimatedCost: 0,
        unpriced: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
      }
      groups.set(key, row)
    }
    row.count++
    row.durationMs += op.durationMs ?? 0
    if (op.estimatedCost == null) row.unpriced++
    else row.estimatedCost += op.estimatedCost
    const u = op.usage ?? {}
    for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const)
      row[field] += u[field] ?? 0
    row.totalTokens +=
      u.totalTokens ??
      (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
  }
  const today = dayKey()
  const todayUnpriced = state.dailyUnpriced?.[today] ?? 0
  const todayPriced = state.daily?.[today] ?? 0
  return {
    groups: [...groups.values()].map((row): UsageGroup =>
      row.unpriced
        ? { ...row, estimatedCost: null, pricedSubtotal: row.unpriced < row.count ? row.estimatedCost : null }
        : row,
    ),
    currency: settings.currency ?? 'USD',
    today: todayUnpriced ? null : todayPriced,
    todayUnpriced,
    ...(todayUnpriced && todayPriced ? { todayPricedSubtotal: todayPriced } : {}),
    dailyBudget: settings.dailyBudget ?? null,
    retainedOperations: state.operations.size,
  }
}
