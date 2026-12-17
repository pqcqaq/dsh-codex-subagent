/**
 * Offline installer / uninstaller / diagnostics for the dsh-codex-subagent DSH bundle.
 *
 * Everything here is intentionally dependency-free (Node built-ins only) so the CLI
 * can run before `npm install` has populated the profile's node_modules. The module
 * is also the transport client used by the CLI (`tools`, `call`, `mcp-call`).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import { access, chmod, cp, lstat, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

export const PACKAGE_NAME = 'dsh-codex-subagent'
/** The published npm distribution is scoped; the installed DSH payload keeps PACKAGE_NAME. */
export const NPM_PACKAGE_NAME = '@pqcqcqc/dsh-codex-subagent'
export const LEGACY_PACKAGE_NAME = 'dsh-subagent-bridge'
export const LEGACY_ROW_ID = 'subagent-bridge'
export const LEGACY_MCP_NAME = 'dsh-bridge'
export const DEFAULT_PROFILE = 'desktop'
export const DEFAULT_PORT = 47831
export const DEFAULT_MCP_NAME = 'dsh-codex-subagent'
export const ROW_ID = 'codex-subagent'
export const DEFAULT_MODE = 'auto'
/** Kept in sync with src/codex-hooks.ts: the panel computes this folder itself. */
export const HOOK_DIR_NAME = 'dsh-codex-subagent'
export const LEGACY_HOOK_DIR_NAME = 'dsh-subagent-bridge'
export const HOOK_MARKER = ' --dsh-bridge-hook-v1'
export const HOOK_MATCHER =
  '^(Bash|apply_patch|Edit|Write|spawn_agent|Agent|mcp__.+__dsh_(spawn|task|dispatch|batch|followup))$'
export const HOOK_EVENTS = ['UserPromptSubmit', 'PreToolUse'] as const
export type HookEventName = (typeof HOOK_EVENTS)[number]
export const HOOK_STATUS_MESSAGES: Record<HookEventName, string> = {
  UserPromptSubmit: 'DSH · 读取编排策略',
  PreToolUse: 'DSH · 检查执行方式',
}
export const WRAPPER_NAME = 'dsh-codex-hook.cmd'
export const LEGACY_WRAPPER_NAME = 'dsh-bridge-hook.cmd'

export interface ScopeOptions {
  dshHome?: string
  profile?: string
  codexHome?: string
  stateDir?: string
  endpointFile?: string
  mcpName?: string
  packageRoot?: string
}

export interface InstallOptions extends ScopeOptions {
  port?: number | string
  hooks?: boolean
  mcp?: boolean
  replace?: boolean
  force?: boolean
}

export interface ResolvedScope {
  dshHome: string
  profile: string
  profileDir: string
  codexHome: string
  stateDir: string
  endpointFile: string
  workersFile: string
  mcpName: string
  targetDir: string
}

// ---------------------------------------------------------------------------
// JSON and error helpers
// ---------------------------------------------------------------------------

type JsonPrimitive = string | number | boolean | null
/** Any value that can appear in JSON text. */
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
/** A JSON object value. */
export type JsonObject = { [key: string]: JsonValue }

function isObject(value: JsonValue | null | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Like `isObject`, but also accepts values statically typed as `object` (for example class instances). */
function isRecord(value: JsonValue | object | null | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Narrow an arbitrary thrown value to a Node error carrying a string `code` (e.g. `ENOENT`). */
function isErrorWithCode<T>(value: T): value is T & { code: string } {
  return typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string'
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

export function expandHomePath(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

function firstLine(text: string | null | undefined, max = 100): string {
  const line = String(text ?? '').split(/\r?\n/).find((part) => part.trim() !== '') ?? ''
  const clean = line.replace(/\s+/g, ' ').trim()
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (isErrorWithCode(error) && error.code === 'ENOENT') return false
    throw error
  }
}

/** Read a configuration file, refusing symlinks and non-regular files. */
async function readRegular(path: string): Promise<Buffer | null> {
  let stat: Stats
  try {
    stat = await lstat(path)
  } catch (error) {
    if (isErrorWithCode(error) && error.code === 'ENOENT') return null
    throw error
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`refusing to read non-regular file: ${path}`)
  return readFile(path)
}

async function readRegularText(path: string): Promise<string | null> {
  const data = await readRegular(path)
  return data === null ? null : data.toString('utf8')
}

async function atomicWrite(path: string, data: string | Buffer, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.tmp-' + randomUUID()
  try {
    await writeFile(temporary, data, { mode })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

function safeMessage<T>(error: T): string {
  return error instanceof Error ? error.message : String(error)
}

export function timestampForPath(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-')
}

// ---------------------------------------------------------------------------
// Package / payload discovery
// ---------------------------------------------------------------------------

export interface ResolvedPayload {
  payloadDir: string
  manifest: PackageManifest
  version: string
}

/** The subset of package.json fields this installer reads. */
export interface PackageManifest {
  name?: string
  version?: string
  main?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

function stringMap(value: JsonValue | undefined): Record<string, string> | undefined {
  if (!isObject(value)) return undefined
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) if (typeof entry === 'string') out[key] = entry
  return out
}

async function manifestAt(dir: string): Promise<PackageManifest | null> {
  try {
    const parsed: JsonValue = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    if (!isObject(parsed)) return null
    const manifest: PackageManifest = {}
    if (typeof parsed.name === 'string') manifest.name = parsed.name
    if (typeof parsed.version === 'string') manifest.version = parsed.version
    if (typeof parsed.main === 'string') manifest.main = parsed.main
    const dependencies = stringMap(parsed.dependencies)
    if (dependencies) manifest.dependencies = dependencies
    const optionalDependencies = stringMap(parsed.optionalDependencies)
    if (optionalDependencies) manifest.optionalDependencies = optionalDependencies
    return manifest
  } catch {
    return null
  }
}

/**
 * Locate the built payload that gets copied into `<profile>/node_modules/dsh-codex-subagent`.
 *
 * Layouts supported:
 *  - development checkout: `<repo>/dist` (its package.json is the self-contained manifest)
 *  - installed bundle:     `<repo>/dist` contents are installed at the package root, so the
 *                          package root itself is the payload (with its own `dist` absent)
 *  - explicit `packageRoot` may point at either the repo root or the payload directory.
 */
export async function resolvePayload(explicitRoot?: string): Promise<ResolvedPayload> {
  const candidates: string[] = []
  if (explicitRoot) candidates.push(resolve(expandHomePath(explicitRoot)))
  if (process.env.DSH_CODEX_SUBAGENT_PACKAGE_ROOT) candidates.push(resolve(expandHomePath(process.env.DSH_CODEX_SUBAGENT_PACKAGE_ROOT)))
  let start = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth++) {
    candidates.push(start)
    const parent = dirname(start)
    if (parent === start) break
    start = parent
  }
  for (const candidate of candidates) {
    const rootManifest = await manifestAt(candidate)
    if (!rootManifest || (rootManifest.name !== PACKAGE_NAME && rootManifest.name !== NPM_PACKAGE_NAME)) continue
    // A checkout/root that contains a built self-contained dist: use dist as payload.
    const nested = join(candidate, 'dist')
    const nestedManifest = await manifestAt(nested)
    if (nestedManifest && nestedManifest.name === PACKAGE_NAME && (await pathExists(join(nested, 'index.js'))) && (await pathExists(join(nested, 'src', 'cli.js')))) {
      return { payloadDir: nested, manifest: nestedManifest, version: String(nestedManifest.version ?? '0.0.0') }
    }
    const main = typeof rootManifest.main === 'string' ? rootManifest.main : './index.js'
    if (await pathExists(join(candidate, main))) {
      return { payloadDir: candidate, manifest: rootManifest, version: String(rootManifest.version ?? '0.0.0') }
    }
  }
  throw new Error('cannot locate a built dsh-codex-subagent payload; run `npm run build` first')
}

async function validatePayload(payload: ResolvedPayload, needHooks: boolean): Promise<void> {
  const required = ['package.json', 'index.js', 'src/cli.js']
  if (needHooks) required.push('src/codex-hook.js')
  const missing: string[] = []
  for (const rel of required) if (!(await pathExists(join(payload.payloadDir, rel)))) missing.push(rel)
  if (missing.length) {
    throw new Error(`built payload at ${payload.payloadDir} is incomplete (missing ${missing.join(', ')}); run \`npm run build\` first`)
  }
  if (!payload.version) throw new Error('payload package.json has no version')
}

async function findDependencyDir(name: string, fromDir: string): Promise<string | null> {
  let dir = resolve(fromDir)
  for (let depth = 0; depth < 10; depth++) {
    const candidate = join(dir, 'node_modules', name)
    if (await pathExists(join(candidate, 'package.json'))) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export interface ProductionDependency {
  name: string
  dir: string
}

/** Collect production dependencies (including transitive ones) for the offline payload. */
export async function collectProductionDependencies(payload: ResolvedPayload): Promise<ProductionDependency[]> {
  const found = new Map<string, string>()
  const queue: Array<{ name: string; from: string; optional?: boolean }> = []
  for (const name of Object.keys(payload.manifest.dependencies ?? {})) queue.push({ name, from: payload.payloadDir })
  for (const name of Object.keys(payload.manifest.optionalDependencies ?? {})) queue.push({ name, from: payload.payloadDir, optional: true })
  while (queue.length) {
    const item = queue.shift()!
    if (found.has(item.name)) continue
    const dir = await findDependencyDir(item.name, item.from)
    if (!dir) {
      if (item.optional) continue
      throw new Error(
        `production dependency "${item.name}" is not installed near ${item.from}; run \`npm install\` in the package checkout before installing offline`,
      )
    }
    found.set(item.name, dir)
    const manifest = await manifestAt(dir)
    for (const child of [...Object.keys(manifest?.dependencies ?? {}), ...Object.keys(manifest?.optionalDependencies ?? {})]) {
      if (!found.has(child)) queue.push({ name: child, from: dir, optional: Object.prototype.hasOwnProperty.call(manifest?.optionalDependencies ?? {}, child) && !Object.prototype.hasOwnProperty.call(manifest?.dependencies ?? {}, child) })
    }
  }
  return [...found.entries()].map(([name, dir]) => ({ name, dir }))
}

// ---------------------------------------------------------------------------
// Scope and port helpers
// ---------------------------------------------------------------------------

export function resolveScope(options: ScopeOptions = {}): ResolvedScope {
  const dshHome = resolve(expandHomePath(options.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')))
  const profile = String(options.profile || DEFAULT_PROFILE)
  if (!/^[A-Za-z0-9._-]+$/.test(profile) || profile === '.' || profile === '..') throw new Error(`invalid profile name: ${profile}`)
  const profileDir = join(dshHome, 'profiles', profile)
  const codexHome = resolve(expandHomePath(options.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex')))
  const stateDir = options.stateDir ? resolve(expandHomePath(options.stateDir)) : join(dshHome, 'codex-subagent')
  const endpointFile = options.endpointFile ? resolve(expandHomePath(options.endpointFile)) : join(stateDir, 'endpoint.json')
  const workersFile = join(stateDir, 'workers.json')
  const mcpName = String(options.mcpName || DEFAULT_MCP_NAME)
  if (!mcpName.trim() || /[\r\n\0]/.test(mcpName)) throw new Error('invalid MCP server name')
  return {
    dshHome, profile, profileDir, codexHome, stateDir, endpointFile, workersFile, mcpName,
    targetDir: join(profileDir, 'node_modules', PACKAGE_NAME),
  }
}

export interface ScopePaths {
  profilePackage: string
  cordisPatch: string
  codexConfig: string
  hooksFile: string
  hooksDir: string
  installState: string
}

export function scopePaths(scope: ResolvedScope): ScopePaths {
  return {
    profilePackage: join(scope.profileDir, 'package.json'),
    cordisPatch: join(scope.profileDir, 'cordis.patch.yml'),
    codexConfig: join(scope.codexHome, 'config.toml'),
    hooksFile: join(scope.codexHome, 'hooks.json'),
    hooksDir: join(scope.codexHome, HOOK_DIR_NAME),
    installState: join(scope.stateDir, 'install.json'),
  }
}

export function validatePort(value: string | number | null | undefined): number {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid port: ${String(value)} (expected 1-65535)`)
  return port
}

function probePort(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolvePromise(value)
    }
    const socket = connect({ host: '127.0.0.1', port })
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

function canBindPort(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer()
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      try { server.close() } catch {}
      resolvePromise(value)
    }
    server.once('error', () => finish(false))
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => finish(true))
  })
}

function ephemeralPort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen({ port: 0, host: '127.0.0.1' }, () => {
      const address = server.address()
      const port = address !== null && typeof address === 'object' ? Number(address.port) : 0
      server.close(() => (port > 0 ? resolvePromise(port) : reject(new Error('could not allocate a free port'))))
    })
  })
}

function isProcessAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return isErrorWithCode(error) && error.code === 'EPERM'
  }
}

export interface EndpointInfo {
  url: string
  port: number
  token: string
  pid: number | null
  startedAt?: string
}

export function validEndpoint(value: JsonValue | object | null | undefined): value is EndpointInfo {
  if (!isRecord(value)) return false
  const record = value
  return (
    typeof record.port === 'number' &&
    Number.isInteger(record.port) &&
    record.port > 0 &&
    record.port < 65536 &&
    typeof record.token === 'string' &&
    /^[A-Za-z0-9_-]{32,}$/.test(record.token) &&
    typeof record.url === 'string' &&
    /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/mcp\//.test(record.url)
  )
}

export async function readEndpointFile(endpointFile: string): Promise<EndpointInfo> {
  let parsed: JsonValue
  try {
    parsed = JSON.parse(await readRegularText(endpointFile) ?? '')
  } catch (error) {
    if (isErrorWithCode(error) && error.code === 'ENOENT') throw new Error(`endpoint file not found: ${endpointFile} (start DSH or run install)`)
    throw new Error(`endpoint file is not readable JSON: ${endpointFile}`)
  }
  if (!validEndpoint(parsed)) throw new Error(`endpoint file is invalid: ${endpointFile}`)
  return parsed
}

// ---------------------------------------------------------------------------
// JSON-RPC / MCP client (loopback only)
// ---------------------------------------------------------------------------

export interface RpcResponse {
  jsonrpc?: string
  id?: string | number | null
  result?: JsonValue
  error?: RpcError
}

export interface RpcError {
  code?: number | string
  message?: string
  data?: JsonValue
}

function toRpcError(value: JsonValue): RpcError {
  if (!isObject(value)) return {}
  const error: RpcError = {}
  if (typeof value.code === 'number' || typeof value.code === 'string') error.code = value.code
  if (typeof value.message === 'string') error.message = value.message
  if (value.data !== undefined) error.data = value.data
  return error
}

function toRpcResponse(record: JsonObject): RpcResponse {
  const response: RpcResponse = {}
  if (typeof record.jsonrpc === 'string') response.jsonrpc = record.jsonrpc
  if (typeof record.id === 'string' || typeof record.id === 'number' || record.id === null) response.id = record.id
  if (record.result !== undefined) response.result = record.result
  if (record.error !== undefined) response.error = toRpcError(record.error)
  return response
}

function redact(text: string, token?: string): string {
  let out = String(text ?? '')
  if (token) out = out.split(token).join('<redacted>')
  out = out.replace(/\/mcp\/[A-Za-z0-9_-]{16,}/g, '/mcp/<redacted>')
  return out
}

/**
 * Send one JSON-RPC request to the bridge associated with `endpoint`.
 * The token travels in the Authorization header so it never appears in URLs or errors.
 */
export async function rpcRequest(
  endpoint: EndpointInfo,
  method: string,
  params: JsonValue | undefined = undefined,
  timeoutMs = 60000,
  id: string | number = randomUUID(),
): Promise<RpcResponse> {
  const body: { jsonrpc: string; id: string | number; method: string; params?: JsonValue } = { jsonrpc: '2.0', id, method }
  if (params !== undefined) body.params = params
  const target = `http://127.0.0.1:${endpoint.port}/mcp`
  let response: Response
  try {
    response = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${endpoint.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    let cause: string | number | undefined
    if (error instanceof Error) {
      const detail = error.cause
      if (typeof detail === 'object' && detail !== null) {
        if ('code' in detail && (typeof detail.code === 'string' || typeof detail.code === 'number') && detail.code !== '') cause = detail.code
        else if ('message' in detail && typeof detail.message === 'string' && detail.message !== '') cause = detail.message
      }
      if (cause === undefined && 'code' in error && (typeof error.code === 'string' || typeof error.code === 'number')) cause = error.code
    }
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) throw new Error(`MCP request timed out after ${timeoutMs} ms`)
    throw new Error(redact(`MCP request failed (${method}): ${safeMessage(error)}${cause ? ` [${cause}]` : ''}`, endpoint.token))
  }
  const raw = await response.text()
  if (!response.ok) throw new Error(redact(`MCP server returned HTTP ${response.status} for ${method}`, endpoint.token))
  let parsed: JsonValue
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(redact(`MCP server returned non-JSON response for ${method}`, endpoint.token))
  }
  if (!isObject(parsed) || (parsed.result === undefined && parsed.error === undefined)) {
    throw new Error(`MCP server returned an invalid JSON-RPC response for ${method}`)
  }
  return toRpcResponse(parsed)
}

export interface ToolOutcome {
  isError: boolean
  text: string
  result: JsonValue
}

/** Invoke one MCP tool over loopback. Throws only for transport / JSON-RPC errors. */
export async function invokeTool(
  endpoint: EndpointInfo,
  tool: string,
  args: JsonObject,
  timeoutMs = 0,
): Promise<ToolOutcome> {
  const effectiveTimeout = timeoutMs > 0 ? timeoutMs : 660000
  const response = await rpcRequest(endpoint, 'tools/call', { name: tool, arguments: args ?? {} }, effectiveTimeout)
  if (response.error) throw new Error(`JSON-RPC error ${response.error.code ?? ''}: ${redact(response.error.message ?? 'unknown error', endpoint.token)}`.trim())
  const result = response.result ?? {}
  const content = isObject(result) && Array.isArray(result.content) ? result.content : []
  const text = content
    .filter((entry): entry is JsonObject => isObject(entry) && entry.type === 'text' && typeof entry.text === 'string')
    .map((entry) => (typeof entry.text === 'string' ? entry.text : ''))
    .join('\n')
  return { isError: isObject(result) && result.isError === true, text, result }
}

/** Quick ping used for status/doctor. Never throws. */
export async function pingEndpoint(endpoint: EndpointInfo, timeoutMs = 1200): Promise<{ ok: boolean; error?: string }> {
  try {
    const response = await rpcRequest(endpoint, 'ping', undefined, timeoutMs)
    if (response.error) return { ok: false, error: redact(response.error.message ?? 'ping failed', endpoint.token) }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: redact(safeMessage(error), endpoint.token) }
  }
}

// ---------------------------------------------------------------------------
// TOML: Codex MCP registration (minimal, structure-preserving editor)
// ---------------------------------------------------------------------------

function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)
}

function escapeTomlBasic(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n')
}

const TOML_HEADER = /^\s*\[mcp_servers\.(?:([A-Za-z0-9_-]+)|"((?:[^"\\]|\\.)*)"|'([^']*)')\]\s*(?:#.*)?$/

function tomlHeaderName(line: string): string | null {
  const match = line.match(TOML_HEADER)
  if (!match) return null
  if (match[1] !== undefined) return match[1]
  if (match[2] !== undefined) return match[2]
  return match[3]
}

function findTomlServer(lines: string[], name: string): { header: number; end: number } | null {
  for (let i = 0; i < lines.length; i++) {
    const headerName = tomlHeaderName(lines[i])
    if (headerName !== name) continue
    let end = lines.length
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*\[/.test(lines[j])) {
        end = j
        break
      }
    }
    return { header: i, end }
  }
  return null
}

function pickTomlUrl(block: string[]): string | null {
  for (const line of block) {
    const match = line.match(/^\s*url\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/)
    if (!match) continue
    if (match[1] !== undefined) {
      try { return JSON.parse('"' + match[1] + '"') } catch { return match[1] }
    }
    return match[2]
  }
  return null
}

export function readMcpServerUrl(text: string, name: string): string | null {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const found = findTomlServer(lines, name)
  if (!found) return null
  return pickTomlUrl(lines.slice(found.header + 1, found.end))
}

export function upsertMcpServerToml(text: string, name: string, url: string): string {
  const eol = String(text ?? '').includes('\r\n') ? '\r\n' : '\n'
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const found = findTomlServer(lines, name)
  const urlLine = 'url = "' + escapeTomlBasic(url) + '"'
  if (found) {
    let replaced = false
    for (let i = found.header + 1; i < found.end; i++) {
      if (/^\s*url\s*=/.test(lines[i])) {
        const indent = lines[i].match(/^\s*/)?.[0] ?? ''
        lines[i] = indent + urlLine
        replaced = true
        break
      }
    }
    if (!replaced) lines.splice(found.header + 1, 0, urlLine)
    return lines.join(eol)
  }
  let base = String(text ?? '').replace(/\r\n/g, '\n')
  if (base !== '' && !base.endsWith('\n')) base += '\n'
  if (base !== '' && !base.endsWith('\n\n')) base += '\n'
  return (base + `[mcp_servers.${tomlKey(name)}]\n${urlLine}\n`).replace(/\n/g, eol)
}

export function removeMcpServerToml(text: string, name: string): string {
  const eol = String(text ?? '').includes('\r\n') ? '\r\n' : '\n'
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const found = findTomlServer(lines, name)
  if (!found) return text
  const before = lines.slice(0, found.header)
  const after = lines.slice(found.end)
  // Drop blank lines immediately before/after the removed table to avoid growing gaps.
  while (before.length && before[before.length - 1].trim() === '') before.pop()
  while (after.length && after[0].trim() === '') after.shift()
  const merged = [...before, ...(before.length && after.length ? [''] : []), ...after]
  const joined = merged.join('\n').replace(/\n+$/, '')
  return joined === '' ? '' : joined + eol
}

// ---------------------------------------------------------------------------
// YAML: cordis.patch.yml row editor (targeted, preserves unrelated content)
// ---------------------------------------------------------------------------

function yamlSingleQuote(value: string): string {
  return "'" + String(value).replace(/'/g, "''") + "'"
}

function yamlUnquote(value: string): string {
  let raw = value.trim()
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) return raw.slice(1, -1).replace(/''/g, "'")
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try { return JSON.parse(raw) } catch { return raw.slice(1, -1) }
  }
  const hash = raw.search(/\s+#/)
  if (hash >= 0) raw = raw.slice(0, hash).trim()
  return raw
}

export interface CordisRow {
  id: string
  name?: string
  port?: number
  dashboard?: string
  endpointFile?: string
  workersFile?: string
  disabled?: string
  found: boolean
  text: string
}

function findCordisRowRange(lines: string[], id: string): { start: number; end: number } | null {
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^-\s+id:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))\s*(?:#.*)?$/)
    if (!match) continue
    const value = match[1] ?? match[2] ?? match[3]
    if (value !== id) continue
    start = i
    break
  }
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '') continue
    if (/^-\s/.test(line) || /^[^\s]/.test(line)) {
      end = i
      break
    }
  }
  return { start, end }
}

/** Inspect one top-level cordis.patch.yml row without mutating anything. */
export function readCordisRow(text: string, id = ROW_ID): CordisRow {
  const raw = String(text ?? '').replace(/\r\n/g, '\n')
  const lines = raw.split('\n')
  const range = findCordisRowRange(lines, id)
  if (!range) return { id, found: false, text: raw }
  const row: CordisRow = { id, found: true, text: raw }
  let configIndex = -1
  for (let i = range.start + 1; i < range.end; i++) {
    const line = lines[i]
    if (configIndex < 0) {
      const name = line.match(/^ {2}name:\s*(.+?)\s*$/)
      if (name) row.name = yamlUnquote(name[1])
      const disabled = line.match(/^ {2}disabled:\s*(.+?)\s*$/)
      if (disabled) row.disabled = yamlUnquote(disabled[1])
      if (/^ {2}config:\s*(?:\{\s*\})?\s*(?:#.*)?$/.test(line)) configIndex = i
    } else {
      if (/^ {2}\S/.test(line)) configIndex = -2
      if (configIndex >= 0) {
        const port = line.match(/^ {4}port:\s*(.+?)\s*$/)
        if (port) row.port = Number(yamlUnquote(port[1]))
        const dashboard = line.match(/^ {4}dashboard:\s*(.+?)\s*$/)
        if (dashboard) row.dashboard = yamlUnquote(dashboard[1])
        const endpointFile = line.match(/^ {4}endpointFile:\s*(.+?)\s*$/)
        if (endpointFile) row.endpointFile = yamlUnquote(endpointFile[1])
        const workersFile = line.match(/^ {4}workersFile:\s*(.+?)\s*$/)
        if (workersFile) row.workersFile = yamlUnquote(workersFile[1])
      }
    }
  }
  return row
}

export interface CordisRowInput {
  id?: string
  name: string
  port: number
  dashboard: boolean
  endpointFile: string
  workersFile: string
}

/** Insert or update the plugin row, touching only that row's known keys. */
export function upsertCordisRow(text: string, input: CordisRowInput): string {
  const id = input.id ?? ROW_ID
  const original = String(text ?? '')
  if (original === '' || original.trim() === '') return newCordisRow(input, id) + '\n'
  // A freshly initialised patch file is often the empty flow sequence `[]`.
  // Appending a block row after it would produce invalid YAML, so replace it.
  if (/^\[\s*\]\s*(?:#.*)?$/.test(original.trim())) return newCordisRow(input, id) + '\n'
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const raw = original.replace(/\r\n/g, '\n')
  const lines = raw.split('\n')
  const range = findCordisRowRange(lines, id)
  const desired: Array<[string, string]> = [
    ['port', String(input.port)],
    ['dashboard', input.dashboard ? 'true' : 'false'],
    ['endpointFile', yamlSingleQuote(input.endpointFile)],
    ['workersFile', yamlSingleQuote(input.workersFile)],
  ]
  if (!range) {
    let base = raw
    if (!base.endsWith('\n')) base += '\n'
    if (!base.endsWith('\n\n')) base += '\n'
    return (base + newCordisRow(input, id) + '\n').replace(/\n/g, eol)
  }
  // Update (or find) the row name.
  let nameIndex = -1
  for (let i = range.start + 1; i < range.end; i++) {
    if (/^ {2}name:\s*/.test(lines[i])) {
      nameIndex = i
      break
    }
  }
  let configIndex = -1
  for (let i = range.start + 1; i < range.end; i++) {
    if (/^ {2}config:\s*/.test(lines[i])) {
      configIndex = i
      break
    }
  }
  if (configIndex >= 0) {
    const configLine = lines[configIndex]
    if (/^ {2}config:\s*\{(?!\s*\})\S/.test(configLine)) {
      throw new Error('cordis.patch.yml row uses an inline config mapping; edit it manually or convert it to block YAML before installing')
    }
    // Locate the extent of the config block.
    let configEnd = configIndex + 1
    for (let i = configIndex + 1; i < range.end; i++) {
      const line = lines[i]
      if (line.trim() === '') continue
      if (/^ {3,}\S/.test(line) || /^ {4,}/.test(line)) {
        configEnd = i + 1
        continue
      }
      break
    }
    const missing: string[] = []
    for (const [key, value] of desired) {
      const pattern = new RegExp('^ {4}' + key + ':\\s*')
      let replaced = false
      for (let i = configIndex + 1; i < configEnd; i++) {
        if (pattern.test(lines[i])) {
          lines[i] = `    ${key}: ${value}`
          replaced = true
          break
        }
      }
      if (!replaced) missing.push(`    ${key}: ${value}`)
    }
    if (missing.length) lines.splice(configEnd, 0, ...missing)
  } else {
    // No config block yet: insert one before `disabled:` if present, else at row end.
    let insertAt = range.end
    for (let i = range.start + 1; i < range.end; i++) {
      if (/^ {2}disabled:\s*/.test(lines[i])) {
        insertAt = i
        break
      }
    }
    const block = ['  config:', ...desired.map(([key, value]) => `    ${key}: ${value}`)]
    lines.splice(insertAt, 0, ...block)
  }
  if (nameIndex >= 0) lines[nameIndex] = `  name: ${yamlSingleQuote(input.name)}`
  else lines.splice(range.start + 1, 0, `  name: ${yamlSingleQuote(input.name)}`)
  return lines.join('\n').replace(/\n/g, eol)
}

function newCordisRow(input: CordisRowInput, id: string): string {
  return [
    `- id: ${id}`,
    `  name: ${yamlSingleQuote(input.name)}`,
    '  config:',
    `    port: ${input.port}`,
    `    dashboard: ${input.dashboard ? 'true' : 'false'}`,
    `    endpointFile: ${yamlSingleQuote(input.endpointFile)}`,
    `    workersFile: ${yamlSingleQuote(input.workersFile)}`,
  ].join('\n')
}

/** Remove the given top-level row; everything else is left byte-for-byte intact. */
export function removeCordisRow(text: string, id = ROW_ID): { text: string; removed: boolean } {
  const original = String(text ?? '')
  if (original === '') return { text: original, removed: false }
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.replace(/\r\n/g, '\n').split('\n')
  const range = findCordisRowRange(lines, id)
  if (!range) return { text: original, removed: false }
  lines.splice(range.start, range.end - range.start)
  let out = lines.join('\n').replace(/\n+$/, '')
  if (out === '') return { text: '', removed: true }
  return { text: (out + '\n').replace(/\n/g, eol), removed: true }
}

// ---------------------------------------------------------------------------
// Codex hooks (runtime + hooks.json merge)
// ---------------------------------------------------------------------------

/** One Codex hook handler as stored in `hooks.json`; unrelated fields are preserved. */
export interface HookHandler {
  type?: JsonValue
  command?: JsonValue
  timeout?: JsonValue
  statusMessage?: JsonValue
  [key: string]: JsonValue | undefined
}

/** One hook group as stored in `hooks.json`. */
export interface HookGroup {
  matcher?: JsonValue
  hooks: HookHandler[]
}

/** The shape of `hooks.json` that this installer edits; other top-level keys are preserved untouched. */
export interface HooksData {
  hooks: Record<string, HookGroup[]>
}

export function hookGroup(event: HookEventName, command: string): HookGroup {
  return {
    ...(event === 'PreToolUse' ? { matcher: HOOK_MATCHER } : {}),
    hooks: [
      {
        type: 'command',
        command,
        timeout: 5,
        statusMessage: HOOK_STATUS_MESSAGES[event],
      },
    ],
  }
}

/** Same quoting rules as src/codex-hooks.ts (the panel validates hook commands byte-for-byte). */
export function quoteHookArg(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error('hook path contains unsupported characters')
  if (process.platform === 'win32') {
    if (/["%\x60$!]/.test(value)) throw new Error('hook path contains unsupported characters')
    return '"' + value + '"'
  }
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

/** Mirror of nodeBinary() in src/codex-hooks.ts, used for the generated hook command. */
export async function locateHookNode(): Promise<string> {
  if (/^node(?:\.exe)?$/i.test(basename(process.execPath))) return process.execPath
  const paths = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', join(homedir(), '.volta', 'bin'), ...(process.env.PATH ?? '').split(delimiter)]
  const nvm = join(homedir(), '.nvm', 'versions', 'node')
  const versions = await readdir(nvm).catch<string[]>(() => [])
  for (const version of versions
    .filter((v) => /^v\d+\.\d+\.\d+$/.test(v) && Number(v.slice(1).split('.')[0]) >= 22)
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
    paths.push(join(nvm, version, 'bin'))
  }
  for (const dir of paths.filter(isAbsolute)) {
    const file = join(dir, process.platform === 'win32' ? 'node.exe' : 'node')
    try {
      await access(file, fsConstants.X_OK)
      return file
    } catch {}
  }
  throw new Error('cannot find a standalone Node.js runtime (install Node.js 20+ and retry)')
}

export interface HookConfig {
  endpointFile: string
  workersFile: string
  defaultMode: string
}

export function hookScript(config: HookConfig, source: string): string {
  const ordered = { endpointFile: resolve(config.endpointFile), workersFile: resolve(config.workersFile), defaultMode: config.defaultMode || DEFAULT_MODE }
  return source + '\nawait main(' + JSON.stringify(ordered) + ')\n'
}

export function hookRuntimeName(script: string): string {
  return 'bridge-' + createHash('sha256').update(script).digest('hex') + '.mjs'
}

export function hookCommand(nodePath: string, runtimePath: string): string {
  return quoteHookArg(nodePath) + ' ' + quoteHookArg(runtimePath) + HOOK_MARKER
}

/**
 * Recognize bridge hooks written by this installer or by the legacy bridge (direct node or .cmd wrapper).
 * Both the canonical folder and the legacy `dsh-subagent-bridge` folder are inspected so a first
 * install replaces stale legacy hook entries instead of leaving duplicate hooks behind.
 */
export function ownedHookHandler(handler: HookHandler | null | undefined, hooksDir: string, includeLegacy = true): OwnedHook | null {
  const command = handler?.command
  if (!handler || handler.type !== 'command' || typeof command !== 'string' || !command.endsWith(HOOK_MARKER)) return null
  const legacyDir = join(dirname(hooksDir), LEGACY_HOOK_DIR_NAME)
  const dirs = includeLegacy && resolve(legacyDir) !== resolve(hooksDir) ? [hooksDir, legacyDir] : [hooksDir]
  const runtimeMatch = command.match(/bridge-([a-f0-9]{64})\.mjs['"] --dsh-bridge-hook-v1$/)
  if (runtimeMatch) {
    for (const dir of dirs) {
      const path = join(dir, 'bridge-' + runtimeMatch[1] + '.mjs')
      try {
        if (command.endsWith(' ' + quoteHookArg(path) + HOOK_MARKER)) return { kind: 'runtime', path, hash: runtimeMatch[1] }
      } catch {}
    }
    return null
  }
  const wrapperMatch = command.match(/(?:^|[\\/])(dsh-bridge-hook|dsh-codex-hook)\.cmd["']?\s+--dsh-bridge-hook-v1$/)
  if (wrapperMatch) {
    const normalized = command.replace(/\\/g, '/').toLowerCase()
    for (const dir of dirs) {
      const normalizedDir = resolve(dir).replace(/\\/g, '/').toLowerCase()
      if (normalized.includes(normalizedDir + '/')) return { kind: 'wrapper', path: join(dir, wrapperMatch[1] + '.cmd') }
    }
  }
  return null
}

function hooksShapeError(label: string, event: string): Error {
  return new Error(`${label} hooks.${event} has an unexpected shape; refusing to modify it (original untouched)`)
}

function parseHooksRecord(value: JsonObject, label: string): Record<string, HookGroup[]> {
  const hooks: Record<string, HookGroup[]> = {}
  for (const [event, groupsValue] of Object.entries(value)) {
    if (!Array.isArray(groupsValue)) throw hooksShapeError(label, event)
    const groups: HookGroup[] = []
    for (const groupValue of groupsValue) {
      if (!isObject(groupValue)) throw hooksShapeError(label, event)
      const handlersValue = groupValue.hooks
      if (!Array.isArray(handlersValue)) throw hooksShapeError(label, event)
      const handlers: HookHandler[] = []
      for (const handlerValue of handlersValue) {
        if (!isObject(handlerValue)) throw hooksShapeError(label, event)
        handlers.push({ ...handlerValue })
      }
      groups.push({ ...groupValue, hooks: handlers })
    }
    hooks[event] = groups
  }
  return hooks
}

export function parseHooksData(raw: string | null, label = 'hooks.json'): HooksData {
  if (raw == null || raw.trim() === '') return { hooks: {} }
  let data: JsonValue
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error(`${label} is not valid JSON; refusing to modify it (original untouched)`)
  }
  if (!isObject(data)) {
    throw new Error(`${label} does not have a safe hooks object; refusing to modify it (original untouched)`)
  }
  const rawHooks = data.hooks
  let hooks: Record<string, HookGroup[]>
  if (rawHooks === undefined) hooks = {}
  else if (isObject(rawHooks)) hooks = parseHooksRecord(rawHooks, label)
  else throw new Error(`${label} does not have a safe hooks object; refusing to modify it (original untouched)`)
  return { ...data, hooks }
}

function filterOwnedHooks(data: HooksData, hooksDir: string, includeLegacy = true): OwnedHook[] {
  const removed: OwnedHook[] = []
  // Scan every event present, not just the ones this version writes: older
  // releases used PostToolUse, and a migrated profile must not keep invoking a
  // bridge hook that no longer exists after the runtime is replaced.
  for (const event of Object.keys(data.hooks)) {
    const groups = data.hooks[event]
    if (!Array.isArray(groups)) continue
    const keptGroups: HookGroup[] = []
    for (const group of groups) {
      let changed = false
      const keptHandlers: HookHandler[] = []
      for (const handler of group.hooks) {
        const owned = ownedHookHandler(handler, hooksDir, includeLegacy)
        if (owned) {
          removed.push({ ...owned, event })
          changed = true
        } else {
          keptHandlers.push(handler)
        }
      }
      if (!changed) keptGroups.push(group)
      else if (keptHandlers.length) keptGroups.push({ ...group, hooks: keptHandlers })
    }
    if (keptGroups.length) data.hooks[event] = keptGroups
    else delete data.hooks[event]
  }
  return removed
}

function addInstalledHooks(data: HooksData, command: string): void {
  for (const event of HOOK_EVENTS) {
    if (!Array.isArray(data.hooks[event])) data.hooks[event] = []
    data.hooks[event].push(hookGroup(event, command))
  }
}

/** Merge our two hook groups into hooks.json, replacing any existing bridge hook groups. */
export function mergeHooksJson(raw: string | null, hooksDir: string, command: string): { text: string; removed: OwnedHook[]; data: HooksData } {
  const data = parseHooksData(raw)
  const removed = filterOwnedHooks(data, hooksDir, true)
  addInstalledHooks(data, command)
  return { text: JSON.stringify(data, null, 2) + '\n', removed, data }
}

export function stripHooksJson(raw: string | null, hooksDir: string, includeLegacy = false): { text: string; removed: OwnedHook[]; data: HooksData; changed: boolean } {
  const data = parseHooksData(raw)
  const before = JSON.stringify(data, null, 2)
  const removed = filterOwnedHooks(data, hooksDir, includeLegacy)
  const text = JSON.stringify(data, null, 2) + '\n'
  return { text, removed, data, changed: removed.length > 0 || before !== JSON.stringify(data, null, 2) }
}

function wrapperContent(): string {
  return [
    '@echo off',
    'setlocal EnableExtensions DisableDelayedExpansion',
    'set "HOOK_DIR=%~dp0"',
    'set "HOOK_SCRIPT="',
    'for %%F in ("%HOOK_DIR%bridge-*.mjs") do set "HOOK_SCRIPT=%%~fF"',
    'set "NODE_EXE="',
    'if defined DSH_CODEX_SUBAGENT_NODE if exist "%DSH_CODEX_SUBAGENT_NODE%" set "NODE_EXE=%DSH_CODEX_SUBAGENT_NODE%"',
    'if not defined NODE_EXE if defined DSH_BRIDGE_NODE if exist "%DSH_BRIDGE_NODE%" set "NODE_EXE=%DSH_BRIDGE_NODE%"',
    'if not defined NODE_EXE if defined NVM_SYMLINK if exist "%NVM_SYMLINK%\\node.exe" set "NODE_EXE=%NVM_SYMLINK%\\node.exe"',
    'if not defined NODE_EXE if defined NVM_BIN if exist "%NVM_BIN%\\node.exe" set "NODE_EXE=%NVM_BIN%\\node.exe"',
    'if not defined NODE_EXE if defined NVM_HOME if exist "%NVM_HOME%\\current\\node.exe" set "NODE_EXE=%NVM_HOME%\\current\\node.exe"',
    'if not defined NODE_EXE if defined NVM_HOME if exist "%NVM_HOME%\\node.exe" set "NODE_EXE=%NVM_HOME%\\node.exe"',
    'if not defined NODE_EXE if defined NVM_HOME if exist "%NVM_HOME%" (',
    '  for /f "delims=" %%D in (\'dir /b /ad /o-n "%NVM_HOME%\\v*" 2^>nul\') do (',
    '    if not defined NODE_EXE if exist "%NVM_HOME%\\%%D\\node.exe" set "NODE_EXE=%NVM_HOME%\\%%D\\node.exe"',
    '  )',
    ')',
    'if not defined NODE_EXE if defined FNM_MULTISHELL_PATH if exist "%FNM_MULTISHELL_PATH%\\node.exe" set "NODE_EXE=%FNM_MULTISHELL_PATH%\\node.exe"',
    'if not defined NODE_EXE if defined VOLTA_HOME if exist "%VOLTA_HOME%\\bin\\node.exe" set "NODE_EXE=%VOLTA_HOME%\\bin\\node.exe"',
    'if not defined NODE_EXE if exist "%LOCALAPPDATA%\\Volta\\bin\\node.exe" set "NODE_EXE=%LOCALAPPDATA%\\Volta\\bin\\node.exe"',
    'if not defined NODE_EXE for /f "delims=" %%N in (\'where.exe node.exe 2^>nul\') do if not defined NODE_EXE if exist "%%~N" set "NODE_EXE=%%~N"',
    'if not defined NODE_EXE if exist "%ProgramFiles%\\nodejs\\node.exe" set "NODE_EXE=%ProgramFiles%\\nodejs\\node.exe"',
    'if not defined NODE_EXE if exist "%LOCALAPPDATA%\\Programs\\nodejs\\node.exe" set "NODE_EXE=%LOCALAPPDATA%\\Programs\\nodejs\\node.exe"',
    'if defined DSH_CODEX_HOOK_TRACE >>"%HOOK_DIR%hook-trace.log" echo %DATE% %TIME% wrapper_start node="%NODE_EXE%" script="%HOOK_SCRIPT%"',
    'if not defined NODE_EXE (',
    '  >>"%HOOK_DIR%hook-errors.log" echo %DATE% %TIME% Node.js was not found for the DSH Codex hook.',
    '  echo {}',
    '  exit /b 0',
    ')',
    'if not defined HOOK_SCRIPT (',
    '  >>"%HOOK_DIR%hook-errors.log" echo %DATE% %TIME% Hook JavaScript file was not found in "%HOOK_DIR%".',
    '  echo {}',
    '  exit /b 0',
    ')',
    '"%NODE_EXE%" "%HOOK_SCRIPT%" --dsh-bridge-hook-v1',
    'set "HOOK_EXIT=%ERRORLEVEL%"',
    'if defined DSH_CODEX_HOOK_TRACE >>"%HOOK_DIR%hook-trace.log" echo wrapper_end exit=%HOOK_EXIT%',
    'exit /b %HOOK_EXIT%',
    '',
  ].join('\r\n')
}

async function listBridgeRuntimeFiles(hooksDir: string): Promise<string[]> {
  try {
    return (await readdir(hooksDir)).filter((name) => /^bridge-[a-f0-9]{64}\.mjs$/.test(name)).map((name) => join(hooksDir, name))
  } catch (error) {
    if (isErrorWithCode(error) && error.code === 'ENOENT') return []
    throw error
  }
}

function referencedRuntimePaths(data: HooksData, hooksDir: string): Set<string> {
  const out = new Set<string>()
  for (const event of Object.keys(data.hooks)) {
    for (const group of data.hooks[event] ?? []) {
      for (const handler of Array.isArray(group?.hooks) ? group.hooks : []) {
        const owned = ownedHookHandler(handler, hooksDir)
        if (owned?.kind === 'runtime') out.add(owned.path)
      }
    }
  }
  return out
}

export interface OwnedHook {
  kind: 'runtime' | 'wrapper'
  path: string
  hash?: string
  event?: string
}

// ---------------------------------------------------------------------------
// Backup session
// ---------------------------------------------------------------------------

interface BackupFileEntry {
  path: string
  existed: boolean
  mode?: number
  backup?: string
}

interface BackupDirEntry {
  path: string
  existed: boolean
  backup?: string
}

interface BackupManifest {
  schemaVersion: number
  package: string
  createdAt: string
  files: BackupFileEntry[]
  dirs: BackupDirEntry[]
}

interface TrackedFileEntry {
  existed: boolean
  content?: Buffer
  mode?: number
  backupName?: string
}

interface TrackedDirEntry {
  existed: boolean
  backupName?: string
}

class BackupSession {
  dir: string
  manifest: BackupManifest = { schemaVersion: 1, package: PACKAGE_NAME, createdAt: new Date().toISOString(), files: [], dirs: [] }
  files = new Map<string, TrackedFileEntry>()
  dirs = new Map<string, TrackedDirEntry>()
  private counter = 0

  constructor(root: string, kind: string) {
    this.dir = join(root, timestampForPath() + '-' + kind + '-' + randomBytes(3).toString('hex'))
  }

  private async uniqueBackupName(base: string): Promise<string> {
    this.counter += 1
    const safe = String(base).replace(/[^A-Za-z0-9._-]/g, '_') || 'file'
    return String(this.counter).padStart(3, '0') + '-' + safe
  }

  async trackFile(path: string): Promise<void> {
    if (this.files.has(path)) return
    let stat: Stats
    try {
      stat = await lstat(path)
    } catch (error) {
      if (isErrorWithCode(error) && error.code === 'ENOENT') {
        this.files.set(path, { existed: false })
        this.manifest.files.push({ path, existed: false })
        return
      }
      throw error
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`refusing to modify non-regular file: ${path}`)
    const content = await readFile(path)
    const backupName = await this.uniqueBackupName(basename(path))
    await mkdir(join(this.dir, 'files'), { recursive: true })
    await writeFile(join(this.dir, 'files', backupName), content, { mode: 0o600 })
    this.files.set(path, { existed: true, content, mode: stat.mode, backupName })
    this.manifest.files.push({ path, existed: true, mode: stat.mode, backup: backupName })
  }

  async trackDir(path: string): Promise<void> {
    if (this.dirs.has(path)) return
    let stat: Stats
    try {
      stat = await lstat(path)
    } catch (error) {
      if (isErrorWithCode(error) && error.code === 'ENOENT') {
        this.dirs.set(path, { existed: false })
        this.manifest.dirs.push({ path, existed: false })
        return
      }
      throw error
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`refusing to modify non-directory: ${path}`)
    const backupName = 'installed-plugin'
    await mkdir(join(this.dir, 'dirs'), { recursive: true })
    await cp(path, join(this.dir, 'dirs', backupName), { recursive: true, force: true })
    this.dirs.set(path, { existed: true, backupName })
    this.manifest.dirs.push({ path, existed: true, backup: backupName })
  }

  async saveManifest(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await writeFile(join(this.dir, 'manifest.json'), JSON.stringify(this.manifest, null, 2) + '\n', { mode: 0o600 })
  }

  async rollback(): Promise<void> {
    for (const [path, entry] of this.files) {
      try {
        if (entry.existed && entry.content) {
          await mkdir(dirname(path), { recursive: true }).catch(() => {})
          await writeFile(path, entry.content)
          if (entry.mode) await chmod(path, entry.mode).catch(() => {})
        } else {
          await rm(path, { force: true }).catch(() => {})
        }
      } catch {}
    }
    for (const [path, entry] of this.dirs) {
      try {
        await rm(path, { recursive: true, force: true }).catch(() => {})
        if (entry.existed && entry.backupName) {
          await cp(join(this.dir, 'dirs', entry.backupName), path, { recursive: true, force: true })
        }
      } catch {}
    }
  }
}

async function newBackupSession(scope: ResolvedScope, kind: string): Promise<BackupSession> {
  await mkdir(join(scope.stateDir, 'backups'), { recursive: true, mode: 0o700 })
  return new BackupSession(join(scope.stateDir, 'backups'), kind)
}

// ---------------------------------------------------------------------------
// Payload copying
// ---------------------------------------------------------------------------

async function copyDirContents(src: string, dst: string): Promise<void> {
  await mkdir(dst, { recursive: true })
  for (const entry of await readdir(src, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    await cp(join(src, entry.name), join(dst, entry.name), { recursive: true, force: true })
  }
}

async function payloadHealthy(targetDir: string, payload: ResolvedPayload): Promise<boolean> {
  try {
    const manifest = await manifestAt(targetDir)
    if (!manifest || manifest.name !== PACKAGE_NAME || manifest.version !== payload.version) return false
    for (const rel of ['index.js', 'src/cli.js', 'src/codex-hook.js']) {
      if (!(await pathExists(join(targetDir, rel)))) return false
    }
    for (const dep of Object.keys(payload.manifest.dependencies ?? {})) {
      if (!(await pathExists(join(targetDir, 'node_modules', dep, 'package.json')))) return false
    }
    return true
  } catch {
    return false
  }
}

async function stagePayload(payload: ResolvedPayload, targetDir: string): Promise<void> {
  const staging = join(dirname(targetDir), '.dsh-codex-subagent-staging-' + randomUUID())
  await mkdir(staging, { recursive: true })
  try {
    await copyDirContents(payload.payloadDir, staging)
    const deps = await collectProductionDependencies(payload)
    for (const dep of deps) {
      const destination = join(staging, 'node_modules', ...dep.name.split('/'))
      await mkdir(dirname(destination), { recursive: true })
      await cp(dep.dir, destination, { recursive: true, force: true })
    }
    // Swap the staged directory into place.
    let existing: Stats | null = null
    try { existing = await lstat(targetDir) } catch (error) { if (!isErrorWithCode(error) || error.code !== 'ENOENT') throw error }
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) throw new Error(`refusing to replace non-directory install target: ${targetDir}`)
      await rm(targetDir, { recursive: true, force: true })
    }
    await rename(staging, targetDir)
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

// ---------------------------------------------------------------------------
// Shared state readers
// ---------------------------------------------------------------------------

async function readInstallState(path: string): Promise<JsonObject | null> {
  try {
    const parsed: JsonValue = JSON.parse((await readRegularText(path)) ?? '')
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

interface ProfileDsh {
  profile: {
    bundles: JsonValue[]
    [key: string]: JsonValue
  }
  [key: string]: JsonValue
}

interface ProfileData {
  dependencies: Record<string, JsonValue>
  dsh: ProfileDsh
  [key: string]: JsonValue
}

async function readProfileForEdit(path: string): Promise<{ raw: Buffer | null; data: ProfileData }> {
  const raw = await readRegular(path)
  let parsed: JsonValue
  if (raw === null) {
    parsed = { name: `dsh-profile-${DEFAULT_PROFILE}`, private: true, dependencies: {}, dsh: { profile: { bundles: [] } } }
  } else {
    try {
      parsed = JSON.parse(raw.toString('utf8'))
    } catch {
      throw new Error(`profile package.json is not valid JSON: ${path} (original untouched)`)
    }
    if (!isObject(parsed)) throw new Error(`profile package.json is not an object: ${path} (original untouched)`)
  }
  if (!isObject(parsed)) throw new Error(`profile package.json is not an object: ${path} (original untouched)`)
  const data = parsed
  const rawDependencies = data.dependencies
  if (rawDependencies !== undefined && !isObject(rawDependencies)) throw new Error(`profile package.json "dependencies" is not an object: ${path}`)
  const dsh = data.dsh
  if (dsh !== undefined && !isObject(dsh)) throw new Error(`profile package.json "dsh" is not an object: ${path}`)
  const rawProfile = isObject(dsh) ? dsh.profile : undefined
  if (rawProfile !== undefined && !isObject(rawProfile)) throw new Error(`profile package.json "dsh.profile" is not an object: ${path}`)
  const rawBundles = isObject(rawProfile) ? rawProfile.bundles : undefined
  if (rawBundles !== undefined && !Array.isArray(rawBundles)) throw new Error(`profile package.json "dsh.profile.bundles" is not an array: ${path}`)
  return { raw, data: ensureProfileShape(data) }
}

function ensureProfileShape(data: JsonObject): ProfileData {
  const existingDependencies = data.dependencies
  const dependencies: JsonObject = isObject(existingDependencies) ? existingDependencies : (data.dependencies = {})
  const existingDsh = data.dsh
  const dsh: JsonObject = isObject(existingDsh) ? existingDsh : (data.dsh = {})
  const existingProfile = dsh.profile
  const profile: JsonObject = isObject(existingProfile) ? existingProfile : (dsh.profile = {})
  const existingBundles = profile.bundles
  const bundles: JsonValue[] = Array.isArray(existingBundles) ? existingBundles : (profile.bundles = [])
  return { ...data, dependencies, dsh: { ...dsh, profile: { ...profile, bundles } } }
}

function removeLegacyFromProfile(data: ProfileData): { removed: boolean; notes: string[] } {
  let removed = false
  if (Object.prototype.hasOwnProperty.call(data.dependencies, LEGACY_PACKAGE_NAME)) {
    delete data.dependencies[LEGACY_PACKAGE_NAME]
    removed = true
  }
  if (Array.isArray(data.dsh.profile.bundles)) {
    const bundles = data.dsh.profile.bundles
    const filtered = bundles.filter((name) => name !== LEGACY_PACKAGE_NAME)
    if (filtered.length !== bundles.length) {
      data.dsh.profile.bundles = filtered
      removed = true
    }
  }
  return { removed, notes: [] }
}

async function buildHooksPlan(scope: ResolvedScope, payloadDir: string): Promise<{ script: string; hash: string; runtimePath: string; command: string }> {
  const paths = scopePaths(scope)
  const sourcePath = join(payloadDir, 'src', 'codex-hook.js')
  const source = await readFile(sourcePath, 'utf8')
  const config: HookConfig = { endpointFile: scope.endpointFile, workersFile: scope.workersFile, defaultMode: DEFAULT_MODE }
  const script = hookScript(config, source)
  const hash = createHash('sha256').update(script).digest('hex')
  const runtimePath = join(paths.hooksDir, hookRuntimeName(script))
  const node = await locateHookNode()
  return { script, hash, runtimePath, command: hookCommand(node, runtimePath) }
}

function sameHooksState(data: HooksData, command: string): boolean {
  for (const event of HOOK_EVENTS) {
    const groups = data.hooks[event]
    if (!Array.isArray(groups)) return false
    // Unrelated hook groups (user or other plugins) are allowed; our exact
    // group must be present exactly once per event.
    const expected = hookGroup(event, command)
    if (groups.filter((group) => isDeepStrictEqual(group, expected)).length !== 1) return false
  }
  return true
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

export interface InstallReport {
  ok: boolean
  package: string
  version: string
  dshHome: string
  profile: string
  profileDir: string
  codexHome: string
  targetDir: string
  port: number
  endpointFile: string
  workersFile: string
  mcpName: string
  mcpRegistered: boolean
  mcpSkipped: boolean
  hooksInstalled: boolean
  hooksSkipped: boolean
  hooksChanged: boolean
  payloadCopied: boolean
  replacedExisting: boolean
  replacedLegacy: boolean
  liveEndpointPreserved: boolean
  backupDir: string
  warnings: string[]
  nextSteps: string[]
}

/** Persisted install marker (`<stateDir>/install.json`). */
export interface InstallState {
  schemaVersion: number
  package: string
  version: string
  installedAt: string
  dshHome: string
  profile: string
  codexHome: string
  targetDir: string
  port: number
  endpointFile: string
  workersFile: string
  mcpName: string
  mcpRegistered: boolean
  hooksInstalled: boolean
  backupDir: string
}

export async function install(options: InstallOptions = {}): Promise<InstallReport> {
  const scope = resolveScope(options)
  const paths = scopePaths(scope)
  const hooksWanted = options.hooks !== false
  const mcpWanted = options.mcp !== false
  const replace = options.replace === true

  // --- Validate inputs and inspect existing state before touching anything. ---
  let profileDirStat: Stats | null
  try { profileDirStat = await lstat(scope.profileDir) } catch (error) { if (isErrorWithCode(error) && error.code === 'ENOENT') profileDirStat = null; else throw error }
  if (!profileDirStat) throw new Error(`DSH profile not found: ${scope.profileDir} (checked --dsh-home ${scope.dshHome} --profile ${scope.profile})`)
  if (!profileDirStat.isDirectory() || profileDirStat.isSymbolicLink()) throw new Error(`DSH profile path is not a regular directory: ${scope.profileDir}`)

  const payload = await resolvePayload(options.packageRoot)
  await validatePayload(payload, hooksWanted || true)
  const version = payload.version
  const targetDir = scope.targetDir

  let targetStat: Stats | null = null
  try { targetStat = await lstat(targetDir) } catch (error) { if (!isErrorWithCode(error) || error.code !== 'ENOENT') throw error }
  if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isDirectory())) throw new Error(`install target is not a regular directory: ${targetDir}`)
  const isSelf = resolve(payload.payloadDir) === resolve(targetDir)

  const profileState = await readProfileForEdit(paths.profilePackage)
  const cordisRaw = (await readRegularText(paths.cordisPatch)) ?? ''
  const configRaw = (await readRegularText(paths.codexConfig)) ?? ''
  const hooksRaw = hooksWanted ? await readRegularText(paths.hooksFile) : null
  const hooksData = hooksWanted ? parseHooksData(hooksRaw) : null
  const oldRow = readCordisRow(cordisRaw, ROW_ID)
  const legacyRow = readCordisRow(cordisRaw, LEGACY_ROW_ID)
  const legacyInProfile =
    Object.prototype.hasOwnProperty.call(profileState.data.dependencies ?? {}, LEGACY_PACKAGE_NAME) ||
    (profileState.data.dsh?.profile?.bundles ?? []).includes(LEGACY_PACKAGE_NAME) ||
    (legacyRow.found && (!legacyRow.name || legacyRow.name === LEGACY_PACKAGE_NAME))
  const warnings: string[] = []
  if (legacyInProfile && !replace) warnings.push('legacy dsh-subagent-bridge registration detected; it was left registered. Re-run with --replace to retire it.')

  // Endpoint analysis (never prints the token).
  let existingEndpoint: EndpointInfo | null = null
  try {
    const raw = await readRegularText(scope.endpointFile)
    if (raw != null && raw.trim() !== '') {
      const parsed: JsonValue = JSON.parse(raw)
      if (validEndpoint(parsed)) existingEndpoint = parsed
    }
  } catch (error) {
    if (isErrorWithCode(error) && error.code === 'ENOENT') existingEndpoint = null
    // Corrupt endpoint files are treated as stale and replaced (backed up first).
  }
  let endpointLive = false
  let endpointPidAlive = false
  let endpointPortOpen = false
  if (existingEndpoint) {
    endpointPidAlive = isProcessAlive(existingEndpoint.pid)
    endpointPortOpen = await probePort(existingEndpoint.port)
    endpointLive = endpointPidAlive && endpointPortOpen
  }
  if (existingEndpoint && endpointLive) {
    const ping = await pingEndpoint(existingEndpoint, 1500)
    if (ping.ok) endpointLive = true
    else if (endpointPidAlive && endpointPortOpen) {
      // The tracked process is still alive on the port: do not rotate its capability.
      warnings.push('existing endpoint process is alive but did not answer ping; keeping its port and token')
    } else endpointLive = false
  }

  let requestedPort: number | null = null
  if (options.port !== undefined && options.port !== null && String(options.port) !== '') requestedPort = validatePort(options.port)
  let port: number
  let liveEndpointPreserved = false
  if (requestedPort !== null) {
    if (endpointLive && existingEndpoint && existingEndpoint.port !== requestedPort) {
      throw new Error(
        `the bridge is currently running on port ${existingEndpoint.port}; stop DSH (or uninstall) before changing the port to ${requestedPort}`,
      )
    }
    if (existingEndpoint && existingEndpoint.port === requestedPort && (endpointLive || endpointPortOpen)) {
      if (endpointLive) {
        port = requestedPort
        liveEndpointPreserved = true
      } else {
        throw new Error(`port ${requestedPort} is already in use by another process; choose a different --port or omit it`)
      }
    } else if (await canBindPort(requestedPort)) {
      port = requestedPort
    } else {
      throw new Error(`requested port ${requestedPort} is already in use; choose another --port or omit it to auto-select a free port`)
    }
  } else if (endpointLive && existingEndpoint) {
    port = existingEndpoint.port
    liveEndpointPreserved = true
  } else {
    const candidates: number[] = []
    if (endpointPortOpen && existingEndpoint?.port) {
      // Our tracked endpoint is stale (pid gone) but another process holds the port; do not reuse it.
    } else if (existingEndpoint?.port) candidates.push(existingEndpoint.port)
    const rowPort = oldRow.port
    if (oldRow.found && typeof rowPort === 'number' && Number.isInteger(rowPort) && rowPort > 0) candidates.push(rowPort)
    if (!endpointPortOpen) candidates.push(DEFAULT_PORT)
    // The default candidate is already included above when open; push again is harmless (dedup below).
    const seen = new Set<number>()
    const ordered = candidates.filter((value) => value > 0 && value < 65536 && (seen.has(value) ? false : (seen.add(value), true)))
    let chosen: number | null = null
    for (const candidate of ordered) {
      if (existingEndpoint && existingEndpoint.port === candidate && !endpointLive && !(await canBindPort(candidate))) continue
      if (await canBindPort(candidate)) {
        chosen = candidate
        break
      }
    }
    if (chosen === null) {
      for (let candidate = DEFAULT_PORT; candidate < DEFAULT_PORT + 200; candidate++) {
        if (ordered.includes(candidate)) continue
        if (await canBindPort(candidate)) {
          chosen = candidate
          break
        }
      }
    }
    port = chosen ?? (await ephemeralPort())
  }

  const oldPort = oldRow.found && typeof oldRow.port === 'number' && Number.isInteger(oldRow.port) ? oldRow.port : null
  if (requestedPort === null && oldPort !== null && port !== oldPort && endpointLive) {
    throw new Error(`the bridge is running on port ${existingEndpoint?.port ?? port}; stop DSH before changing the configured port`)
  }

  // Token / endpoint value.
  const token = existingEndpoint?.token ?? randomBytes(24).toString('base64url')
  const endpointValue: EndpointInfo = { url: `http://127.0.0.1:${port}/mcp/${token}`, port, token, pid: null, startedAt: new Date().toISOString() }

  // Payload copy decision (same-version payload is kept unless --replace).
  const healthy = targetStat ? await payloadHealthy(targetDir, payload) : false
  const needsCopy = !isSelf && !healthy
  if (isSelf && !healthy) {
    warnings.push('installer is running from the installed payload itself; cannot refresh payload files. Run the installer from a built checkout or npm package to repair.')
  }

  // --- Backup + mutation transaction. ---
  const backup = await newBackupSession(scope, 'install')
  const createdStaging: string[] = []
  const report: InstallReport = {
    ok: true,
    package: PACKAGE_NAME,
    version,
    dshHome: scope.dshHome,
    profile: scope.profile,
    profileDir: scope.profileDir,
    codexHome: scope.codexHome,
    targetDir,
    port,
    endpointFile: scope.endpointFile,
    workersFile: scope.workersFile,
    mcpName: scope.mcpName,
    mcpRegistered: false,
    mcpSkipped: !mcpWanted,
    hooksInstalled: false,
    hooksSkipped: !hooksWanted,
    hooksChanged: false,
    payloadCopied: false,
    replacedExisting: needsCopy && !!targetStat,
    replacedLegacy: false,
    liveEndpointPreserved,
    backupDir: backup.dir,
    warnings,
    nextSteps: [],
  }

  try {
    await backup.trackFile(paths.profilePackage)
    await backup.trackFile(paths.cordisPatch)
    await backup.trackFile(paths.codexConfig)
    if (hooksWanted) await backup.trackFile(paths.hooksFile)
    await backup.trackFile(scope.endpointFile)
    await backup.trackFile(scope.workersFile)
    await backup.trackFile(paths.installState)
    if (needsCopy) await backup.trackDir(targetDir)
    if (hooksWanted && hooksData) {
      for (const owned of collectOwnedFromData(hooksData, paths.hooksDir)) await backup.trackFile(owned.path)
      for (const file of await listBridgeRuntimeFiles(paths.hooksDir)) await backup.trackFile(file)
      await backup.trackFile(join(paths.hooksDir, WRAPPER_NAME))
      if (replace && legacyInProfile) await backup.trackFile(join(paths.hooksDir, LEGACY_WRAPPER_NAME))
    }
    await backup.saveManifest()

    // 1. Payload (stage first so a failure never leaves a half-copied plugin).
    if (needsCopy) {
      await stagePayload(payload, targetDir)
      report.payloadCopied = true
    } else if (isSelf) {
      report.payloadCopied = false
    }

    // 2. State directory, endpoint (never rotate a live endpoint), and empty registry.
    await mkdir(scope.stateDir, { recursive: true, mode: 0o700 })
    const preserveEndpoint = liveEndpointPreserved
    if (!preserveEndpoint) {
      // Clean up fields from a stale endpoint file but keep the existing token above.
      await atomicWrite(scope.endpointFile, JSON.stringify(endpointValue, null, 2) + '\n', 0o600)
    }
    if (!preserveEndpoint && !(await pathExists(scope.workersFile))) {
      const emptyRegistry = {
        operations: [], daily: {}, dailyUnpriced: {}, workflows: [], preferences: {}, cursors: {},
        version: 1, workers: [], baselines: {}, readFloors: {},
      }
      await atomicWrite(scope.workersFile, JSON.stringify(emptyRegistry, null, 2) + '\n', 0o600)
    }
    if (preserveEndpoint && existingEndpoint) report.port = existingEndpoint.port

    // 3. Profile package.json.
    const profileData = profileState.data
    if (replace && legacyInProfile) {
      removeLegacyFromProfile(profileData)
      report.replacedLegacy = true
    }
    profileData.dependencies[PACKAGE_NAME] = version
    if (!profileData.dsh.profile.bundles.includes(PACKAGE_NAME)) profileData.dsh.profile.bundles.push(PACKAGE_NAME)
    await atomicWrite(paths.profilePackage, JSON.stringify(profileData, null, 2) + '\n', profileState.raw ? (profileState.raw.length ? 0o644 : 0o600) : 0o600)

    // 4. cordis.patch.yml.
    let cordisText = cordisRaw
    if (replace && legacyInProfile) {
      const removedLegacy = removeCordisRow(cordisText, LEGACY_ROW_ID)
      if (removedLegacy.removed && legacyRow.name === LEGACY_PACKAGE_NAME) cordisText = removedLegacy.text
    }
    cordisText = upsertCordisRow(cordisText, {
      name: PACKAGE_NAME,
      port: preserveEndpoint && existingEndpoint ? existingEndpoint.port : port,
      dashboard: true,
      endpointFile: scope.endpointFile,
      workersFile: scope.workersFile,
    })
    await atomicWrite(paths.cordisPatch, cordisText, 0o600)

    // 5. Codex MCP registration.
    if (mcpWanted) {
      let configText = configRaw
      if (replace && legacyInProfile) {
        const legacyUrl = readMcpServerUrl(configText, LEGACY_MCP_NAME)
        if (legacyUrl && (/\/mcp\//.test(legacyUrl) || /127\.0\.0\.1|localhost/.test(legacyUrl))) {
          configText = removeMcpServerToml(configText, LEGACY_MCP_NAME)
        }
      }
      const mcpUrl = `http://127.0.0.1:${port}/mcp/${token}`
      configText = upsertMcpServerToml(configText, scope.mcpName, mcpUrl)
      await mkdir(scope.codexHome, { recursive: true })
      await atomicWrite(paths.codexConfig, configText, 0o600)
      report.mcpRegistered = true
    }

    // 6. Codex hooks (runtime + hooks.json + wrapper).
    if (hooksWanted && hooksData) {
      const plan = await buildHooksPlan(scope, targetDir)
      await mkdir(paths.hooksDir, { recursive: true, mode: 0o700 })
      // Write the runtime before hooks.json can point at it.
      await backup.trackFile(plan.runtimePath)
      const previousRuntime = await readRegularText(plan.runtimePath)
      if (previousRuntime === null) await writeFile(plan.runtimePath, plan.script, { flag: 'wx', mode: 0o600 })
      else if (previousRuntime !== plan.script) throw new Error(`hook runtime exists with different contents: ${plan.runtimePath}`)
      const merged = mergeHooksJson(hooksRaw, paths.hooksDir, plan.command)
      await atomicWrite(paths.hooksFile, merged.text, 0o600)
      report.hooksInstalled = true
      report.hooksChanged = true
      // Remove old generated bridge runtimes so the .cmd wrapper's bridge-*.mjs glob resolves to ours.
      for (const file of await listBridgeRuntimeFiles(paths.hooksDir)) {
        if (resolve(file) === resolve(plan.runtimePath)) continue
        await backup.trackFile(file)
        await unlink(file).catch(() => {})
      }
      if (process.platform === 'win32') {
        const wrapperPath = join(paths.hooksDir, WRAPPER_NAME)
        await backup.trackFile(wrapperPath)
        await writeFile(wrapperPath, wrapperContent(), { mode: 0o600 })
      }
      if (replace && legacyInProfile) {
        await backup.trackFile(join(paths.hooksDir, LEGACY_WRAPPER_NAME))
        await unlink(join(paths.hooksDir, LEGACY_WRAPPER_NAME)).catch(() => {})
      }
    }

    // 7. Install state for status/uninstall.
    const state: InstallState = {
      schemaVersion: 1,
      package: PACKAGE_NAME,
      version,
      installedAt: new Date().toISOString(),
      dshHome: scope.dshHome,
      profile: scope.profile,
      codexHome: scope.codexHome,
      targetDir,
      port: preserveEndpoint && existingEndpoint ? existingEndpoint.port : port,
      endpointFile: scope.endpointFile,
      workersFile: scope.workersFile,
      mcpName: scope.mcpName,
      mcpRegistered: report.mcpRegistered,
      hooksInstalled: report.hooksInstalled,
      backupDir: backup.dir,
    }
    await atomicWrite(paths.installState, JSON.stringify(state, null, 2) + '\n', 0o600)

    report.nextSteps = [
      'Restart DSH Desktop (or reload the desktop profile) so the new plugin row loads.',
      'Restart Codex to pick up the MCP server and hook configuration; trust the hooks when prompted.',
      `Check health with: dsh-codex-subagent doctor`,
    ]
    return report
  } catch (error) {
    let rollbackNote = ''
    try {
      await backup.rollback()
      rollbackNote = `; changes rolled back (backup kept at ${backup.dir})`
    } catch (rollbackError) {
      rollbackNote = `; rollback was incomplete (backup at ${backup.dir}): ${safeMessage(rollbackError)}`
    }
    throw new Error(`install failed: ${safeMessage(error)}${rollbackNote}`)
  } finally {
    // Nothing staged outside stagePayload remains; stagePayload cleans up on failure.
    void createdStaging
  }
}

function collectOwnedFromData(data: HooksData, hooksDir: string): OwnedHook[] {
  const out: OwnedHook[] = []
  for (const event of Object.keys(data.hooks)) {
    for (const group of data.hooks[event] ?? []) {
      for (const handler of Array.isArray(group?.hooks) ? group.hooks : []) {
        const owned = ownedHookHandler(handler, hooksDir)
        if (owned) out.push(owned)
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export interface StatusProfileState {
  exists: boolean
  valid: boolean
  dependency: string | null
  bundleRegistered: boolean
}

export interface StatusCordis {
  found: boolean
  name: string | null
  port: number | null
  dashboard: string | null
  endpointFile: string | null
  workersFile: string | null
}

export interface StatusEndpoint {
  file: string
  exists: boolean
  valid: boolean
  port: number | null
  pidAlive: boolean
  portOpen: boolean
  reachable: boolean
  error: string | undefined
}

export interface StatusHooks {
  dir: string
  configured: boolean
  installed: boolean
  active: boolean
  runtimeExists: boolean
  wrapperExists: boolean
  configuredHandlers?: number
  runtimeMatches?: boolean
  expectedRuntime?: string
  error?: string
}

export interface StatusMcp {
  name: string
  configFile: string
  configured: boolean
  urlIsLoopback: boolean
}

export interface StatusReport {
  installed: boolean
  partial: boolean
  package: string
  version: string | null
  availableVersion: string | null
  dshHome: string
  profile: string
  profileDir: string
  codexHome: string
  targetDir: string
  targetDirExists: boolean
  profileState: StatusProfileState
  cordis: StatusCordis
  legacy: { found: boolean }
  endpoint: StatusEndpoint
  workersFile: string
  mcp: StatusMcp
  hooks: StatusHooks
}

export async function getStatus(options: ScopeOptions = {}): Promise<StatusReport> {
  const scope = resolveScope(options)
  const paths = scopePaths(scope)
  let payload: ResolvedPayload | null = null
  try { payload = await resolvePayload(options.packageRoot) } catch {}

  let targetManifest: PackageManifest | null = null
  try { targetManifest = await manifestAt(scope.targetDir) } catch {}
  const targetDirExists = await pathExists(scope.targetDir)

  let profile: StatusProfileState = { exists: false, valid: false, dependency: null, bundleRegistered: false }
  try {
    const raw = await readRegularText(paths.profilePackage)
    if (raw !== null) {
      const data: JsonValue = JSON.parse(raw)
      const record = isObject(data) ? data : null
      const dependencies = record && isObject(record.dependencies) ? record.dependencies : null
      const dependency = dependencies?.[PACKAGE_NAME]
      const dsh = record && isObject(record.dsh) ? record.dsh : null
      const dshProfile = dsh && isObject(dsh.profile) ? dsh.profile : null
      profile = {
        exists: true,
        valid: true,
        dependency: typeof dependency === 'string' ? dependency : null,
        bundleRegistered: !!dshProfile && Array.isArray(dshProfile.bundles) && dshProfile.bundles.includes(PACKAGE_NAME),
      }
    }
  } catch {
    profile = { exists: true, valid: false, dependency: null, bundleRegistered: false }
  }

  let cordisText = ''
  try { cordisText = (await readRegularText(paths.cordisPatch)) ?? '' } catch {}
  const row = readCordisRow(cordisText, ROW_ID)
  const legacyRow = readCordisRow(cordisText, LEGACY_ROW_ID)

  let configText = ''
  try { configText = (await readRegularText(paths.codexConfig)) ?? '' } catch {}
  const mcpUrl = readMcpServerUrl(configText, scope.mcpName)

  // Endpoint + liveness (token/url are never part of the report).
  const endpoint: StatusEndpoint = { file: scope.endpointFile, exists: false, valid: false, port: null, pidAlive: false, portOpen: false, reachable: false, error: undefined }
  let endpointInfo: EndpointInfo | null = null
  try {
    const raw = await readRegularText(scope.endpointFile)
    if (raw !== null) {
      endpoint.exists = true
      try {
        const parsed: JsonValue = JSON.parse(raw)
        if (validEndpoint(parsed)) {
          endpointInfo = parsed
          endpoint.valid = true
          endpoint.port = parsed.port
          endpoint.pidAlive = isProcessAlive(parsed.pid)
          endpoint.portOpen = await probePort(parsed.port)
          if (endpoint.portOpen) {
            const ping = await pingEndpoint(endpointInfo, 1200)
            endpoint.reachable = ping.ok
            if (!ping.ok) endpoint.error = ping.error
          }
        }
      } catch {
        endpoint.valid = false
      }
    }
  } catch (error) {
    endpoint.error = safeMessage(error)
  }

  const hooks: StatusHooks = { dir: paths.hooksDir, configured: false, installed: false, active: false, runtimeExists: false, wrapperExists: await pathExists(join(paths.hooksDir, WRAPPER_NAME)) }
  try {
    const hooksRaw = await readRegularText(paths.hooksFile)
    const data = parseHooksData(hooksRaw)
    let configuredHandlers = 0
    for (const event of Object.keys(data.hooks)) {
      const groups = data.hooks[event]
      if (!Array.isArray(groups)) continue
      for (const group of groups) {
        for (const handler of Array.isArray(group?.hooks) ? group.hooks : []) {
          if (ownedHookHandler(handler, paths.hooksDir)) configuredHandlers += 1
        }
      }
    }
    hooks.configured = configuredHandlers > 0
    hooks.configuredHandlers = configuredHandlers
    if (hooks.configured) {
      try {
        const plan = await buildHooksPlan(scope, targetDirExists ? targetDirForPlan(scope) : (payload?.payloadDir ?? scope.targetDir))
        const runtime = await readRegularText(plan.runtimePath).catch(() => null)
        hooks.runtimeExists = runtime !== null
        if (runtime !== null) {
          hooks.runtimeMatches = runtime === plan.script
          hooks.installed = configuredHandlers === HOOK_EVENTS.length && runtime === plan.script
          hooks.active = hooks.installed && sameHooksState(data, plan.command)
        } else {
          hooks.expectedRuntime = plan.runtimePath
        }
      } catch (error) {
        hooks.error = safeMessage(error)
      }
    }
  } catch (error) {
    hooks.error = safeMessage(error)
  }

  const installed =
    targetDirExists &&
    !!targetManifest &&
    profile.dependency === targetManifest.version &&
    profile.valid &&
    profile.bundleRegistered &&
    row.found &&
    row.name === PACKAGE_NAME
  const partial = targetDirExists || profile.dependency !== null || profile.bundleRegistered || row.found

  return {
    installed,
    partial: partial && !installed,
    package: PACKAGE_NAME,
    version: targetManifest?.version ?? payload?.version ?? null,
    availableVersion: payload?.version ?? null,
    dshHome: scope.dshHome,
    profile: scope.profile,
    profileDir: scope.profileDir,
    codexHome: scope.codexHome,
    targetDir: scope.targetDir,
    targetDirExists,
    profileState: profile,
    cordis: { found: row.found, name: row.name ?? null, port: row.port ?? null, dashboard: row.dashboard ?? null, endpointFile: row.endpointFile ?? null, workersFile: row.workersFile ?? null },
    legacy: { found: legacyRow.found },
    endpoint,
    workersFile: scope.workersFile,
    mcp: { name: scope.mcpName, configFile: paths.codexConfig, configured: mcpUrl !== null, urlIsLoopback: mcpUrl === null ? false : /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/mcp\//.test(mcpUrl) },
    hooks,
  }
}

function targetDirForPlan(scope: ResolvedScope): string {
  return scope.targetDir
}

// ---------------------------------------------------------------------------
// Doctor
// ---------------------------------------------------------------------------

export interface DoctorCheck {
  name: string
  ok: boolean | 'warn'
  detail: string
}

export interface DoctorReport {
  ok: boolean
  healthy: boolean
  checks: DoctorCheck[]
  failed: number
  warnings: number
  installed: boolean
  profile: string
  dshHome: string
  codexHome: string
}

export async function doctor(options: ScopeOptions = {}): Promise<DoctorReport> {
  const scope = resolveScope(options)
  const paths = scopePaths(scope)
  const status = await getStatus(options)
  const checks: DoctorCheck[] = []
  const add = (name: string, ok: boolean | 'warn', detail: string) => checks.push({ name, ok, detail })

  const nodeMajor = Number(process.versions.node.split('.')[0])
  add('node', nodeMajor >= 20 ? (nodeMajor >= 22 ? true : 'warn') : false, `Node ${process.versions.node} (requires >=20; 22+ recommended)`)

  let profileDirOk = false
  try { profileDirOk = (await lstat(scope.profileDir)).isDirectory() } catch {}
  add('dsh-profile', profileDirOk, profileDirOk ? scope.profileDir : `missing profile directory: ${scope.profileDir}`)

  let cordisText = ''
  try { cordisText = (await readRegularText(paths.cordisPatch)) ?? '' } catch {}
  const row = readCordisRow(cordisText, ROW_ID)
  add('cordis-row', row.found && row.name === PACKAGE_NAME, row.found ? `id=${ROW_ID} name=${row.name ?? '(missing)'} port=${row.port ?? '(default)'}` : `row id "${ROW_ID}" not found in ${paths.cordisPatch}`)
  if (row.found) {
    add(
      'cordis-config',
      row.port === status.endpoint.port && row.endpointFile === scope.endpointFile && row.workersFile === scope.workersFile && row.dashboard === 'true',
      `port=${row.port ?? '(missing)'} dashboard=${row.dashboard ?? '(missing)'} endpointFile=${row.endpointFile ?? '(missing)'} workersFile=${row.workersFile ?? '(missing)'}`,
    )
  }

  add('payload', status.targetDirExists && !!status.version, status.targetDirExists ? `${scope.targetDir} (v${status.version ?? '?'})` : `not installed at ${scope.targetDir}`)
  add('profile-dependency', status.profileState.dependency === status.version && status.profileState.valid, `dependencies["${PACKAGE_NAME}"] = ${status.profileState.dependency ?? '(missing)'} (installed v${status.version ?? '?'})`)
  add('profile-bundle', status.profileState.bundleRegistered === true, status.profileState.bundleRegistered ? `bundles includes ${PACKAGE_NAME}` : `bundles does not include ${PACKAGE_NAME}`)

  // Dependencies of the installed payload must resolve (offline copy).
  let missingDeps: string[] = []
  try {
    const manifest = await manifestAt(scope.targetDir)
    if (!manifest) throw new Error('unreadable payload manifest')
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      if (!(await pathExists(join(scope.targetDir, 'node_modules', dep, 'package.json')))) missingDeps.push(dep)
    }
  } catch { missingDeps = ['(unreadable payload manifest)'] }
  add('payload-dependencies', missingDeps.length === 0, missingDeps.length ? `missing from payload/node_modules: ${missingDeps.join(', ')}` : 'all production dependencies present in payload node_modules')

  if (status.endpoint.valid) {
    add('endpoint-file', true, `${scope.endpointFile} (port ${status.endpoint.port}, token hidden)`)
    add('endpoint-live', status.endpoint.reachable ? true : 'warn', status.endpoint.reachable ? 'MCP loopback ping succeeded' : `bridge not reachable (pidAlive=${status.endpoint.pidAlive}, portOpen=${status.endpoint.portOpen}); start DSH Desktop${status.endpoint.error ? ' — ' + status.endpoint.error : ''}`)
    const mcpUrl = readMcpServerUrl((await readRegularText(paths.codexConfig).catch(() => '')) ?? '', scope.mcpName)
    let mcpOk = false
    let mcpDetail = `[mcp_servers.${scope.mcpName}] not found in ${paths.codexConfig}`
    if (mcpUrl) {
      mcpOk = /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/mcp\/[A-Za-z0-9_-]{32,}$/.test(mcpUrl) && Number(new URL(mcpUrl).port) === status.endpoint.port
      mcpDetail = mcpOk ? `server "${scope.mcpName}" points at port ${status.endpoint.port} (token hidden)` : `server "${scope.mcpName}" URL does not match the endpoint port ${status.endpoint.port}`
    }
    add('mcp-registration', mcpOk, mcpDetail)
  } else {
    add('endpoint-file', false, status.endpoint.exists ? `${scope.endpointFile} is invalid` : `missing ${scope.endpointFile}`)
    add('endpoint-live', false, 'no valid endpoint to probe')
    const mcpUrl = readMcpServerUrl((await readRegularText(paths.codexConfig).catch(() => '')) ?? '', scope.mcpName)
    add('mcp-registration', false, mcpUrl ? `[mcp_servers.${scope.mcpName}] exists but endpoint is invalid` : `[mcp_servers.${scope.mcpName}] not found in ${paths.codexConfig}`)
  }

  if (status.endpoint.valid && !status.hooks.error) {
    add('hooks', status.hooks.active ? true : (status.hooks.configured ? false : 'warn'), status.hooks.active ? 'both Codex hook events installed and match the generated runtime' : (status.hooks.configured ? 'hook entries exist but are stale or the runtime does not match; re-run install --replace' : 'Codex hooks are not installed (install with hooks enabled or use the panel)'))
  } else {
    add('hooks', 'warn', status.hooks.error ? `hooks unreadable: ${status.hooks.error}` : 'hooks not checked')
  }
  add('legacy', status.legacy?.found ? 'warn' : true, status.legacy?.found ? 'legacy subagent-bridge row detected; use install --replace to retire it' : 'no legacy bridge row')

  const failed = checks.filter((check) => check.ok === false)
  const warned = checks.filter((check) => check.ok === 'warn')
  return { ok: failed.length === 0, healthy: failed.length === 0 && warned.length === 0, checks, failed: failed.length, warnings: warned.length, installed: status.installed, profile: scope.profile, dshHome: scope.dshHome, codexHome: scope.codexHome }
}

// ---------------------------------------------------------------------------
// Uninstall
// ---------------------------------------------------------------------------

export interface UninstallReport {
  removed: boolean
  package: string
  profile: string
  dshHome: string
  codexHome: string
  targetDir: string
  backupDir: string
  warnings: string[]
  payloadRemoved: boolean
  profileDependencyRemoved: boolean
  bundleEntryRemoved: boolean
  cordisRowRemoved: boolean
  mcpRemoved: boolean
  hooksRemoved: number
  endpointRemoved: boolean
  message: string
}

export async function uninstall(options: InstallOptions = {}): Promise<UninstallReport> {
  const scope = resolveScope(options)
  const paths = scopePaths(scope)
  const force = options.force === true
  const warnings: string[] = []
  const state = await readInstallState(paths.installState)
  const savedMcpName = state?.mcpName
  const mcpName = scope.mcpName || (typeof savedMcpName === 'string' && savedMcpName ? savedMcpName : '') || DEFAULT_MCP_NAME

  let profileState: { raw: Buffer | null; data: ProfileData }
  try {
    profileState = await readProfileForEdit(paths.profilePackage)
  } catch (error) {
    profileState = { raw: null, data: { dependencies: {}, dsh: { profile: { bundles: [] } } } }
    warnings.push(`profile package.json unreadable: ${safeMessage(error)}`)
  }
  const depVersion = profileState.data.dependencies[PACKAGE_NAME] ?? null
  const bundleRegistered = Array.isArray(profileState.data.dsh.profile.bundles) && profileState.data.dsh.profile.bundles.includes(PACKAGE_NAME)
  const cordisRaw = (await readRegularText(paths.cordisPatch).catch(() => null)) ?? ''
  const row = readCordisRow(cordisRaw, ROW_ID)
  const targetExists = await pathExists(scope.targetDir)
  let endpointExisting: EndpointInfo | null = null
  try {
    const raw = await readRegularText(scope.endpointFile)
    if (raw) {
      const parsed: JsonValue = JSON.parse(raw)
      if (validEndpoint(parsed)) endpointExisting = parsed
    }
  } catch {}
  const endpointLive = endpointExisting ? ((isProcessAlive(endpointExisting.pid) && (await probePort(endpointExisting.port))) || (await pingEndpoint(endpointExisting, 800)).ok) : false
  if (endpointLive && !force) {
    throw new Error(`the bridge still appears to be running (port ${endpointExisting?.port ?? ''}). Stop DSH Desktop first, then re-run uninstall (or pass --force).`)
  }

  const installedAnything = targetExists || depVersion !== null || bundleRegistered || row.found
  const backup = await newBackupSession(scope, 'uninstall')
  const report: UninstallReport = {
    removed: false, package: PACKAGE_NAME, profile: scope.profile, dshHome: scope.dshHome, codexHome: scope.codexHome,
    targetDir: scope.targetDir, backupDir: backup.dir, warnings,
    payloadRemoved: false, profileDependencyRemoved: false, bundleEntryRemoved: false, cordisRowRemoved: false,
    mcpRemoved: false, hooksRemoved: 0, endpointRemoved: false, message: '',
  }
  if (!installedAnything && !(await pathExists(scope.endpointFile))) {
    report.removed = false
    report.message = 'nothing to uninstall'
    // Do not leave an empty backup session behind.
    await rm(backup.dir, { recursive: true, force: true }).catch(() => {})
    return report
  }

  try {
    await backup.trackFile(paths.profilePackage)
    await backup.trackFile(paths.cordisPatch)
    await backup.trackFile(paths.codexConfig)
    await backup.trackFile(paths.hooksFile)
    await backup.trackFile(paths.installState)
    await backup.trackFile(scope.endpointFile)
    if (targetExists) await backup.trackDir(scope.targetDir)
    for (const file of await listBridgeRuntimeFiles(paths.hooksDir)) await backup.trackFile(file)
    await backup.trackFile(join(paths.hooksDir, WRAPPER_NAME))
    await backup.saveManifest()

    // 1. Hooks first: remove our bridge-owned groups and generated runtimes.
    const hooksRaw = await readRegularText(paths.hooksFile)
    if (hooksRaw !== null) {
      const stripped = stripHooksJson(hooksRaw, paths.hooksDir)
      if (stripped.changed) {
        await atomicWrite(paths.hooksFile, stripped.text, 0o600)
        report.hooksRemoved = stripped.removed.length
        const referenced = referencedRuntimePaths(stripped.data, paths.hooksDir)
        for (const file of await listBridgeRuntimeFiles(paths.hooksDir)) {
          if (referenced.has(file)) continue
          await backup.trackFile(file)
          await unlink(file).catch(() => {})
        }
      }
    }
    await backup.trackFile(join(paths.hooksDir, WRAPPER_NAME))
    await unlink(join(paths.hooksDir, WRAPPER_NAME)).catch(() => {})

    // 2. MCP server table.
    const configRaw = (await readRegularText(paths.codexConfig)) ?? ''
    if (readMcpServerUrl(configRaw, mcpName) !== null) {
      await atomicWrite(paths.codexConfig, removeMcpServerToml(configRaw, mcpName), 0o600)
      report.mcpRemoved = true
    }

    // 3. cordis row.
    const removedRow = removeCordisRow(cordisRaw, ROW_ID)
    if (removedRow.removed) {
      await atomicWrite(paths.cordisPatch, removedRow.text, 0o600)
      report.cordisRowRemoved = true
    }

    // 4. Profile dependency + bundle.
    if (profileState.raw !== null) {
      if (Object.prototype.hasOwnProperty.call(profileState.data.dependencies, PACKAGE_NAME)) {
        delete profileState.data.dependencies[PACKAGE_NAME]
        report.profileDependencyRemoved = true
      }
      const bundles = profileState.data.dsh.profile.bundles
      const filtered = bundles.filter((name) => name !== PACKAGE_NAME)
      if (filtered.length !== bundles.length) {
        profileState.data.dsh.profile.bundles = filtered
        report.bundleEntryRemoved = true
      }
      await atomicWrite(paths.profilePackage, JSON.stringify(profileState.data, null, 2) + '\n', 0o600)
    }

    // 5. Payload directory.
    if (targetExists) {
      const stat = await lstat(scope.targetDir)
      if (stat.isSymbolicLink()) await unlink(scope.targetDir)
      else if (stat.isDirectory()) await rm(scope.targetDir, { recursive: true, force: true })
      report.payloadRemoved = true
    }

    // 6. Endpoint + install marker. Workers/preferences, backups and legacy bridge data are preserved.
    if (await pathExists(scope.endpointFile)) {
      try {
        await unlink(scope.endpointFile)
      } catch (error) {
        if (!isErrorWithCode(error) || error.code !== 'ENOENT') throw error
      }
      report.endpointRemoved = true
    }
    await unlink(paths.installState).catch(() => {})
    report.removed = true
    report.message = 'uninstalled; backups and workers history were kept'
    return report
  } catch (error) {
    let rollbackNote = ''
    try {
      await backup.rollback()
      rollbackNote = `; changes rolled back (backup kept at ${backup.dir})`
    } catch (rollbackError) {
      rollbackNote = `; rollback was incomplete (backup at ${backup.dir}): ${safeMessage(rollbackError)}`
    }
    throw new Error(`uninstall failed: ${safeMessage(error)}${rollbackNote}`)
  }
}

// ---------------------------------------------------------------------------
// Catalog helpers for CLI
// ---------------------------------------------------------------------------

export interface ToolSummaryInput {
  description?: string | null
}

export function toolSummary(tool: ToolSummaryInput | null | undefined): string {
  return firstLine(tool?.description, 110)
}

export { firstLine }
