import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createApi, createBridgeServer, handleJsonRpc, loadWorkers } from '../dist/index.js'
import { resolveSettings } from '../dist/src/settings.js'
import { dashboardRoute } from '../dist/src/dashboard.js'
import { codexHooks } from '../dist/src/codex-hooks.js'
import { runHook } from '../dist/src/codex-hook.js'

const original = {
  hooks: {
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo existing' }] }],
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo test' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }],
  },
}
const user = { hook_event_name: 'UserPromptSubmit', prompt: 'test-secret-user-message', session_id: 'private' }
const tool = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } }
async function fixture(t) {
  const home = await mkdtemp(join(process.cwd(), ".hook test's-"))
  const file = join(home, 'hooks.json')
  const settings = resolveSettings({
    endpointFile: join(home, 'endpoint.json'),
    workersFile: join(home, 'workers.json'),
    orchestrator: { executor: 'p/a' },
  })
  const state = {}
  const api = createApi({ get: () => undefined }, state, settings)
  const manage = codexHooks(settings, state, home)
  api.codexHooks = manage
  t.after(async () => {
    await state.saving
    await rm(home, { recursive: true, force: true })
  })
  const profile = (mode, cwd) => api.configure({ cwd, profile: { mode, planner: 'caller', executor: 'p/a' } })
  const read = async () => JSON.parse(await readFile(file, 'utf8'))
  return { home, file, api, settings, state, manage, read, profile }
}

function execute(command, input, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], { env: { ...process.env, ...env } })
    child.on('error', reject)
    let text = '',
      err = ''
    child.stdout.on('data', (buf) => (text += buf))
    child.stderr.on('data', (buf) => (err += buf))
    child.on('close', (code) => {
      try {
        assert.equal(code, 0, err)
        resolve(JSON.parse(text))
      } catch (error) {
        reject(error)
      }
    })
    child.stdin.end(JSON.stringify(input))
  })
}

test('Codex user configuration merges, backs up, repairs and removes only its own entries', async (t) => {
  const h = await fixture(t)
  const old = JSON.stringify(original)
  await writeFile(h.file, old)
  assert.equal((await h.manage('status')).installed, false)
  assert.equal((await h.manage('install')).backedUp, true)
  const first = await h.read()
  assert.deepEqual(first.hooks.Stop, original.hooks.Stop)
  assert.equal(first.hooks.UserPromptSubmit.length, 2)
  assert.equal(first.hooks.PreToolUse.length, 2)
  if (process.platform !== 'win32') assert.equal((await stat(h.file)).mode & 0o777, 0o600)
  const backup = (await readdir(h.home)).find((name) => name.endsWith('.bak'))
  assert.equal(await readFile(join(h.home, backup), 'utf8'), old)
  assert.equal((await h.manage('install')).changed, undefined)
  assert.deepEqual(await h.read(), first)
  first.hooks.PreToolUse.pop()
  await writeFile(h.file, JSON.stringify(first))
  assert.equal((await h.manage('status')).needsUpdate, true)
  await h.manage('install')
  assert.equal((await h.manage('status')).needsUpdate, false)
  const updated = await h.read()
  updated.hooks.UserPromptSubmit[1].hooks.push({ type: 'command', command: 'other' })
  await writeFile(h.file, JSON.stringify(updated))
  await h.manage('remove')
  const expected = structuredClone(original)
  expected.hooks.UserPromptSubmit.push({ hooks: [{ type: 'command', command: 'other' }] })
  assert.deepEqual(await h.read(), expected)
  assert.deepEqual(await readdir(join(h.home, 'dsh-subagent-bridge')), [])
  assert.equal((await h.manage('remove')).installed, false)
})

test('corrupt or linked hook files are left alone', async (t) => {
  const h = await fixture(t)
  for (const raw of ['bad json', 'null', '{"hooks":{"PreToolUse":{}}}']) {
    await writeFile(h.file, raw)
    await assert.rejects(h.manage('install'), /JSON/)
    assert.equal(await readFile(h.file, 'utf8'), raw)
  }
  await rm(h.file)
  const target = join(h.home, 'test.json')
  await writeFile(target, '{}')
  await symlink(target, h.file)
  await assert.rejects(h.manage('install'), /普通文件/)
  assert.equal(await readFile(target, 'utf8'), '{}')
})

test('only same-origin local owner panel actions can install a fixed hook, not MCP', async (t) => {
  const h = await fixture(t)
  const route = dashboardRoute({}, h.api)
  const call = (args, headers = {}) =>
    route.fetch(
      new Request('http://dsh.internal/api/subagent-bridge', {
        method: 'POST',
        headers: { host: 'localhost:3333', origin: 'http://localhost:3333', 'x-bridge-panel': '1', ...headers },
        body: JSON.stringify({ action: 'codexHooks', args }),
      }),
    )
  const args = { action: 'install', confirm: true, home: 'do-not-use', command: 'do-not-use' }
  assert.equal((await call(args, { origin: 'http://example.org' })).status, 403)
  assert.equal((await call(args, { origin: 'http://other', host: 'other' })).status, 403)
  assert.equal((await call({ ...args, confirm: false })).status, 400)
  assert.equal((await call(args, { 'sec-fetch-site': 'cross-site' })).status, 403)
  await assert.rejects(h.read(), /ENOENT/)
  const rpc = await handleJsonRpc(
    { id: 1, method: 'tools/call', params: { name: 'codexHooks', arguments: args } },
    h.api,
  )
  assert.ok(rpc.error || rpc.result?.isError)
  assert.equal((await call(args)).status, 200)
  assert.doesNotMatch(JSON.stringify(await h.read()), /do-not-use/)
  assert.equal((await (await call({ action: 'status' })).json()).installed, true)
  assert.equal((await call({ action: 'remove', confirm: true })).status, 200)
  assert.deepEqual((await h.read()).hooks, {})
})

test('installed commands query real loopback MCP, omit prompts and honor project modes, even offline', { skip: process.platform === 'win32' ? 'upstream fixture executes hooks through /bin/sh; Windows is covered by CLI installer tests' : false }, async (t) => {
  const h = await fixture(t)
  const token = randomBytes(24).toString('base64url')
  const calls = []
  const bridge = createBridgeServer({
    port: 0,
    token,
    api: {
      policy(args) {
        calls.push(args)
        return h.api.policy(args)
      },
    },
  })
  await bridge.listen()
  t.after(() => bridge.close())
  await writeFile(h.settings.endpointFile, JSON.stringify({ port: bridge.port, token }))
  await h.manage('install')
  const json = await h.read()
  assert.ok(!JSON.stringify(json).includes(token))
  const run = (event, env) =>
    execute(json.hooks[event.hook_event_name][0].hooks[0].command, { cwd: h.home, ...event }, env)
  assert.equal(h.api.policy().profile.mode, 'auto')
  const auto = await run(user)
  assert.equal(auto.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(auto.hookSpecificOutput.additionalContext, /Automatically use/)
  assert.doesNotMatch(JSON.stringify(auto), /test-secret/)
  assert.ok((await h.manage('status')).lastSeenAt)
  assert.deepEqual(await run(tool), {})
  assert.equal(calls.length, 2)
  assert.ok(calls.every((c) => Object.keys(c).sort().join(',') === 'cwd,hook,signal'))
  const matcher = new RegExp(json.hooks.PreToolUse[0].matcher)
  assert.ok(matcher.test('mcp__dsh_bridge__dsh_dispatch'))
  for (const removed of ['codex_dispatch', 'claude_dispatch'])
    assert.equal(matcher.test('mcp__dsh_bridge__' + removed), false)
  await h.profile('manual')
  assert.match((await run(user)).hookSpecificOutput.additionalContext, /only when explicitly/)
  await h.profile('off', h.home)
  assert.deepEqual(await run(user), {})
  await assert.rejects(h.api.orchestrate({ cwd: h.home, goal: 'go' }), /disabled/)
  await h.profile('strict', h.home)
  assert.match((await run({ ...user, cwd: join(h.home, 'src') })).hookSpecificOutput.additionalContext, /required/)
  assert.equal((await run(tool)).hookSpecificOutput.permissionDecision, 'deny')
  const dispatch = { ...tool, tool_name: 'mcp__dsh_bridge__dsh_dispatch' }
  assert.equal((await run(dispatch, { DSH_BRIDGE_REVERSE: '1' })).hookSpecificOutput.permissionDecision, 'deny')
  assert.deepEqual(await run({ ...tool, tool_input: { command: 'git status --short' } }), {})
  assert.equal(h.state.workflows.size, 0)
  await bridge.close()
  assert.match((await run(user)).hookSpecificOutput.additionalContext, /offline/)
  assert.match(
    (await run({ ...tool, cwd: join(h.home, 'src') })).hookSpecificOutput.permissionDecisionReason,
    /unavailable/,
  )
  assert.deepEqual(await run({ ...tool, cwd: process.cwd() }), {})
})

test('strict offline policy guards supported shortcuts while allowing inspection and workflows', async (t) => {
  const h = await fixture(t)
  await h.profile('strict')
  const check = (name, command) =>
    runHook(h.settings, { ...tool, tool_name: name, tool_input: { command }, cwd: h.home })
  for (const name of ['apply_patch', 'spawn_agent', 'mcp__dsh-bridge__dsh_spawn', 'mcp__dsh__dsh_batch', 'Agent']) {
    assert.equal((await check(name)).hookSpecificOutput.permissionDecision, 'deny')
  }
  for (const cmd of [
    'npm run build',
    'ls > out',
    'cat file; echo done',
    'git diff --output=patch',
    'rg --pre /custom',
  ]) {
    assert.equal((await check('Bash', cmd)).hookSpecificOutput.permissionDecision, 'deny')
  }
  for (const cmd of ['pwd', 'git status', 'git diff --stat', 'cat src/api.js', 'rg pattern src'])
    assert.deepEqual(await check('Bash', cmd), {})
  assert.deepEqual(await check('mcp__dsh__dsh_workflow'), {})
  assert.deepEqual(await check('mcp__dsh__dsh_orchestrate'), {})
  const restored = {}
  const fresh = createApi({ get: () => undefined }, restored, h.settings)
  await loadWorkers(h.settings, restored)
  assert.equal(fresh.policy().profile.mode, 'strict')
  await assert.rejects(h.profile('invalid'), /Invalid orchestration mode/)
  await assert.rejects(h.manage('execute'), /未知/)
})

test('nested routing overrides inherit strict policy both online and offline', async (t) => {
  const h = await fixture(t)
  const nested = join(h.home, 'nested')
  h.settings.projectRoutes = { [nested]: { coding: 'p/child' }, [h.home]: { documentation: 'p/docs' } }
  await h.profile('strict', h.home)
  await h.api.configure({ cwd: nested, profile: { planner: 'caller', executor: 'p/a' } })
  const cwd = join(nested, 'src')
  const p = h.api.policy({ cwd }).profile
  assert.equal(p.mode, 'strict')
  assert.equal(p.routes.coding, 'p/child')
  assert.equal(p.routes.documentation, 'p/docs')
  const offline = await runHook({ ...h.settings, projectRoots: [nested] }, { ...tool, cwd })
  assert.equal(offline.hookSpecificOutput.permissionDecision, 'deny')
  await h.profile('off', nested)
  assert.deepEqual(await runHook(h.settings, { ...tool, cwd }), {})
})
