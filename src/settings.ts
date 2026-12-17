// @ts-nocheck
// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MAX_BLOCKING_SECONDS, MAX_RESULT_CHARS, MAX_WAIT_SECONDS } from './constants.js'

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
