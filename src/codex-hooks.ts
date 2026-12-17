// @ts-nocheck
// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { createHash, randomUUID } from 'node:crypto'
import { access, constants, lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const events = ['UserPromptSubmit', 'PreToolUse']
const marker = ' --dsh-bridge-hook-v1'
const matcher =
  '^(Bash|apply_patch|Edit|Write|spawn_agent|Agent|mcp__.+__dsh_(spawn|task|dispatch|batch|followup))$'
const digest = (text) => createHash('sha256').update(text).digest('hex')
const writable = new Set()

function quote(value) {
  if (/[\r\n\0]/.test(value)) throw new Error('Hook 路径包含不支持的字符。')
  if (process.platform === 'win32') {
    if (/["%\x60$!]/.test(value)) throw new Error('Hook 路径包含不支持的字符。')
    return '"' + value + '"'
  }
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

async function nodeBinary() {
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
  const versions = await readdir(nvm).catch(() => [])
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

async function regular(path) {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('配置路径不是独立的普通文件，已停止修改。')
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function ensureDir(path) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await lstat(path)).isDirectory()) throw new Error('配置目录不能是符号链接。')
}

async function replace(path, before, after) {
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

function parse(raw) {
  try {
    const data = raw == null ? {} : JSON.parse(raw)
    const obj = (value) => value && typeof value === 'object' && !Array.isArray(value)
    if (!obj(data) || ('hooks' in data && !obj(data.hooks))) throw new Error()
    data.hooks ??= {}
    for (const event of events) {
      if (!(event in data.hooks)) continue
      if (
        !Array.isArray(data.hooks[event]) ||
        !data.hooks[event].every((g) => obj(g) && Array.isArray(g.hooks) && g.hooks.every(obj))
      )
        throw new Error()
    }
    return data
  } catch {
    throw new Error('hooks.json 无法安全合并，请检查 JSON 格式。原文件未修改。')
  }
}

function group(event, command) {
  return {
    ...(event === 'PreToolUse' ? { matcher } : {}),
    hooks: [
      {
        type: 'command',
        command,
        timeout: 5,
        statusMessage: event === 'UserPromptSubmit' ? 'DSH · 读取编排策略' : 'DSH · 检查执行方式',
      },
    ],
  }
}

function owned(handler, folder) {
  if (handler.type !== 'command' || typeof handler.command !== 'string' || !handler.command.endsWith(marker)) return
  const hash = handler.command.match(/bridge-([a-f0-9]{64})\.mjs['"] --dsh-bridge-hook-v1$/)?.[1]
  if (!hash) return
  const path = join(folder, 'bridge-' + hash + '.mjs')
  if (handler.command.endsWith(' ' + quote(path) + marker)) return { hash, path }
}

// Only called by the owner panel. Paths, executable and command templates never come from HTTP.
export function codexHooks(settings, state, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  /* Canonical hook folder for this plugin. The marker and bridge-<hash>.mjs
   * filename stay unchanged so existing hook entries remain recognizable. */
  const folder = join(home, 'dsh-codex-subagent')
  const file = join(home, 'hooks.json')
  async function manage(action) {
    if (!isAbsolute(home)) throw new Error('CODEX_HOME 必须为绝对路径。')
    const raw = await regular(file)
    const data = parse(raw)
    const old = new Map()
    const current = []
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
    let command, issue
    if (action !== 'remove') {
      try {
        command = quote(await nodeBinary()) + ' ' + quote(runtime) + marker
      } catch (error) {
        issue = error.message
      }
    }
    const active =
      installed &&
      !!command &&
      current.length === 2 &&
      events.every((event) =>
        current.some((entry) => entry.event === event && isDeepStrictEqual(entry.g, group(event, command))),
      ) &&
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
      if (action === 'install') groups.push(group(event, command))
      if (groups.length) data.hooks[event] = groups
      else delete data.hooks[event]
    }
    await replace(file, raw, JSON.stringify(data, null, 2) + '\n')
    state.lastCodexHookAt = undefined
    // Keep unknown or edited files. Only remove exact copies previously installed by the bridge.
    for (const [path, hash] of old) {
      if (path === runtime && action === 'install') continue
      try {
        if (digest(await regular(path)) === hash) await unlink(path)
      } catch {}
    }
    return { installed: action === 'install', needsUpdate: false, changed: true, backedUp: raw != null }
  }
  return async (action) => {
    if (!['status', 'install', 'remove'].includes(action)) throw new Error('未知的 Hook 操作。')
    if (writable.has(file)) throw new Error('正在更新 Codex Hook，请稍后重试。')
    writable.add(file)
    try {
      return await manage(action)
    } finally {
      writable.delete(file)
    }
  }
}
