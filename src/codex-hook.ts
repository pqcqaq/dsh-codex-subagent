// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).
// Copied as a standalone, content-addressed ES module. Keep dependencies built-in.
// Never send the user's prompt, command, session, or transcript to the policy endpoint.
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { request, type IncomingMessage } from 'node:http'

/** Any JSON value; hook stdin and files on disk are untrusted input. */
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
type JsonObject = { [key: string]: JsonValue }

/** Configuration baked into the installed hook script by src/codex-hooks.ts. */
export interface HookConfig {
  endpointFile: string
  workersFile: string
  defaultMode: string
}

type HookMode = 'auto' | 'manual' | 'off' | 'strict'
const modes: readonly string[] = ['auto', 'manual', 'off', 'strict']

type HookEventName = 'UserPromptSubmit' | 'PreToolUse'

interface PreToolUseEvent {
  hook_event_name: 'PreToolUse'
  cwd?: string
  tool_name?: string
  tool_input?: { command?: string }
}

interface UserPromptSubmitEvent {
  hook_event_name: 'UserPromptSubmit'
  cwd?: string
}

type HookEvent = PreToolUseEvent | UserPromptSubmitEvent

interface HookPolicy {
  mode: HookMode
  configured: boolean
}

interface Endpoint {
  port: number
  token: string
}

/** Result printed as one JSON line on stdout; an empty object means "no opinion". */
export type HookResult =
  | Record<string, never>
  | {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse'
        permissionDecision: 'deny'
        permissionDecisionReason: string
      }
    }
  | {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit'
        additionalContext: string
      }
    }

type PreToolUseResult =
  | Record<string, never>
  | {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse'
        permissionDecision: 'deny'
        permissionDecisionReason: string
      }
    }

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMode(value: JsonValue | undefined): value is HookMode {
  return typeof value === 'string' && modes.includes(value)
}

function parseJson(source: string): JsonValue {
  const value: JsonValue = JSON.parse(source)
  return value
}

function parseEndpoint(source: string): Endpoint {
  const raw = parseJson(source)
  if (!isJsonObject(raw)) throw new Error()
  const port = raw.port
  const token = raw.token
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error()
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new Error()
  return { port, token }
}

/** Validate the dsh_policy reply before trusting any of its fields. */
function parsePolicy(source: string): HookPolicy {
  const reply = parseJson(source)
  if (!isJsonObject(reply) || reply.id !== 1) throw new Error()
  const result = reply.result
  if (!isJsonObject(result) || result.isError) throw new Error()
  const content = result.content
  if (!Array.isArray(content)) throw new Error()
  const first = content[0]
  if (!isJsonObject(first) || typeof first.text !== 'string') throw new Error()
  const policy = parseJson(first.text)
  if (!isJsonObject(policy) || !isMode(policy.mode) || typeof policy.configured !== 'boolean') throw new Error()
  return { mode: policy.mode, configured: policy.configured }
}

async function probe(config: HookConfig, cwd: string, hook: HookEventName): Promise<HookPolicy> {
  const { port, token } = parseEndpoint(await readFile(config.endpointFile, 'utf8'))
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'dsh_policy', arguments: { cwd, hook } },
  })
  // Fixed loopback destination. No URL from a message, redirect, or shell command.
  const response = await new Promise<string>((done, fail) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        agent: false,
        signal: AbortSignal.timeout(1250),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      },
      (res: IncomingMessage) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('error', fail)
        res.on('data', (chunk: string) => {
          data += chunk
          if (data.length > 8192) res.destroy(new Error())
        })
        res.on('end', () => (res.statusCode === 200 ? done(data) : fail(new Error())))
      },
    )
    req.on('error', fail)
    req.end(body)
  })
  return parsePolicy(response)
}

async function offlineMode(config: HookConfig, cwd: string): Promise<HookMode> {
  let prefs: JsonObject | undefined
  try {
    const file = parseJson(await readFile(config.workersFile, 'utf8'))
    if (isJsonObject(file) && isJsonObject(file.preferences)) prefs = file.preferences
  } catch {}
  let dir = resolve(cwd)
  while (true) {
    const entry = prefs?.[dir]
    if (isJsonObject(entry) && isMode(entry.mode)) return entry.mode
    if (dirname(dir) === dir) break
    dir = dirname(dir)
  }
  const wildcard = prefs?.['*']
  if (isJsonObject(wildcard) && isMode(wildcard.mode)) return wildcard.mode
  return isMode(config.defaultMode) ? config.defaultMode : 'auto'
}

// An intentionally small set of inspection commands for the planner, not a shell parser.
// Builds, tests, arbitrary scripts, redirection and pipelines belong to DSH in strict mode.
function inspection(command: JsonValue | undefined): boolean {
  if (typeof command !== 'string' || !/^[a-zA-Z0-9_.:/ @,+-]+$/.test(command)) return false
  const [bin = '', ...args] = command.trim().split(/ +/)
  if (['pwd', 'ls', 'cat', 'head', 'tail', 'wc'].includes(bin)) return true
  if (bin === 'rg')
    return args.every((a) => !a.startsWith('--pre') && !a.startsWith('-z') && !a.startsWith('--search-zip'))
  return (
    bin === 'git' &&
    ['status', 'diff', 'log', 'show', 'ls-files', 'rev-parse'].includes(args[0] ?? '') &&
    args.every((a) => !a.startsWith('--output') && !a.startsWith('--ext-diff') && !a.startsWith('--textconv'))
  )
}

function strictCheck(event: PreToolUseEvent, online: boolean): PreToolUseResult {
  const tool = event.tool_name ?? ''
  if (tool === 'Bash' && inspection(event.tool_input?.command)) return {}
  if (
    !['Bash', 'apply_patch', 'Edit', 'Write', 'spawn_agent', 'Agent'].includes(tool) &&
    !/^mcp__.+__dsh_(?:spawn|task|dispatch|batch|followup)$/.test(tool)
  )
    return {}
  const reason = online
    ? 'DSH strict mode requires dsh_orchestrate and dsh_workflow for execution. Keep inspection read-only. Delegate builds, tests and edits to DSH.'
    : 'DSH strict mode is active but the local bridge is unavailable. Report the blocker and reconnect DSH before execution.'
  return {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }
}

/** Narrow the parsed hook payload to the fields the hook actually reads. */
function parseHookEvent(raw: JsonValue): HookEvent | undefined {
  if (!isJsonObject(raw)) return undefined
  const hook = raw.hook_event_name
  if (hook !== 'UserPromptSubmit' && hook !== 'PreToolUse') return undefined
  const cwd = typeof raw.cwd === 'string' && raw.cwd !== '' ? raw.cwd : undefined
  if (hook === 'UserPromptSubmit') {
    return cwd === undefined ? { hook_event_name: 'UserPromptSubmit' } : { hook_event_name: 'UserPromptSubmit', cwd }
  }
  const event: PreToolUseEvent = { hook_event_name: 'PreToolUse' }
  if (cwd !== undefined) event.cwd = cwd
  if (typeof raw.tool_name === 'string') event.tool_name = raw.tool_name
  const input = raw.tool_input
  if (isJsonObject(input) && typeof input.command === 'string') event.tool_input = { command: input.command }
  return event
}

export async function runHook(config: HookConfig, rawEvent: JsonValue): Promise<HookResult> {
  const event = parseHookEvent(rawEvent)
  if (event === undefined) return {}
  const hook = event.hook_event_name
  const cwd = event.cwd ?? process.cwd()
  let policy: HookPolicy | undefined
  try {
    policy = await probe(config, cwd, hook)
  } catch {}
  const mode = policy?.mode ?? (await offlineMode(config, cwd))
  if (mode === 'off') return {}
  if (event.hook_event_name === 'PreToolUse') return mode === 'strict' ? strictCheck(event, policy !== undefined) : {}
  const rules: Record<Exclude<HookMode, 'off'>, string> = {
    manual: 'Use DSH orchestration only when explicitly requested. Otherwise work normally.',
    auto: 'Automatically use DSH orchestration for actionable software development, debugging, tests, code review and project documentation requests, including implementation follow-ups. Respect an explicit opt-out. Do not require a trigger phrase.',
    strict:
      'DSH orchestration is required for all development tasks. No direct edits, builds, test execution or native delegation. Use simple read-only inspection commands for planning. Delegate verification commands through DSH and check the evidence.',
  }
  const context = [
    'Codex DSH hook (' + mode + '). ' + rules[mode],
    'Answer ordinary questions and planning-only requests directly. Do not assume permission to implement. For ongoing work reuse the active workflowId and respect stop requests.',
    policy?.configured
      ? 'For orchestration read dsh_policy for the absolute project root. Follow its planner and task types (coding, ui, documentation, review, research, complex). Use dsh_orchestrate and dsh_workflow. Verify results. Do not use native subagents or alternate CLIs. If the DSH tools are missing, report the connection issue.'
      : 'If orchestration applies, report the blocker before execution. ' +
        (policy
          ? 'Configure an executor in DSH under 任务 → 模型分工.'
          : 'The local DSH bridge is offline. Reconnect DSH.'),
  ].join(' ')
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context } }
}

export async function main(config: HookConfig): Promise<void> {
  let data = ''
  process.stdin.setEncoding('utf8')
  const stdin: AsyncIterable<string> = process.stdin
  for await (const chunk of stdin) data += chunk
  const result = await runHook(config, parseJson(data))
  process.stdout.write(JSON.stringify(result) + '\n')
}
