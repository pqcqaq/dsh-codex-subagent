// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).
import { createHash, randomUUID } from 'node:crypto'
import { access, constants, lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

/** JSON value read from hooks.json; `undefined` is allowed so parsed entries can be deleted. */
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue | undefined }
type JsonObject = { [key: string]: JsonValue | undefined }

/** One command entry inside a Codex hook group. Unknown keys are preserved verbatim. */
interface HookHandler extends JsonObject {
  type?: JsonValue
  command?: JsonValue
  timeout?: JsonValue
  statusMessage?: JsonValue
}

/** One group of Codex hook handlers. Unknown keys are preserved verbatim. */
interface HookGroup extends JsonObject {
  matcher?: JsonValue
  hooks: HookHandler[]
}

type HookEvent = 'UserPromptSubmit' | 'PreToolUse'
const events: readonly HookEvent[] = ['UserPromptSubmit', 'PreToolUse']
type HookGroupMap = { [event: string]: HookGroup[] | undefined }

/** Shape of hooks.json after parse() validation; unrelated top-level keys survive a rewrite. */
interface HooksFile extends JsonObject {
  hooks: HookGroupMap
}

export type CodexHookAction = 'status' | 'install' | 'remove'
const actions: readonly string[] = ['status', 'install', 'remove']
function isHookAction(value: string): value is CodexHookAction {
  return actions.includes(value)
}

export interface CodexHookResult {
  installed: boolean
  needsUpdate: boolean
  issue?: string
  lastSeenAt?: number
  changed?: boolean
  backedUp?: boolean
}

/** The subset of resolved settings the hook installer reads. */
export interface CodexHookSettings {
  endpointFile: string
  workersFile: string
  orchestrator?: { mode?: string }
}

/** The subset of bridge state the hook installer reads and resets. */
export interface CodexHookState {
  lastCodexHookAt?: number
}

export type CodexHooks = (action: string) => Promise<CodexHookResult>

const marker = ' --dsh-bridge-hook-v1'
const matcher =
  '^(Bash|apply_patch|Edit|Write|spawn_agent|Agent|mcp__.+__dsh_(spawn|task|dispatch|batch|followup))$'
const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
const writable = new Set<string>()

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isHookGroup(value: JsonValue | undefined): value is HookGroup {
  if (!isJsonObject(value)) return false
  const hooks = value.hooks
  return Array.isArray(hooks) && hooks.every((handler) => isJsonObject(handler))
}

function errnoCode(error: Error): string | undefined {
  return 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

function quote(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error('Hook 路径包含不支持的字符。')
  if (process.platform === 'win32') {
    if (/["%\x60$!]/.test(value)) throw new Error('Hook 路径包含不支持的字符。')
    return '"' + value + '"'
  }
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

async function nodeBinary(): Promise<string> {
  // Electron's executable can launch the GUI instead of running a Node script.
  if (/^node(?:\.exe)?$/i.test(basename(process.execPath))) return process.execPath
  const paths = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    join(homedir(), '.volta', 'bin'),
    ...(process.env.PATH ?? '').split(delimiter),
  ]
  // A desktop launch on macOS often has no shell profile or nvm PATH.
  const nvm = join(homedir(), '.nvm', 'versions', 'node')
  const versions: string[] = await readdir(nvm).catch(() => [])
  for (const version of versions
    .filter((v) => /^v\d+\.\d+\.\d+$/.test(v) && Number(v.slice(1).split('.')[0]) >= 22)
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })))
    paths.push(join(nvm, version, 'bin'))
  for (const dir of paths.filter(isAbsolute)) {
    const file = join(dir, process.platform === 'win32' ? 'node.exe' : 'node')
    try {
      await access(file, constants.X_OK)
      return file
    } catch {}
  }
  throw new Error('找不到独立的 Node.js 运行环境。请安装 Node.js 22 或更高版本后再配置。')
}

async function regular(path: string): Promise<string | null> {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('配置路径不是独立的普通文件，已停止修改。')
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && errnoCode(error) === 'ENOENT') return null
    throw error
  }
}

async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await lstat(path)).isDirectory()) throw new Error('配置目录不能是符号链接。')
}

async function replace(path: string, before: string | null, after: string): Promise<void> {
  const suffix = randomUUID()
  const tmp = path + '.' + suffix + '.tmp'
  await writeFile(tmp, after, { flag: 'wx', mode: 0o600 })
  try {
    if (before != null) await writeFile(path + '.dsh-' + suffix + '.bak', before, { flag: 'wx', mode: 0o600 })
    if ((await regular(path)) !== before) throw new Error('配置已被其他程序修改，请重新检查。')
    await rename(tmp, path)
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

/**
 * Validate hooks.json without discarding data this plugin does not understand.
 * Unknown top-level keys and unknown hook fields are kept so a rewrite stays additive.
 */
function parse(raw: string | null): HooksFile {
  try {
    const data: JsonValue = raw == null ? {} : JSON.parse(raw)
    if (!isJsonObject(data)) throw new Error()
    const hooks = data.hooks
    if (hooks !== undefined && !isJsonObject(hooks)) throw new Error()
    const map: JsonObject = hooks ?? {}
    for (const event of events) {
      const groups = map[event]
      if (groups === undefined) continue
      if (!Array.isArray(groups) || !groups.every(isHookGroup)) throw new Error()
    }
    if (hooks === undefined) data.hooks = map
    return data as HooksFile
  } catch {
    throw new Error('hooks.json 无法安全合并，请检查 JSON 格式。原文件未修改。')
  }
}

function group(event: HookEvent, command: string): HookGroup {
  const handler: HookHandler = {
    type: 'command',
    command,
    timeout: 5,
    statusMessage: event === 'UserPromptSubmit' ? 'DSH · 读取编排策略' : 'DSH · 检查执行方式',
  }
  return {
    ...(event === 'PreToolUse' ? { matcher } : {}),
    hooks: [handler],
  }
}

interface OwnedHook {
  hash: string
  path: string
}

function isCurrentInstallation(current: { event: HookEvent; g: HookGroup }[], command: string): boolean {
  return (
    current.length === 2 &&
    events.every((event) =>
      current.some((entry) => entry.event === event && isDeepStrictEqual(entry.g, group(event, command))),
    )
  )
}

function owned(handler: HookHandler, folder: string): OwnedHook | undefined {
  if (handler.type !== 'command' || typeof handler.command !== 'string' || !handler.command.endsWith(marker)) return
  const hash = handler.command.match(/bridge-([a-f0-9]{64})\.mjs['"] --dsh-bridge-hook-v1$/)?.[1]
  if (!hash) return
  const path = join(folder, 'bridge-' + hash + '.mjs')
  if (handler.command.endsWith(' ' + quote(path) + marker)) return { hash, path }
}

// Only called by the owner panel. Paths, executable and command templates never come from HTTP.
export function codexHooks(
  settings: CodexHookSettings,
  state: CodexHookState,
  home: string = process.env.CODEX_HOME || join(homedir(), '.codex'),
): CodexHooks {
  /* Canonical hook folder for this plugin. The marker and bridge-<hash>.mjs
   * filename stay unchanged so existing hook entries remain recognizable. */
  const folder = join(home, 'dsh-codex-subagent')
  const file = join(home, 'hooks.json')
  async function manage(action: CodexHookAction): Promise<CodexHookResult> {
    if (!isAbsolute(home)) throw new Error('CODEX_HOME 必须为绝对路径。')
    const raw = await regular(file)
    const data = parse(raw)
    const old = new Map<string, string>()
    const current: { event: HookEvent; g: HookGroup }[] = []
    for (const event of events) {
      for (const g of data.hooks[event] ?? []) {
        for (const h of g.hooks) {
          const item = owned(h, folder)
          if (item) {
            old.set(item.path, item.hash)
            current.push({ event, g })
          }
        }
      }
    }
    const config = {
      endpointFile: resolve(settings.endpointFile),
      workersFile: resolve(settings.workersFile),
      defaultMode: settings.orchestrator?.mode ?? 'auto',
    }
    const script =
      (await readFile(new URL('./codex-hook.js', import.meta.url), 'utf8')) +
      '\nawait main(' +
      JSON.stringify(config) +
      ')\n'
    const runtime = join(folder, 'bridge-' + digest(script) + '.mjs')
    const installed = current.length > 0
    let command: string | undefined = undefined
    let issue: string | undefined = undefined
    if (action !== 'remove') {
      try {
        command = quote(await nodeBinary()) + ' ' + quote(runtime) + marker
      } catch (error) {
        issue = error instanceof Error ? error.message : String(error)
      }
    }
    const active =
      installed &&
      command !== undefined &&
      isCurrentInstallation(current, command) &&
      (await regular(runtime)) === script
    if (action === 'status' || (action === 'install' && active) || (action === 'remove' && !installed)) {
      return {
        installed,
        needsUpdate: installed && !active && action !== 'remove',
        issue,
        lastSeenAt: installed ? state.lastCodexHookAt : undefined,
      }
    }
    if (issue) throw new Error(issue)
    await ensureDir(home)
    await ensureDir(folder)
    if (action === 'install') {
      const previous = await regular(runtime)
      if (previous == null) await writeFile(runtime, script, { flag: 'wx', mode: 0o600 })
      else if (previous !== script) throw new Error('Hook 脚本内容已被修改，已停止安装。')
    }
    for (const event of events) {
      if (!data.hooks[event] && action === 'remove') continue
      const groups = (data.hooks[event] ?? []).flatMap((g) => {
        const hooks = g.hooks.filter((h) => !owned(h, folder))
        if (hooks.length === g.hooks.length) return [g]
        return hooks.length ? [{ ...g, hooks }] : []
      })
      if (action === 'install' && command !== undefined) groups.push(group(event, command))
      if (groups.length) data.hooks[event] = groups
      else delete data.hooks[event]
    }
    await replace(file, raw, JSON.stringify(data, null, 2) + '\n')
    state.lastCodexHookAt = undefined
    // Keep unknown or edited files. Only remove exact copies previously installed by the bridge.
    for (const [path, hash] of old) {
      if (path === runtime && action === 'install') continue
      try {
        const content = await regular(path)
        if (content !== null && digest(content) === hash) await unlink(path)
      } catch {}
    }
    return { installed: action === 'install', needsUpdate: false, changed: true, backedUp: raw != null }
  }
  return async (action: string): Promise<CodexHookResult> => {
    if (!isHookAction(action)) throw new Error('未知的 Hook 操作。')
    if (writable.has(file)) throw new Error('正在更新 Codex Hook，请稍后重试。')
    writable.add(file)
    try {
      return await manage(action)
    } finally {
      writable.delete(file)
    }
  }
}
