// @ts-nocheck
// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
// Copied as a standalone, content-addressed ES module. Keep dependencies built-in.
// Never send the user's prompt, command, session, or transcript to the policy endpoint.
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { request } from 'node:http'

const modes = ['auto', 'manual', 'off', 'strict']

async function probe(config, cwd, hook) {
  const { port, token } = JSON.parse(await readFile(config.endpointFile, 'utf8'))
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new Error()
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'dsh_policy', arguments: { cwd, hook } },
  })
  // Fixed loopback destination. No URL from a message, redirect, or shell command.
  const response = await new Promise((done, fail) => {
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
      (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('error', fail)
        res.on('data', (chunk) => {
          data += chunk
          if (data.length > 8192) res.destroy(new Error())
        })
        res.on('end', () => (res.statusCode === 200 ? done(data) : fail(new Error())))
      },
    )
    req.on('error', fail)
    req.end(body)
  })
  const reply = JSON.parse(response)
  if (reply.result?.isError || reply.id !== 1) throw new Error()
  const policy = JSON.parse(reply.result.content[0].text)
  if (!modes.includes(policy.mode) || typeof policy.configured !== 'boolean') throw new Error()
  return policy
}

async function offlineMode(config, cwd) {
  let prefs
  try {
    prefs = JSON.parse(await readFile(config.workersFile, 'utf8')).preferences
  } catch {}
  let dir = resolve(cwd)
  while (true) {
    if (modes.includes(prefs?.[dir]?.mode)) return prefs[dir].mode
    if (dirname(dir) === dir) break
    dir = dirname(dir)
  }
  return prefs?.['*']?.mode ?? config.defaultMode ?? 'auto'
}

// An intentionally small set of inspection commands for the planner, not a shell parser.
// Builds, tests, arbitrary scripts, redirection and pipelines belong to DSH in strict mode.
function inspection(command) {
  if (typeof command !== 'string' || !/^[a-zA-Z0-9_.:/ @,+-]+$/.test(command)) return false
  const [bin, ...args] = command.trim().split(/ +/)
  if (['pwd', 'ls', 'cat', 'head', 'tail', 'wc'].includes(bin)) return true
  if (bin === 'rg')
    return args.every((a) => !a.startsWith('--pre') && !a.startsWith('-z') && !a.startsWith('--search-zip'))
  return (
    bin === 'git' &&
    ['status', 'diff', 'log', 'show', 'ls-files', 'rev-parse'].includes(args[0]) &&
    args.every((a) => !a.startsWith('--output') && !a.startsWith('--ext-diff') && !a.startsWith('--textconv'))
  )
}

function strictCheck(event, online) {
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

export async function runHook(config, event) {
  const hook = event.hook_event_name
  if (!['UserPromptSubmit', 'PreToolUse'].includes(hook)) return {}
  const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : process.cwd()
  let policy
  try {
    policy = await probe(config, cwd, hook)
  } catch {}
  const mode = policy?.mode ?? (await offlineMode(config, cwd))
  if (mode === 'off') return {}
  if (hook === 'PreToolUse') return mode === 'strict' ? strictCheck(event, !!policy) : {}
  const rules = {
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
  return { hookSpecificOutput: { hookEventName: hook, additionalContext: context } }
}

export async function main(config) {
  let data = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) data += chunk
  const result = await runHook(config, JSON.parse(data))
  process.stdout.write(JSON.stringify(result) + '\n')
}
