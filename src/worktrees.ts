// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ObservedCheck } from './checks.js'
import { isJsonArray, type JsonValue } from './utils.js'
import type { BridgeSettings, ChangeSummary, WorktreeInfo } from './types.js'

const exec = promisify(execFile)

/** Settings needed to allocate an isolated worktree. */
export type WorktreeSettings = Pick<BridgeSettings, 'worktreeRoot'>

/** Arguments accepted by the dsh_worktree tool; every field is untrusted JSON and validated here. */
export interface WorktreeInspectOptions {
  action?: JsonValue
  files?: JsonValue
  confirm?: JsonValue
}

/** Result of removing a clean worktree: only the branch and removed flag are reported. */
export interface RemovedWorktree {
  removed: true
  branch: string
  /** Observed check results attached by the management layer, when any. */
  checks?: ObservedCheck[]
}

export type WorktreeInspectResult = ChangeSummary | RemovedWorktree

async function git(cwd: string, args: readonly string[], env: Record<string, string> = {}): Promise<string> {
  const { stdout } = await exec('git', ['--literal-pathspecs', '-C', cwd, ...args], {
    env: { ...process.env, ...env },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30000,
    encoding: 'utf8',
  })
  return stdout
}

/** Extract the console output git printed for a failed command. */
function gitErrorText(error: Error): string {
  if ('stderr' in error && error.stderr != null) return String(error.stderr)
  return String(error.message)
}

/** Validate the optional file selection and return the narrowed paths. */
function selectFiles(files: JsonValue | undefined): string[] | undefined {
  if (files === undefined) return undefined
  if (!isJsonArray(files) || !files.length) throw new Error('Invalid file selection')
  const selected: string[] = []
  for (const file of files) {
    if (typeof file !== 'string' || !file || isAbsolute(file) || file.split('/').includes('..'))
      throw new Error('Invalid file selection')
    selected.push(file)
  }
  return selected
}

export async function createTree(settings: WorktreeSettings, cwd: string | undefined): Promise<WorktreeInfo> {
  const root = cwd ?? ''
  if (!isAbsolute(root)) throw new Error('Worktree isolation requires an absolute repository root')
  const repo = (await git(root, ['rev-parse', '--show-toplevel'])).trim()
  if ((await realpath(root)) !== (await realpath(repo))) throw new Error('Use the repository root for isolation')
  const base = (await git(repo, ['rev-parse', '--verify', 'HEAD'])).trim()
  const name = 'dsh-' + randomUUID()
  const branch = 'feat/' + name
  const path = resolve(settings.worktreeRoot, name, basename(repo))
  await mkdir(settings.worktreeRoot, { recursive: true, mode: 0o700 })
  await git(repo, ['worktree', 'add', '-b', branch, path, base])
  return { path, repo, base, branch }
}

export async function inspectTree(
  tree: WorktreeInfo | null | undefined,
  options: WorktreeInspectOptions = {},
): Promise<WorktreeInspectResult> {
  const { action = 'summary', files, confirm } = options
  if (!tree || tree.removed) throw new Error('No active bridge worktree')
  const { path, repo, base, branch } = tree
  if (
    (await git(path, ['branch', '--show-current'])).trim() !== branch ||
    (await realpath((await git(path, ['rev-parse', '--show-toplevel'])).trim())) !== (await realpath(path))
  ) {
    throw new Error('Worktree identity changed')
  }
  if (action === 'cleanup') {
    if (confirm !== true) throw new Error('Cleanup requires explicit confirmation')
    // Git refuses dirty trees. Keep the branch, including any commits.
    await git(repo, ['worktree', 'remove', path])
    tree.removed = true
    return { removed: true, branch }
  }
  if (action !== 'summary' && action !== 'diff' && action !== 'apply') throw new Error('Unknown worktree action')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-index-'))
  try {
    // Use a disposable index so staged, unstaged and new files are visible together.
    const env: Record<string, string> = { GIT_INDEX_FILE: join(dir, 'index') }
    await git(path, ['read-tree', 'HEAD'], env)
    await git(path, ['add', '-A', '--', '.'], env)
    const selected = selectFiles(files)
    const diff = (flags: readonly string[]): Promise<string> =>
      git(
        path,
        ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', ...flags, base, '--', ...(selected ?? [])],
        env,
      )
    const changed = (await diff(['--name-only', '-z'])).split('\0').filter(Boolean)
    const result: ChangeSummary = { files: changed, stat: (await diff(['--shortstat'])).trim(), branch, base }
    if (!changed.length) return result
    const patch = await diff(['--binary'])
    const file = join(dir, 'patch')
    await writeFile(file, patch, { mode: 0o600 })
    try {
      await git(repo, ['apply', '--check', file])
      result.conflicts = false
    } catch (error) {
      result.conflicts = true
      result.issue = gitErrorText(error instanceof Error ? error : new Error(String(error))).slice(0, 1000)
    }
    if (action === 'diff') return { ...result, diff: patch.slice(0, 40000), truncated: patch.length > 40000 }
    if (action === 'apply') {
      if (confirm !== true || selected === undefined)
        throw new Error('Applying requires confirm:true and an explicit file list')
      if (changed.some((f) => !selected.includes(f))) throw new Error('Select individual files, not directories')
      if (!result.conflicts) await git(repo, ['apply', file])
      result.applied = !result.conflicts
    }
    return result
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Re-exported so callers that only handle change summaries can name the shared shape. */
export type { ChangeSummary, WorktreeInfo }
