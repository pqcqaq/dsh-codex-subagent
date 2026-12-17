// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MAX_BLOCKING_SECONDS, MAX_RESULT_CHARS, MAX_WAIT_SECONDS } from './constants.js'
import Schema from '@deepseek-ai/schemastery'
import type {
  BridgeSettings,
  ModelCandidate,
  OrchestrationMode,
  PreferencesInput,
  PriceRates,
  RouteCandidateInput,
  RouteInput,
  RouteStrategy,
} from './types.js'
import { isJsonObject, type JsonValue } from './utils.js'

export const DEFAULTS: BridgeSettings = {
  enabled: true,
  dashboard: false,
  orchestrator: {},
  routes: {},
  projectRoutes: {},
  prices: {},
  currency: 'USD',
  dailyBudget: null,
  taskBudget: null,
  worktreeRoot: join(homedir(), '.codex', 'worktrees'),
  port: 47821,
  endpointFile: join(homedir(), '.dsh', 'codex-subagent', 'endpoint.json'),
  maxResultChars: MAX_RESULT_CHARS,
  readWaitSeconds: 45,
  assumeDefaults: true,
  assumptionPolicy: '',
  taskTimeoutSeconds: MAX_BLOCKING_SECONDS,
  waitTimeoutMs: MAX_BLOCKING_SECONDS * 1000,
  maxWorkers: 12,
  workerTtlMs: 24 * 60 * 60 * 1000,
  maxHops: 1,
  dispatchPerMinute: 10,
  dispatchWindowMs: 60000,
  workersFile: join(homedir(), '.dsh', 'codex-subagent', 'workers.json'),
  approvals: true,
  approvalTimeoutSeconds: 600,
}

/** True for one of the four orchestration modes accepted by configuration. */
export function isOrchestrationMode(value: JsonValue | undefined): value is OrchestrationMode {
  return value === 'auto' || value === 'off' || value === 'manual' || value === 'strict'
}

/**
 * Validate a route candidate from JSON configuration.
 *
 * A candidate is either a bare model id or `{ model, reasoningEffort? }`.
 * Configuration that does not match the candidate shape is ignored by the
 * settings normaliser (it is rejected later when the route is actually used).
 */
function toModelCandidate(value: JsonValue): ModelCandidate | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : { model: value }
  if (!isJsonObject(value)) return undefined
  if (typeof value.model !== 'string' || value.model.trim() === '') return undefined
  const reasoningEffort = value.reasoningEffort
  if (reasoningEffort !== undefined && typeof reasoningEffort !== 'string') return undefined
  return { model: value.model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}

function toRouteCandidateInput(value: JsonValue): RouteCandidateInput | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value
  return toModelCandidate(value)
}

function toRouteStrategy(value: JsonValue | undefined): RouteStrategy | undefined {
  return value === 'random' || value === 'round_robin' ? value : undefined
}

/**
 * Validate one route from JSON configuration and rebuild it as a
 * `RouteInput`. Arrays are shorthand for `{ pool: [...] }`; objects may hold
 * a candidate pool, a fallback pool and a strategy. Returns `undefined` for
 * values that do not conform so a malformed leg never reaches the router.
 */
function toRouteInput(value: JsonValue): RouteInput | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value
  if (Array.isArray(value)) {
    const pool: RouteCandidateInput[] = []
    for (const entry of value) {
      const candidate = toRouteCandidateInput(entry)
      if (candidate === undefined) return undefined
      pool.push(candidate)
    }
    return pool.length === 0 || pool.length > 32 ? undefined : pool
  }
  if (!isJsonObject(value)) return undefined
  const rawPool = value.pool ?? [value]
  if (!Array.isArray(rawPool) || rawPool.length === 0 || rawPool.length > 32) return undefined
  const pool: RouteCandidateInput[] = []
  for (const entry of rawPool) {
    const candidate = toRouteCandidateInput(entry)
    if (candidate === undefined) return undefined
    pool.push(candidate)
  }
  const rawFallback = value.fallback ?? []
  if (!Array.isArray(rawFallback) || rawFallback.length > 32) return undefined
  const fallback: RouteCandidateInput[] = []
  for (const entry of rawFallback) {
    const candidate = toRouteCandidateInput(entry)
    if (candidate === undefined) return undefined
    fallback.push(candidate)
  }
  const strategy = toRouteStrategy(value.strategy)
  return {
    pool,
    ...(fallback.length === 0 ? {} : { fallback }),
    ...(strategy === undefined ? {} : { strategy }),
  }
}

/** Validate a `{ routeName: route }` map from configuration. */
function toRouteMap(value: JsonValue): Record<string, RouteInput> {
  const routes: Record<string, RouteInput> = {}
  if (!isJsonObject(value)) return routes
  for (const [name, entry] of Object.entries(value)) {
    const route = toRouteInput(entry)
    if (route !== undefined) routes[name] = route
  }
  return routes
}

/** Validate a `{ directory: { routeName: route } }` map from configuration. */
function toProjectRoutes(value: JsonValue): Record<string, Record<string, RouteInput>> {
  const routes: Record<string, Record<string, RouteInput>> = {}
  if (!isJsonObject(value)) return routes
  for (const [directory, entries] of Object.entries(value)) {
    if (!isJsonObject(entries)) continue
    routes[directory] = toRouteMap(entries)
  }
  return routes
}

/** Validate a `{ modelKey: rates }` map from configuration. */
function toPriceMap(value: JsonValue): Record<string, PriceRates> {
  const prices: Record<string, PriceRates> = {}
  if (!isJsonObject(value)) return prices
  for (const [model, entry] of Object.entries(value)) {
    if (!isJsonObject(entry)) continue
    const { input, output, cacheRead, cacheWrite } = entry
    if (input !== undefined && typeof input !== 'number') continue
    if (output !== undefined && typeof output !== 'number') continue
    if (cacheRead !== undefined && typeof cacheRead !== 'number') continue
    if (cacheWrite !== undefined && typeof cacheWrite !== 'number') continue
    prices[model] = {
      ...(input === undefined ? {} : { input }),
      ...(output === undefined ? {} : { output }),
      ...(cacheRead === undefined ? {} : { cacheRead }),
      ...(cacheWrite === undefined ? {} : { cacheWrite }),
    }
  }
  return prices
}

/** Validate the free-form orchestration block from configuration. */
function toPreferences(value: JsonValue): Partial<PreferencesInput> {
  const preferences: Partial<PreferencesInput> = {}
  if (!isJsonObject(value)) return preferences
  const { mode, planner, executor, routes, concurrency, maxRevisions, independentReview, escalate, compactTools } = value
  if (mode !== undefined && mode !== null) {
    if (!isOrchestrationMode(mode)) throw new Error('Invalid orchestration mode')
    preferences.mode = mode
  }
  if (planner !== undefined) {
    if (planner === 'caller') preferences.planner = 'caller'
    else {
      const candidate = toRouteCandidateInput(planner)
      if (candidate !== undefined) preferences.planner = candidate
    }
  }
  if (executor === null) preferences.executor = null
  else if (executor !== undefined) {
    const route = toRouteInput(executor)
    if (route !== undefined) preferences.executor = route
  }
  if (routes !== undefined) preferences.routes = toRouteMap(routes)
  if (typeof concurrency === 'number' && Number.isFinite(concurrency)) preferences.concurrency = concurrency
  if (typeof maxRevisions === 'number' && Number.isFinite(maxRevisions)) preferences.maxRevisions = maxRevisions
  if (typeof independentReview === 'boolean') preferences.independentReview = independentReview
  if (typeof escalate === 'boolean') preferences.escalate = escalate
  if (typeof compactTools === 'boolean') preferences.compactTools = compactTools
  return preferences
}

/** Validate bridge configuration and apply defaults. */
export function resolveSettings(config: JsonValue | undefined): BridgeSettings {
  const merged: BridgeSettings = { ...DEFAULTS }
  const entries: [string, JsonValue][] = isJsonObject(config) ? Object.entries(config) : []
  for (const [key, value] of entries) {
    if (key === 'dashboard') merged.dashboard = value === true || value === 'true'
    if (key === 'orchestrator' && value !== null && typeof value === 'object' && !Array.isArray(value)) merged.orchestrator = toPreferences(value)
    if (key === 'routes' && value !== null && typeof value === 'object' && !Array.isArray(value)) merged.routes = toRouteMap(value)
    if (key === 'projectRoutes' && value !== null && typeof value === 'object' && !Array.isArray(value)) merged.projectRoutes = toProjectRoutes(value)
    if (key === 'prices' && value !== null && typeof value === 'object' && !Array.isArray(value)) merged.prices = toPriceMap(value)
    if (key === 'currency' && typeof value === 'string' && /^[A-Z]{3}$/.test(value)) merged.currency = value
    if (key === 'worktreeRoot' && typeof value === 'string' && value) merged.worktreeRoot = expandHome(value)
    if ((key === 'dailyBudget' || key === 'taskBudget') && value != null) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(key + ' must be a nonnegative amount')
      merged[key] = value
    }
    if (key === 'port') {
      const port = Number(value)
      if (Number.isInteger(port) && port > 0 && port < 65536) merged.port = port
      continue
    }
    if (key === 'enabled') {
      merged.enabled = value === true || value === 'true'
      continue
    }
    if (key === 'endpointFile' && typeof value === 'string' && value !== '') merged.endpointFile = expandHome(value)
    if (key === 'maxResultChars') {
      const chars = Number(value)
      if (Number.isFinite(chars) && chars > 0) merged.maxResultChars = chars
    }
    if (key === 'readWaitSeconds') {
      const seconds = Number(value)
      if (Number.isFinite(seconds) && seconds >= 0) merged.readWaitSeconds = Math.min(MAX_WAIT_SECONDS, seconds)
    }
    if (key === 'assumeDefaults') {
      merged.assumeDefaults = value === true || value === 'true'
      continue
    }
    if (key === 'assumptionPolicy' && typeof value === 'string') {
      merged.assumptionPolicy = value.trim()
      continue
    }
    if (key === 'workersFile' && typeof value === 'string' && value !== '') merged.workersFile = expandHome(value)
    if (key === 'approvals') {
      merged.approvals = value === true || value === 'true'
      continue
    }
    if (key === 'approvalTimeoutSeconds') {
      const seconds = Number(value)
      if (Number.isFinite(seconds) && seconds > 0) merged.approvalTimeoutSeconds = Math.min(86400, Math.max(1, seconds))
    }
    if (key === 'maxHops') {
      const hops = Number(value)
      if (Number.isInteger(hops) && hops >= 0) merged.maxHops = hops
    }
    if (key === 'dispatchPerMinute') {
      const count = Number(value)
      if (Number.isInteger(count) && count > 0) merged.dispatchPerMinute = count
    }
    if (key === 'dispatchWindowMs') {
      const ms = Number(value)
      if (Number.isFinite(ms) && ms > 0) merged.dispatchWindowMs = ms
    }
    if (key === 'workerTtlMs') {
      const ms = Number(value)
      if (Number.isFinite(ms) && ms > 0) merged.workerTtlMs = ms
    }
    if (key === 'maxWorkers') {
      const count = Number(value)
      if (Number.isInteger(count) && count > 0) merged.maxWorkers = count
    }
    if (key === 'waitTimeoutMs') {
      const ms = Number(value)
      if (Number.isFinite(ms) && ms > 0) merged.waitTimeoutMs = Math.min(MAX_BLOCKING_SECONDS * 1000, Math.max(1000, ms))
    }
    if (key === 'taskTimeoutSeconds') {
      const seconds = Number(value)
      if (Number.isFinite(seconds) && seconds > 0) merged.taskTimeoutSeconds = Math.min(MAX_BLOCKING_SECONDS, seconds)
    }
  }
  const mode: JsonValue | undefined = merged.orchestrator.mode
  if (mode != null && !isOrchestrationMode(mode)) throw new Error('Invalid orchestration mode')
  return merged
}

/**
 * Expand a leading `~`.
 * @param path - configured path.
 * @returns the absolute path.
 */

export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

// DSH reads this schema when it renders the plugin configuration and before
// loading the bundle. Keep it permissive for the free-form orchestration maps:
// resolveSettings performs the remaining normalisation and compatibility rules
// (including legacy string-valued booleans).
const switchSchema = Schema.union([Schema.boolean(), Schema.const('true'), Schema.const('false')])
export const Config = Schema.object({
  enabled: switchSchema.description('启用 MCP 服务与任务桥接'),
  dashboard: switchSchema.description('在对话输入框旁显示任务面板入口'),
  approvals: switchSchema.description('将 DSH 审批请求转交给当前 Codex 会话'),
  orchestrator: Schema.any().description('原生设置页使用的默认分工、模型池与预算配置'),
  routes: Schema.any().description('按任务类型的兼容路由映射'),
  projectRoutes: Schema.any().description('按项目覆盖的路由映射'),
  prices: Schema.any().description('自定义模型价格表'),
  currency: Schema.string().description('预算币种，三位 ISO 代码'),
  dailyBudget: Schema.number().description('每日预算上限，留空表示不限制'),
  taskBudget: Schema.number().description('单任务预算上限，留空表示不限制'),
  worktreeRoot: Schema.string().description('隔离工作树根目录'),
  port: Schema.number().description('本地桥接端口，仅监听 127.0.0.1'),
  endpointFile: Schema.string().description('端点与短期凭据文件位置'),
  workersFile: Schema.string().description('任务记录文件位置'),
  maxResultChars: Schema.number().description('单次返回的最大字符数'),
  readWaitSeconds: Schema.number().description('读取结果的等待秒数'),
  assumeDefaults: switchSchema.description('允许任务使用声明过的默认假设'),
  assumptionPolicy: Schema.string().description('额外的假设处理说明'),
  taskTimeoutSeconds: Schema.number().description('任务执行的默认超时秒数'),
  waitTimeoutMs: Schema.number().description('等待结果的超时毫秒数'),
  maxWorkers: Schema.number().description('同时运行的最大子代理数'),
  workerTtlMs: Schema.number().description('历史任务记录的保留毫秒数'),
  maxHops: Schema.number().description('允许转派的最大层数'),
  dispatchPerMinute: Schema.number().description('每分钟最多派发次数'),
  dispatchWindowMs: Schema.number().description('派发限流窗口毫秒数'),
  approvalTimeoutSeconds: Schema.number().description('审批等待秒数'),
}).description('DSH Codex Subagent 桥接与自动分工配置')
