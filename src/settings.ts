// @ts-nocheck
// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MAX_BLOCKING_SECONDS, MAX_RESULT_CHARS, MAX_WAIT_SECONDS } from './constants.js'
import Schema from '@deepseek-ai/schemastery'

export const DEFAULTS = {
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

/** Validate bridge configuration and apply defaults. */

export function resolveSettings(config) {
  const merged = { ...DEFAULTS }
  for (const [key, value] of Object.entries(config ?? {})) {
    if (key === 'dashboard') merged.dashboard = value === true || value === 'true'
    if (['orchestrator', 'routes', 'projectRoutes', 'prices'].includes(key) && value && typeof value === 'object' && !Array.isArray(value)) merged[key] = value
    if (key === 'currency' && /^[A-Z]{3}$/.test(value)) merged.currency = value
    if (key === 'worktreeRoot' && typeof value === 'string' && value) merged.worktreeRoot = expandHome(value)
    if (['dailyBudget', 'taskBudget'].includes(key) && value != null) {
      if (!Number.isFinite(value) || value < 0) throw new Error(key + ' must be a nonnegative amount')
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
  if (merged.orchestrator.mode != null && !['auto', 'off', 'manual', 'strict'].includes(merged.orchestrator.mode)) throw new Error('Invalid orchestration mode')
  return merged
}

/**
 * Expand a leading `~`.
 * @param path - configured path.
 * @returns the absolute path.
 */

export function expandHome(path) {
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
