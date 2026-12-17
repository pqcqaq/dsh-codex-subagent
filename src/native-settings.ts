/**
 * First-party settings surface for DSH.
 *
 * The route stays registered while the bridge is disabled so the switch that
 * disabled it can be found again. Configuration changes go through DSH's
 * configEditor, which validates and hot-reloads the plugin; we never rewrite a
 * profile file by hand.
 */
import { normalizeRoute, preferences, validatePreferences, modes } from './routing.js'
import { createBridgeState } from './registry.js'
import { resolveSettings } from './settings.js'

type JsonPrimitive = string | number | boolean | null
interface ConfigObject { [key: string]: ConfigValue }
type ConfigValue = JsonPrimitive | ConfigObject | ConfigValue[]
type ErrorLike = Error | string | number | boolean | null | undefined | { message?: string }
interface CandidateValue { model: string; reasoningEffort?: string }
interface RouteValue { pool: CandidateValue[]; fallback: CandidateValue[]; strategy: string }
interface CatalogEffort { id: string; name?: string; description?: string }
interface ProviderRow { id?: string; name?: string }
interface ModelRow { id: string; name?: string; description?: string }
interface ModelInfo {
  reasoning?: { efforts?: CatalogEffort[]; defaultEffort?: string }
  context?: { contextWindow?: number }
}
interface ProviderInfo { id: string; name: string }
interface CatalogModel {
  key: string
  provider: string
  providerName: string
  id: string
  name: string
  description?: string
  contextWindow?: number
  efforts: CatalogEffort[]
  defaultEffort?: string
  metadataResolved: boolean
}
interface CatalogWarning { provider: string; message: string }
interface ModelCatalog { providers: ProviderInfo[]; models: CatalogModel[]; warnings: CatalogWarning[] }
interface WorkspaceRow { id?: string; path?: string; title?: string }
interface WorkspaceInfo { id: string; path: string; title: string }
interface LlmService {
  listProviders(): Promise<ProviderRow[]> | ProviderRow[]
  listModels(providerId: string): Promise<ModelRow[]> | ModelRow[]
  resolveModelInfo?(providerId: string, modelId: string): Promise<ModelInfo | null> | ModelInfo | null
}
interface WorkspaceRegistry { list(): WorkspaceRow[] }
interface ConfigEntry { options?: { config?: ConfigValue }; config?: ConfigValue }
interface ConfigEditor {
  edit(entry: ConfigEntry, change: (current: ConfigValue | undefined) => ConfigObject): ConfigValue | string | undefined | Promise<ConfigValue | string | undefined>
}
/** The narrow DSH service surface used by the settings route. */
export interface NativeSettingsContext {
  get?(service: string): object | undefined
  configEditor?: ConfigEditor
  fiber?: { entry?: ConfigEntry }
  llm?: LlmService
  workspaceRegistry?: WorkspaceRegistry
  config?: ConfigValue
}
interface CatalogOptions { timeoutMs?: number }
interface SaveNativeSettingsArgs { changes?: ConfigValue; config?: ConfigValue; revision?: string }
type NumericSettingKey =
  | 'concurrency' | 'maxRevisions' | 'port' | 'maxResultChars' | 'readWaitSeconds'
  | 'taskTimeoutSeconds' | 'maxWorkers' | 'workerTtlMs' | 'maxHops'
  | 'dispatchPerMinute' | 'dispatchWindowMs' | 'approvalTimeoutSeconds'
const ROUTE_TYPES = [
  { id: 'coding', zh: '编码实现', en: 'Coding' },
  { id: 'ui', zh: '界面与视觉', en: 'Interface' },
  { id: 'documentation', zh: '文档写作', en: 'Documentation' },
  { id: 'review', zh: '代码审查', en: 'Review' },
  { id: 'complex', zh: '难题攻关', en: 'Complex work' },
  { id: 'research', zh: '调研分析', en: 'Research' },
]

const STRATEGIES = [
  { id: 'round_robin', zh: '轮询', en: 'Round robin' },
  { id: 'random', zh: '随机', en: 'Random' },
]

const NUMERIC_LIMITS = {
  concurrency: [1, 32],
  maxRevisions: [0, 5],
  port: [1, 65535],
  maxResultChars: [500, 500000],
  readWaitSeconds: [1, 300],
  taskTimeoutSeconds: [5, 3600],
  maxWorkers: [1, 128],
  workerTtlMs: [60000, 30 * 24 * 60 * 60 * 1000],
  maxHops: [0, 16],
  dispatchPerMinute: [1, 10000],
  dispatchWindowMs: [1000, 3600000],
  approvalTimeoutSeconds: [1, 3600],
}

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
}

const json = (value: ConfigValue | object, status = 200): Response => new Response(JSON.stringify(value), { status, headers: HEADERS })
const cleanError = (error: ErrorLike): string => {
  const message = typeof error === 'object' && error !== null && 'message' in error ? error.message : error
  return String(message).slice(0, 500)
}
const isObject = (value: object | JsonPrimitive | undefined): value is ConfigObject => value !== null && typeof value === 'object' && !Array.isArray(value)

function withTimeout<T>(promise: Promise<T> | T, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error('读取模型目录超时')), ms)
    }),
  ])
}

/**
 * Read provider/model capabilities rather than hardcoding a model menu.
 * Providers can fail independently; a broken third-party provider must never
 * make the rest of the settings page unusable.
 */
export async function readModelCatalog(ctx: NativeSettingsContext | undefined, { timeoutMs = 6000 }: CatalogOptions = {}): Promise<ModelCatalog> {
  const llm = (ctx?.get?.('llm') ?? ctx?.llm) as LlmService | undefined
  const providers: ProviderInfo[] = []
  const models: CatalogModel[] = []
  const warnings: CatalogWarning[] = []
  if (!llm?.listProviders || !llm?.listModels) {
    return { providers, models, warnings: [{ provider: '', message: '当前 DSH 未提供模型目录，将保留已配置的模型。' }] }
  }
  let listed: ProviderRow[] = []
  try {
    listed = await withTimeout(llm.listProviders(), timeoutMs)
  } catch (error) {
    return { providers, models, warnings: [{ provider: '', message: cleanError(error as ErrorLike) }] }
  }
  for (const item of listed ?? []) {
    const providerId = String(item?.id ?? '')
    if (!providerId) continue
    const provider = { id: providerId, name: String(item?.name ?? providerId) }
    providers.push(provider)
    let rows: ModelRow[]
    try {
      rows = await withTimeout(llm.listModels(providerId), timeoutMs)
    } catch (error) {
      warnings.push({ provider: providerId, message: `无法读取模型：${cleanError(error as ErrorLike)}` })
      continue
    }
    rows = Array.isArray(rows) ? rows : []
    const infos: Array<ModelInfo | null> = await Promise.all(
      rows.map(async row => {
        if (typeof llm.resolveModelInfo !== 'function') return null
        try {
          return await withTimeout(llm.resolveModelInfo(providerId, row.id), Math.min(timeoutMs, 5000))
        } catch {
          return null
        }
      }),
    )
    rows.forEach((row, index) => {
      const id = String(row?.id ?? '')
      if (!id) return
      const info = infos[index]
      const efforts = (info?.reasoning?.efforts ?? []).map(e => ({
        id: String(e.id),
        name: String(e.name ?? e.id),
        ...(e.description ? { description: String(e.description) } : {}),
      })).filter(e => e.id)
      models.push({
        key: providerId + '/' + id,
        provider: providerId,
        providerName: provider.name,
        id,
        name: String(row?.name ?? id),
        ...(row?.description ? { description: String(row.description) } : {}),
        ...(info?.context?.contextWindow != null ? { contextWindow: info.context.contextWindow } : {}),
        efforts,
        ...(info?.reasoning?.defaultEffort ? { defaultEffort: String(info.reasoning.defaultEffort) } : {}),
        metadataResolved: info != null,
      })
    })
  }
  return { providers, models, warnings }
}

function safeCandidate(value: ConfigValue | CandidateValue | undefined): CandidateValue | null {
  if (typeof value === 'string') return { model: value.trim() }
  if (!isObject(value) || typeof value.model !== 'string' || !value.model.trim()) return null
  const effort = typeof value.reasoningEffort === 'string' && value.reasoningEffort.trim() ? value.reasoningEffort.trim() : undefined
  return { model: value.model.trim(), ...(effort ? { reasoningEffort: effort } : {}) }
}

function safeRoute(value: object | JsonPrimitive | undefined) {
  if (value == null) return null
  try {
    const route = normalizeRoute(value as Parameters<typeof normalizeRoute>[0]) as RouteValue
    return {
      pool: route.pool.map(item => safeCandidate(item as CandidateValue)).filter((item): item is CandidateValue => item !== null),
      fallback: route.fallback.map(item => safeCandidate(item as CandidateValue)).filter((item): item is CandidateValue => item !== null),
      strategy: route.strategy,
    }
  } catch {
    return null
  }
}

/** Serialisable view of what this plugin will actually use for a fresh project. */
export function editablePreferences(settings: ReturnType<typeof resolveSettings>) {
  const raw = preferences(createBridgeState(), settings, undefined)
  const planner = raw.planner === 'caller' ? 'caller' : safeCandidate(raw.planner) ?? 'caller'
  const routes: Record<string, RouteValue> = {}
  for (const [key, value] of Object.entries(raw.routes ?? {})) {
    const route = safeRoute(value)
    if (route) routes[key] = route
  }
  const concurrency = Number.isInteger(Number(raw.concurrency)) ? Math.min(32, Math.max(1, Number(raw.concurrency))) : 8
  const maxRevisions = Number.isInteger(Number(raw.maxRevisions)) ? Math.min(5, Math.max(0, Number(raw.maxRevisions))) : 1
  return {
    mode: typeof raw.mode === 'string' && modes.includes(raw.mode) ? raw.mode : 'auto',
    planner,
    executor: safeRoute(raw.executor),
    routes,
    concurrency,
    maxRevisions,
    independentReview: raw.independentReview === true,
    escalate: raw.escalate === true,
    compactTools: raw.compactTools !== false,
  }
}

function readWorkspaces(ctx: NativeSettingsContext): WorkspaceInfo[] {
  try {
    const registry = (ctx?.get?.('workspaceRegistry') ?? ctx?.workspaceRegistry) as WorkspaceRegistry | undefined
    const rows = typeof registry?.list === 'function' ? registry.list() : []
    if (!Array.isArray(rows)) return []
    const seen = new Set<string>()
    return rows.flatMap(row => {
      const path = typeof row?.path === 'string' ? row.path : ''
      if (!path || seen.has(path)) return []
      seen.add(path)
      return [{ id: String(row.id ?? ''), path, title: String(row.title ?? '') }]
    })
  } catch {
    return []
  }
}

function rawConfig(ctx: NativeSettingsContext): ConfigObject {
  const entry = ctx?.fiber?.entry
  const config = entry?.options?.config ?? entry?.config ?? ctx?.config ?? {}
  return isObject(config) ? config : {}
}

/** Everything needed to paint the page in one round trip. */
export async function settingsSnapshot(ctx: NativeSettingsContext, { timeoutMs = 6000 }: CatalogOptions = {}) {
  const raw = rawConfig(ctx)
  const settings = resolveSettings(raw)
  const catalog: ModelCatalog = await readModelCatalog(ctx, { timeoutMs })
  let currencies = ['USD', 'CNY', 'EUR', 'GBP', 'JPY', 'AUD', 'CAD', 'CHF', 'HKD', 'SGD']
  try {
    const all = Intl.supportedValuesOf('currency')
    if (Array.isArray(all) && all.length) currencies = all
  } catch {}
  if (!currencies.includes(settings.currency)) currencies = [settings.currency, ...currencies]
  return {
    ok: true,
    revision: JSON.stringify(raw),
    raw,
    effective: {
      enabled: settings.enabled === true,
      dashboard: settings.dashboard === true,
      approvals: settings.approvals === true,
    },
    preferences: editablePreferences(settings),
    budget: {
      currency: settings.currency,
      dailyBudget: settings.dailyBudget ?? null,
      taskBudget: settings.taskBudget ?? null,
      prices: settings.prices ?? {},
    },
    advanced: {
      port: settings.port,
      maxWorkers: settings.maxWorkers,
      taskTimeoutSeconds: settings.taskTimeoutSeconds,
      approvalTimeoutSeconds: settings.approvalTimeoutSeconds,
      readWaitSeconds: settings.readWaitSeconds,
      maxResultChars: settings.maxResultChars,
      workerTtlMs: settings.workerTtlMs,
      maxHops: settings.maxHops,
      dispatchPerMinute: settings.dispatchPerMinute,
      dispatchWindowMs: settings.dispatchWindowMs,
      assumeDefaults: settings.assumeDefaults === true,
      assumptionPolicy: settings.assumptionPolicy ?? '',
      worktreeRoot: settings.worktreeRoot,
    },
    catalog: {
      ...catalog,
      workspaces: readWorkspaces(ctx),
      routeTypes: ROUTE_TYPES,
      strategies: STRATEGIES,
      modes: [
        { id: 'auto', zh: '自动', en: 'Automatic' },
        { id: 'off', zh: '关闭', en: 'Off' },
        { id: 'manual', zh: '仅手动', en: 'Explicit only' },
        { id: 'strict', zh: '严格', en: 'Strict' },
      ],
      revisions: [0, 1, 2, 3, 4, 5],
      concurrency: Array.from({ length: 32 }, (_, i) => i + 1),
      currencies,
    },
  }
}

function normalizeBoolean(value: ConfigValue | undefined, label: string): boolean {
  if (value === true || value === 'true') return true
  if (value === false || value === 'false') return false
  throw new Error(`${label} 必须是布尔值`)
}

function optionalBudget(value: ConfigValue | undefined, label: string): number | null {
  if (value == null || value === '') return null
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) throw new Error(`${label} 必须是非负数字`)
  return number
}

function integerIn(value: ConfigValue | undefined, key: NumericSettingKey, label: string): number {
  const number = Number(value)
  const [min, max] = NUMERIC_LIMITS[key]
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${label} 必须在 ${min}–${max} 之间`)
  return number
}

/**
 * Save a list of changes using the DSH profile editor.
 * `revision` is an optimistic concurrency token (the raw config snapshot).
 */
export async function saveNativeSettings(ctx: NativeSettingsContext, args: SaveNativeSettingsArgs | undefined): Promise<{ ok: true; saved: true; revision: string | undefined }> {
  const rawChanges = args?.changes ?? args?.config
  if (!isObject(rawChanges)) throw new Error('没有可保存的配置')
  const changes: ConfigObject = rawChanges
  const editor = (ctx?.get?.('configEditor') ?? ctx?.configEditor) as ConfigEditor | undefined
  const entry = ctx?.fiber?.entry
  if (!editor?.edit || !entry) throw new Error('当前 DSH 版本不支持从插件内保存配置')
  const allowed = new Set([
    'enabled', 'dashboard', 'approvals', 'orchestrator', 'currency', 'dailyBudget', 'taskBudget',
    'port', 'maxWorkers', 'taskTimeoutSeconds', 'approvalTimeoutSeconds', 'readWaitSeconds',
    'maxResultChars', 'workerTtlMs', 'maxHops', 'dispatchPerMinute', 'dispatchWindowMs',
    'assumeDefaults', 'assumptionPolicy',
  ])
  for (const key of Object.keys(changes)) {
    if (!allowed.has(key)) throw new Error(`不支持的设置项：${key}`)
  }
  let editResult: ConfigValue | string | undefined
  try {
    editResult = await editor.edit(entry, current => {
      const base = isObject(current) ? current : {}
      if (typeof args?.revision === 'string' && JSON.stringify(base) !== args.revision) {
        throw new Error('设置已在别处更新，请刷新后再保存')
      }
      const next: ConfigObject = { ...base }
      for (const key of ['enabled', 'dashboard', 'approvals'] as const) {
        if (Object.hasOwn(changes, key)) next[key] = normalizeBoolean(changes[key], key)
      }
      if (Object.hasOwn(changes, 'orchestrator')) {
        const normalized = validatePreferences(changes.orchestrator as Parameters<typeof validatePreferences>[0])
        // The legacy top-level `routes` map is superseded by the canonical
        // orchestrator routes when settings are saved from this page.
        delete next.routes
        // JSON removes the optional undefined executor for mode=off.
        next.orchestrator = JSON.parse(JSON.stringify(normalized)) as ConfigValue
      }
      if (Object.hasOwn(changes, 'currency')) {
        if (typeof changes.currency !== 'string' || !/^[A-Z]{3}$/.test(changes.currency))
          throw new Error('请选择有效的三位币种代码')
        next.currency = changes.currency
      }
      for (const key of ['dailyBudget', 'taskBudget']) {
        if (Object.hasOwn(changes, key)) next[key] = optionalBudget(changes[key], key)
      }
      const labels: Partial<Record<NumericSettingKey, string>> = {
        port: '桥接端口', maxWorkers: '最大并发任务', taskTimeoutSeconds: '任务超时',
        approvalTimeoutSeconds: '审批超时', readWaitSeconds: '结果读取等待',
        maxResultChars: '最大返回字符数', workerTtlMs: '任务保留时间',
        maxHops: '最大转派层数', dispatchPerMinute: '每分钟派发上限', dispatchWindowMs: '限流窗口',
      }
      for (const key of Object.keys(labels) as NumericSettingKey[]) {
        if (Object.hasOwn(changes, key)) next[key] = integerIn(changes[key], key, labels[key] ?? key)
      }
      if (Object.hasOwn(changes, 'assumeDefaults')) next.assumeDefaults = normalizeBoolean(changes.assumeDefaults, 'assumeDefaults')
      if (Object.hasOwn(changes, 'assumptionPolicy')) {
        if (typeof changes.assumptionPolicy !== 'string' || changes.assumptionPolicy.length > 4000)
          throw new Error('假设处理说明不能超过 4000 个字符')
        next.assumptionPolicy = changes.assumptionPolicy
      }
      // Use the plugin's own normalisation as a final guard. It also handles
      // legacy values that the editor may have inherited.
      resolveSettings(next)
      return next
    })
  } catch (error) {
    throw new Error(cleanError(error as ErrorLike))
  }
  return { ok: true, saved: true, revision: typeof editResult === 'string' ? editResult : undefined }
}

function allowedRequest(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site')
  if (site === 'cross-site') return false
  const origin = request.headers.get('origin')
  if (!origin) return true
  try {
    return new URL(origin).host === request.headers.get('host')
  } catch {
    return false
  }
}

/**
 * Always-on, local-only settings endpoint. GET may be polled by the client
 * after a hot reload; POST uses the authenticated DSH UI session (same-origin)
 * and is intentionally not mounted on the bearer-token MCP endpoint.
 */
export function nativeSettingsRoute(ctx: NativeSettingsContext, { timeoutMs = 6000 }: CatalogOptions = {}) {
  return {
    path: '/api/codex-subagent/settings',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async fetch(request: Request): Promise<Response> {
      if (request.method !== 'GET' && request.method !== 'POST')
        return json({ ok: false, error: 'Method not allowed' }, 405)
      if (!allowedRequest(request)) return json({ ok: false, error: 'Forbidden' }, 403)
      if (request.method === 'GET') {
        try {
          return json(await settingsSnapshot(ctx, { timeoutMs }))
        } catch (error) {
          return json({ ok: false, error: cleanError(error as ErrorLike) }, 500)
        }
      }
      try {
        const body = await request.json() as SaveNativeSettingsArgs | undefined
        const result = await saveNativeSettings(ctx, body)
        return json(result)
      } catch (error) {
        return json({ ok: false, error: cleanError(error as ErrorLike) }, 400)
      }
    },
  }
}
