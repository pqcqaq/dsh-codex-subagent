import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createApi, handleJsonRpc, loadWorkers } from '../dist/index.js'
import { resolveSettings } from '../dist/src/settings.js'
import { onSessionEvent } from '../dist/src/tracking.js'
import { dashboardRoute } from '../dist/src/dashboard.js'

async function fixture(t, config = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orchestration-'))
  const settings = resolveSettings({
    workersFile: join(dir, 'workers.json'),
    worktreeRoot: join(dir, 'trees'),
    dispatchPerMinute: 1000,
    orchestrator: { executor: ['p/a', 'p/b'] },
    ...config,
  })
  const sessions = new Map(),
    agents = new Map(),
    listeners = new Set(),
    requests = [],
    selections = [],
    state = {}
  const emit = (s, type, data) => {
    const e = { seq: ++s.seq, type, data }
    s.events.push(e)
    for (const fn of listeners) fn(s, e)
    onSessionEvent(ctx, state, settings, s, e)
  }
  const finish = (
    id,
    message = 'ok',
    reason = 'completed',
    usage = { inputTokens: 2, outputTokens: 3, cacheReadTokens: 5, totalTokens: 10 },
  ) => {
    const s = sessions.get(id)
    if (message) emit(s, 'assistant/message', { message: { content: [{ type: 'text', text: message }] }, usage })
    agents.get(id).status = 'idle'
    emit(s, 'turn/end', { turn: s.turn, reason: { kind: reason } })
  }
  const service = {
    async create({ cwd }) {
      const id = 'session-' + (sessions.size + 1)
      sessions.set(id, {
        id,
        cwd,
        seq: 0,
        turn: 0,
        events: [],
        snapshotEvents() {
          return this.events
        },
      })
      agents.set(id, { id, status: 'idle' })
      return { sessionId: id }
    },
    async selectModel({ sessionId, provider, model, reasoningEffort }) {
      selections.push(model)
      if (model === 'down') throw new Error('model unavailable')
      const selected = { provider, model, reasoningEffort }
      sessions.get(sessionId).model = selected
      return { selected }
    },
    async prompt(req) {
      const s = sessions.get(req.sessionId)
      agents.get(s.id).status = 'running'
      requests.push(req)
      emit(s, 'turn/start', { turn: ++s.turn })
      emit(s, 'user/message', { source: { kind: 'user', rpcId: req.requestId } })
      emit(s, 'request/context', s.model ?? { provider: 'p', model: 'default' })
      if (!service.hold) finish(s.id, service.reply?.(req) ?? 'ok')
      return { accepted: true }
    },
    cancel({ sessionId }) {
      finish(sessionId, '', 'aborted')
      return { accepted: true }
    },
  }
  const ctx = {
    get: (n) => ({ sessions, agents, sessionController: service })[n],
    on: (_, fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const api = createApi(ctx, state, settings)
  const cold = async () => {
    const restored = {}
    const fresh = createApi({ get: () => undefined }, restored, settings)
    await loadWorkers(settings, restored)
    return fresh
  }
  t.after(async () => {
    state.disposed = true
    await state.saving
    await rm(dir, { recursive: true, force: true })
  })
  return { api, service, settings, state, ctx, cold, emit, finish, requests, selections, sessions, dir }
}
const job = (name, deps = []) => ({
  name,
  message: 'implement ' + name,
  files: [name + '.js'],
  dependsOn: deps,
  acceptance: 'tests pass',
})

test('immutable results, bounded token windows and cold replay without an extra wait', async (t) => {
  const h = await fixture(t)
  const first = await h.api.task({ prompt: 'one' })
  const args = { operationId: first.operationId }
  const fresh = await h.cold()
  assert.equal((await fresh.result(args)).text, 'ok')
  assert.equal(
    (await fresh.wait({ targets: [first.sessionId] })).report[first.sessionId].operationId,
    first.operationId,
  )
  const s = h.sessions.get(first.sessionId)
  h.emit(s, 'turn/start', { turn: ++s.turn })
  h.emit(s, 'user/message', { source: { rpcId: 'unrelated' } })
  h.finish(s.id, 'later chat', 'completed', { totalTokens: 75 })
  const waited = await h.api.wait({ targets: [s.id] })
  assert.equal(waited.report[s.id].usage.totalTokens, 10)
  assert.equal(waited.status[s.id].completed, 'ok')
  await assert.rejects(h.api.task({ prompt: 'two', sessionId: s.id }), /outside the Bridge/)
  const next = await h.api.task({ prompt: 'two' })
  assert.notEqual(next.operationId, first.operationId)
  assert.equal((await h.api.result(args)).seqEnd, first.seqEnd)
  assert.equal((await h.api.logs(args)).events.at(-1).label, 'completed')
})

test('terminal history and associated read indexes stay bounded', async (t) => {
  const h = await fixture(t)
  h.settings.workersFile = ''
  for (let i = 0; i < 205; i++) await h.api.task({ prompt: 'x' })
  for (const name of ['workers', 'operations', 'owned', 'dispatched', 'baseline', 'readFloor'])
    assert.equal(h.state[name].size, 200, name)
})

test('stale workers must re-acquire a slot and listing only returns a preview', async (t) => {
  const h = await fixture(t, { maxWorkers: 1 })
  h.service.reply = () => 'a'.repeat(20000)
  const first = await h.api.spawn({ taskName: 'a', message: 'one' })
  h.state.workers.get('a').updatedAt = 0
  await h.api.spawn({ taskName: 'b', message: 'two' })
  await assert.rejects(h.api.followup({ worker: 'a', message: 'again' }), /worker limit/)
  await assert.rejects(h.api.dispatch({ sessionId: first.sessionId, text: 'again' }), /worker limit/)
  const rows = await h.api.listWorkers({ status: 'completed', offset: 1, limit: 1 })
  assert.equal(rows.length, 1)
  assert.ok(rows[0].status.completed.length < 200)
  assert.equal((await h.api.result({ worker: 'a' })).text.length, 20000)
})

test('pending questions wake a wait and cancellation distinguishes receipt from abort', async (t) => {
  const h = await fixture(t)
  h.service.hold = true
  const task = await h.api.spawn({ taskName: 'q', message: 'ask' })
  const wait = h.api.wait({ targets: ['q'], timeoutMs: 5000 })
  await delay(10)
  h.emit(h.sessions.get(task.sessionId), 'tool/call', {
    name: 'ask_user_question',
    callId: 'q1',
    arguments: JSON.stringify({ questions: [{ id: 'q', question: 'Choose' }] }),
  })
  const reply = await wait
  assert.equal(reply.pendingQuestion.callId, 'q1')
  assert.equal(reply.timedOut, false)
  assert.ok(reply.waitedMs < 1000)
  assert.equal((await h.api.cancel({ worker: 'q' })).confirmed, true)
  const slow = await h.api.spawn({ taskName: 'slow', message: 'x' })
  h.service.cancel = () => ({ accepted: true })
  assert.equal((await h.api.cancel({ operationId: slow.operationId, timeoutMs: 10 })).confirmed, false)
  assert.equal((await h.api.status({ worker: 'slow' })).status, 'cancelling')
})

test('routing honors explicit, project and category overrides and never resends a prompt', async (t) => {
  const repo = resolve('/repo')
  const h = await fixture(t, {
    routes: { documentation: { model: 'p/down', fallback: ['p/docs'] } },
    projectRoutes: { [repo]: { documentation: 'p/project' } },
  })
  const run = (opts) => h.api.task({ prompt: 'x', type: 'coding', ...opts })
  await run()
  await run()
  await run({ type: 'documentation' })
  await run({ type: 'documentation', cwd: repo })
  await run({ model: 'p/pinned', type: 'documentation' })
  assert.deepEqual(h.selections, ['a', 'b', 'down', 'docs', 'project', 'pinned'])
  assert.equal(h.requests.length, 5)
  assert.equal((await h.api.usage()).groups.length, 5)
})

test('pricing accounts for cache separately and daily limit survives restart', async (t) => {
  const h = await fixture(t, { prices: { 'p/a': { input: 1, output: 2, cacheRead: 0.5 } }, dailyBudget: 0.00001 })
  const task = await h.api.task({ prompt: 'x', model: 'p/a' })
  assert.ok(Math.abs(task.estimatedCost - 10.5e-6) < 1e-12)
  const fresh = await h.cold()
  assert.equal((await fresh.usage()).today, task.estimatedCost)
  assert.equal((await fresh.usage()).groups[0].cacheReadTokens, 5)
  await assert.rejects(h.api.task({ prompt: 'again' }), /Daily/)
})

test('caller orchestrates without native agents, reviews, revises with same worker, and explicitly accepts', async (t) => {
  const h = await fixture(t)
  const args = { cwd: h.dir, goal: 'ship', timeoutMs: 5000 }
  const plan = await h.api.orchestrate(args)
  assert.equal(plan.status, 'plan_required')
  assert.match(plan.instructions, /Never launch native/)
  assert.equal(h.requests.length, 0)
  const run = await h.api.orchestrate({ ...args, tasks: [job('one')] })
  assert.equal(run.status, 'awaiting_review')
  const opts = { workflowId: run.workflowId, timeoutMs: 5000 }
  await assert.rejects(h.api.workflow({ ...opts, action: 'accept' }), /verification evidence/)
  const revision = await h.api.workflow({ ...opts, action: 'revise', task: 'one', feedback: 'add test' })
  assert.equal(revision.status, 'awaiting_review')
  assert.equal(h.requests[1].sessionId, h.requests[0].sessionId)
  assert.match(h.requests[1].content[0].text, /add test/)
  assert.deepEqual(h.selections, ['a'])
  await assert.rejects(h.api.workflow({ ...opts, action: 'revise', task: 'one', feedback: 'again' }), /limit/)
  assert.equal((await h.api.workflow({ ...opts, action: 'accept', feedback: 'diff verified' })).status, 'completed')
  assert.equal((await (await h.cold()).workflow(opts)).status, 'completed')
})

test('DSH planning and independent review run in separate sessions', async (t) => {
  const h = await fixture(t, { routes: { review: 'p/review' } })
  h.service.reply = (req) => {
    const prompt = req.content[0].text
    if (prompt.startsWith('Plan only')) return JSON.stringify({ tasks: [job('api')] })
    if (prompt.startsWith('Review only')) return JSON.stringify({ accept: true, evidence: 'verified' })
    return 'tests passed'
  }
  const run = await h.api.orchestrate({
    cwd: h.dir,
    goal: 'release',
    planner: 'p/planner',
    independentReview: true,
    timeoutMs: 6000,
  })
  assert.equal(run.status, 'completed', run.error)
  assert.deepEqual(h.selections, ['planner', 'a', 'review', 'planner'])
  assert.equal(run.review, 'verified')
})

test('batch validates cycles and sends dependencies only after completion', async (t) => {
  const h = await fixture(t)
  await assert.rejects(h.api.batch({ tasks: [job('a', ['b']), job('b', ['a'])] }), /cycle/)
  const batch = await h.api.batch({ tasks: [job('a'), job('b', ['a'])], autoClose: true, timeoutMs: 5000 })
  assert.equal(batch.status, 'completed')
  assert.equal(h.requests.length, 2)
  assert.match(h.requests[1].content[0].text, /"result":"ok"/)
  assert.ok([...h.state.workers.values()].every((w) => w.status === 'closed'))
})

test('early batch return does not duplicate work and a busy path has a single owner', async (t) => {
  const h = await fixture(t)
  h.service.hold = true
  const batch = await h.api.batch({
    tasks: [job('one'), { ...job('two'), files: ['one.js'] }, job('three')],
    timeoutMs: 400,
  })
  assert.equal(h.requests.length, 2)
  h.finish(h.requests[0].sessionId)
  const first = await h.api.workflow({ workflowId: batch.workflowId, waitFor: 'first_success', timeoutMs: 2000 })
  assert.equal(first.tasks[0].status, 'completed')
  for (let i = 0; i < 100 && h.requests.length < 3; i++) await delay(10)
  assert.equal(h.requests.length, 3)
  const cancelled = await h.api.workflow({ workflowId: batch.workflowId, action: 'cancel' })
  assert.equal(cancelled.status, 'cancelled')
})

test('worktree keeps the original project untouched until explicit file selection', async (t) => {
  const h = await fixture(t)
  const git = (...args) => execFileSync('git', ['-C', h.dir, ...args], { stdio: 'pipe' })
  git('init', '-q')
  await writeFile(join(h.dir, 'doc.txt'), 'original\n')
  git('add', 'doc.txt')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'seed',
  )
  h.settings.worktreeRoot = await mkdtemp(join(tmpdir(), 'bridge-test-trees-'))
  t.after(() => rm(h.settings.worktreeRoot, { recursive: true, force: true }))
  const task = await h.api.task({ prompt: 'x', cwd: h.dir, isolation: 'worktree' })
  const dir = task.worktree.path
  assert.equal(h.sessions.get(task.sessionId).cwd, dir)
  await writeFile(join(dir, 'doc.txt'), 'changed\n')
  await writeFile(join(dir, 'new.txt'), 'extra\n')
  const tree = (args) => h.api.worktree({ operationId: task.operationId, ...args })
  assert.deepEqual((await tree({ action: 'diff' })).files, ['doc.txt', 'new.txt'])
  await assert.rejects(tree({ action: 'apply', files: ['doc.txt'] }), /confirm/)
  assert.equal((await tree({ action: 'apply', files: ['doc.txt'], confirm: true })).applied, true)
  assert.equal(await readFile(join(h.dir, 'doc.txt'), 'utf8'), 'changed\n')
  await assert.rejects(readFile(join(h.dir, 'new.txt')), /ENOENT/)
  assert.equal((await tree({})).conflicts, true)
  await assert.rejects(tree({ action: 'cleanup', confirm: true }))
})

test('owner panel handles scoped configuration and never exposes an arbitrary tool proxy', async (t) => {
  const h = await fixture(t)
  const route = dashboardRoute(h.ctx, h.api)
  const url = 'http://localhost/api/subagent-bridge'
  const call = (action, args, headers = { 'x-bridge-panel': '1' }) =>
    route.fetch(new Request(url, { method: 'POST', headers, body: JSON.stringify({ action, args }) }))
  assert.match(await (await route.fetch(new Request(url))).text(), /模型分工/)
  assert.equal((await call('configure', {}, {})).status, 403)
  assert.equal((await call('dispatchCodex')).status, 400)
  const profile = { planner: 'caller', executor: { pool: ['p/one', 'p/two'], strategy: 'random' } }
  assert.equal((await call('configure', { profile, cwd: h.dir })).status, 200)
  const settings = (await h.cold()).policy({ cwd: h.dir })
  assert.equal(settings.profile.executor.strategy, 'random')
  const rpc = await handleJsonRpc(
    { id: 1, method: 'tools/call', params: { name: 'dsh_policy', arguments: { cwd: h.dir } } },
    h.api,
  )
  assert.equal(JSON.parse(rpc.result.content[0].text).profile.executor.pool[0].model, 'p/one')
})

test('the MCP prompt and policy respect the Codex hook and explicit activation', async (t) => {
  const h = await fixture(t)
  const rpc = (method, params) => handleJsonRpc({ id: 1, method, params }, h.api)
  const init = (await rpc('initialize')).result
  assert.match(init.instructions, /Follow the Codex DSH hook/)
  assert.match(init.instructions, /Without it.*explicit/)
  assert.equal(init.capabilities.prompts.listChanged, false)
  const { name } = (await rpc('prompts/list')).result.prompts[0]
  assert.equal(name, 'orchestrate')
  assert.equal((await rpc('prompts/get', { name, arguments: { goal: '  ' } })).error.code, -32602)
  const prompt = (await rpc('prompts/get', { name, arguments: { goal: '补测试' } })).result.messages[0]
  assert.equal(prompt.role, 'user')
  assert.ok(prompt.content.text.startsWith(h.api.policy().instructions))
  assert.match(prompt.content.text, /补测试/)
  assert.match(prompt.content.text, /without tasks/)
  assert.equal(h.requests.length, 0)
})

test('a project profile survives restart and uses one canonical project path', async (t) => {
  const h = await fixture(t)
  await h.api.configure({ profile: { planner: 'caller', executor: 'p/global', routes: { documentation: 'p/docs' } } })
  await h.api.configure({
    cwd: h.dir + '/',
    profile: { planner: 'caller', executor: 'p/local', routes: { coding: 'p/code' } },
  })
  const fresh = await h.cold()
  const { profile } = fresh.policy({ cwd: h.dir })
  assert.equal(profile.executor.pool[0].model, 'p/local')
  assert.equal(profile.routes.coding.pool[0].model, 'p/code')
  assert.equal(profile.routes.documentation.pool[0].model, 'p/docs')
  assert.equal(fresh.policy({ cwd: '/other' }).profile.executor.pool[0].model, 'p/global')
  const run = await h.api.orchestrate({ cwd: h.dir + '/', goal: 'ship', tasks: [job('api')], timeoutMs: 3000 })
  assert.equal(run.cwd, h.dir)
  assert.equal(run.tasks[0].model.model, 'code')
})

test('a blocked task holds dependencies and only explicit escalation can use complex', async (t) => {
  const h = await fixture(t, {
    orchestrator: { executor: 'p/base', escalate: true, maxRevisions: 0 },
    routes: { complex: 'p/complex' },
  })
  h.service.reply = () => (h.requests.length === 1 ? 'BLOCKED: Contract has changed' : 'verified')
  const run = await h.api.orchestrate({
    cwd: h.dir,
    goal: 'ship',
    tasks: [job('api'), job('web', ['api'])],
    timeoutMs: 5000,
  })
  assert.equal(run.status, 'blocked')
  assert.equal(run.tasks[1].status, 'queued')
  assert.equal(h.requests.length, 1)
  assert.doesNotMatch(h.requests[0].content[0].text, /pick the most reasonable default/)
  const args = {
    workflowId: run.workflowId,
    action: 'revise',
    task: 'api',
    feedback: 'use updated contract',
    timeoutMs: 5000,
  }
  const revised = await h.api.workflow(args)
  assert.equal(revised.status, 'awaiting_review')
  assert.equal(h.requests[0].sessionId, h.requests[1].sessionId)
  assert.deepEqual(h.selections, ['base', 'complex', 'base'])
  await assert.rejects(h.api.workflow(args), /Revision limit/)
  assert.equal(h.requests.length, 3)
})

test('active cost enforcement cancels an over-budget turn with confirmed usage', async (t) => {
  const h = await fixture(t, { prices: { 'p/a': { input: 1, output: 2 } }, taskBudget: 0.000001 })
  h.service.hold = true
  const task = await h.api.spawn({ taskName: 'cost', message: 'x', model: 'p/a', budget: 1 })
  h.emit(h.sessions.get(task.sessionId), 'assistant/message', {
    message: { content: [] },
    usage: { inputTokens: 2, outputTokens: 1 },
  })
  await delay(25)
  const result = await h.api.result({ operationId: task.operationId })
  assert.equal(result.status, 'aborted')
  assert.equal(result.budgetExceeded, true)
  assert.equal(result.estimatedCost, 0.000004)
  assert.equal((await h.api.usage()).today, 0.000004)
})

test('workflow cancellation halts queued dependencies until the host confirms an abort', async (t) => {
  const h = await fixture(t)
  h.service.hold = true
  h.service.cancel = () => ({ accepted: true })
  const run = await h.api.orchestrate({ goal: 'ship', cwd: h.dir, tasks: [job('a'), job('b', ['a'])], timeoutMs: 150 })
  assert.equal(h.requests.length, 1)
  const args = { workflowId: run.workflowId }
  const cancel = h.api.workflow({ ...args, action: 'cancel' })
  while (h.state.workflows.get(run.workflowId).status !== 'cancelling') await delay(5)
  await delay(400)
  h.finish(h.requests[0].sessionId, '', 'aborted')
  await cancel
  const settled = await h.api.workflow(args)
  assert.equal(settled.status, 'cancelled')
  assert.deepEqual(
    settled.tasks.map((task) => task.status),
    ['cancelled', 'cancelled'],
  )
  assert.equal(h.requests.length, 1)
})

test('reject invalid ownership and isolation before any task can start', async (t) => {
  const h = await fixture(t)
  for (const invalid of [
    { files: ['../secret'] },
    { files: ['C:\\outside'] },
    { files: 'file.js' },
    { isolation: 'unknown' },
  ]) {
    await assert.rejects(
      h.api.orchestrate({ goal: 'ship', cwd: h.dir, tasks: [job('a'), { ...job('bad'), ...invalid }] }),
    )
  }
  assert.equal(h.requests.length, 0)
})

test('a minimal isolated batch gets two separate Git checkouts and scoped bash checks', async (t) => {
  const h = await fixture(t)
  const git = (...args) => execFileSync('git', ['-C', h.dir, ...args], { stdio: 'pipe' })
  git('init', '-q')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-qm',
    'seed',
  )
  h.settings.worktreeRoot = await mkdtemp(join(tmpdir(), 'bridge-isolated-'))
  t.after(() => rm(h.settings.worktreeRoot, { recursive: true, force: true }))
  h.service.hold = true
  const prompt = h.service.prompt
  h.service.prompt = async (req) => {
    const receipt = await prompt(req)
    const s = h.sessions.get(req.sessionId)
    await writeFile(join(s.cwd, 'result.txt'), s.id)
    h.emit(s, 'tool/call', {
      name: 'bash',
      callId: 'test',
      arguments: JSON.stringify({ command: 'npm test -- --key private-value' }),
    })
    h.emit(s, 'tool/result', {
      message: { toolCallId: 'test', content: [{ type: 'text', text: 'private output\n[exit code: 1]' }] },
    })
    h.emit(s, 'tool/call', { name: 'bash', callId: 'second', arguments: '{"command":"node --test"}' })
    h.emit(s, 'tool/result', {
      message: { toolCallId: 'second', content: [{ type: 'text', text: 'pass' }] },
      meta: { exitCode: 0 },
    })
    h.finish(s.id)
    return receipt
  }
  const batch = await h.api.batch({
    cwd: h.dir,
    isolation: 'worktree',
    tasks: ['backend', 'frontend'].map((name) => ({ name, message: name })),
    timeoutMs: 8000,
  })
  assert.equal(batch.status, 'completed', JSON.stringify(batch))
  assert.equal(new Set(batch.tasks.map((t) => t.worktree.path)).size, 2)
  await assert.rejects(readFile(join(h.dir, 'result.txt')), /ENOENT/)
  for (const task of batch.tasks) {
    assert.notEqual(task.worktree.path, h.dir)
    assert.deepEqual(task.changes.files, ['result.txt'])
    assert.deepEqual(
      task.checks.map((c) => c.status),
      ['failed', 'passed'],
    )
    assert.doesNotMatch(JSON.stringify(task), /private-value|private output/)
    for (const method of ['result', 'worktree', 'status'])
      assert.deepEqual((await h.api[method]({ operationId: task.operationId })).checks, task.checks)
  }
})

test('a lost admission receipt holds the file across runs until a matching result settles', async (t) => {
  const h = await fixture(t)
  h.service.hold = true
  const prompt = h.service.prompt
  h.service.prompt = async (req) => {
    const receipt = await prompt(req)
    if (h.requests.length === 1) throw new Error('receipt lost')
    return receipt
  }
  const args = { cwd: h.dir, goal: 'ship', timeoutMs: 1500 }
  const run = await h.api.orchestrate({ ...args, tasks: [job('first'), { ...job('second'), files: ['first.js'] }] })
  assert.equal(run.status, 'blocked')
  assert.equal(run.tasks[0].status, 'uncertain')
  const other = await h.api.orchestrate({ ...args, tasks: [{ ...job('other'), files: ['first.js'] }], timeoutMs: 420 })
  assert.equal(other.tasks[0].status, 'queued')
  assert.equal(h.requests.length, 1)
  const resume = () => h.api.workflow({ workflowId: run.workflowId, action: 'resume', timeoutMs: 3000 })
  await assert.rejects(resume(), /Uncertain/)
  await assert.rejects(
    h.api.workflow({ workflowId: run.workflowId, action: 'revise', task: 'first', feedback: 'again' }),
    /settled/,
  )
  h.service.hold = false
  h.finish(h.requests[0].sessionId)
  const resumed = await resume()
  assert.equal(resumed.status, 'awaiting_review', JSON.stringify(resumed))
  assert.equal((await h.api.workflow({ workflowId: other.workflowId, timeoutMs: 3000 })).status, 'awaiting_review')
  assert.equal(h.requests.length, 3)
  assert.equal(resumed.tasks[0].attempts, 1)
})

test('paused runs collect late receipts across restart, release slots, and never auto-dispatch', async (t) => {
  const h = await fixture(t, { maxWorkers: 1 })
  h.service.hold = true
  const run = await h.api.batch({ tasks: [job('first'), job('second', ['first'])], timeoutMs: 170, concurrency: 1 })
  h.state.disposed = true
  await h.state.saving
  h.finish(h.requests[0].sessionId)
  const state = {}
  const api = createApi(h.ctx, state, h.settings)
  t.after(async () => {
    state.disposed = true
    await state.saving
  })
  await loadWorkers(h.settings, state)
  h.service.hold = false
  const next = await api.batch({ cwd: '/other', tasks: [job('next')], concurrency: 1, timeoutMs: 2000 })
  assert.equal(next.status, 'completed')
  const first = await api.workflow({ workflowId: run.workflowId })
  assert.equal(first.status, 'paused')
  assert.equal(first.tasks[0].status, 'completed')
  assert.equal(first.tasks[1].status, 'queued')
  assert.equal(h.requests.length, 2)
  assert.equal((await api.listWorkers({ status: 'completed' })).length, 2)
  assert.ok((await api.listWorkers({ status: 'closed' })).every((w) => w.closed && w.phase === 'completed'))
})

test('a later abort finalizes cancellation in the registry and in the list without a detail query', async (t) => {
  const h = await fixture(t)
  h.service.hold = true
  h.service.cancel = () => ({ accepted: true })
  const run = await h.api.batch({ tasks: [job('first'), job('second', ['first'])], timeoutMs: 130 })
  const receipt = await h.api.workflow({ workflowId: run.workflowId, action: 'cancel', timeoutMs: 25 })
  assert.equal(receipt.status, 'cancelling')
  h.finish(h.requests[0].sessionId, '', 'aborted')
  for (let i = 0; i < 100 && h.state.workflows.get(run.workflowId).status !== 'cancelled'; i++) await delay(10)
  assert.equal(h.state.workflows.get(run.workflowId).status, 'cancelled')
  assert.equal((await h.api.workflow({}))[0].status, 'cancelled')
  assert.equal(h.requests.length, 1)
  await h.state.saving
  assert.equal((await (await h.cold()).workflow({}))[0].status, 'cancelled')
})

test('steer splits accounting at actual RPC delivery, including a reply after acknowledgement', async (t) => {
  const h = await fixture(t, { prices: { 'p/a': { input: 1, output: 1 } } })
  h.service.hold = true
  const first = await h.api.spawn({ taskName: 'run', message: 'first', model: 'p/a' })
  const s = h.sessions.get(first.sessionId)
  let message
  h.service.prompt = async (req) => {
    message = req
    return { accepted: true }
  }
  const second = await h.api.followup({ worker: 'run', mode: 'steer', message: 'new' })
  h.emit(s, 'assistant/message', {
    message: { content: [{ type: 'text', text: 'before delivery' }] },
    usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
  })
  h.emit(s, 'step/start', { turn: 1, step: 2 })
  h.emit(s, 'user/message', { source: { kind: 'user', rpcId: message.requestId } })
  h.finish(s.id, 'after delivery', 'completed', { inputTokens: 1, outputTokens: 1, totalTokens: 2 })
  const read = (op) => h.api.result({ operationId: op.operationId })
  assert.equal((await read(first)).usage.totalTokens, 8)
  assert.equal((await read(second)).usage.totalTokens, 2)
  assert.equal((await read(first)).text, 'before delivery')
  assert.equal((await read(second)).text, 'after delivery')
  assert.ok(Math.abs((await h.api.usage()).today - 10e-6) < 1e-12)
  await h.state.saving
  assert.equal(
    (await (await h.cold()).usage()).groups.reduce((n, g) => n + g.totalTokens, 0),
    10,
  )
})

test('revision reruns direct and transitive checks once and leaves unrelated work alone', async (t) => {
  const h = await fixture(t, { routes: { review: 'p/reviewer' } })
  let reviews = 0
  h.service.reply = (req) =>
    req.content[0].text.startsWith('Review only')
      ? JSON.stringify(
          ++reviews === 1
            ? { accept: false, task: 'server', reason: 'missing assertion' }
            : { accept: true, evidence: 'independent verification' },
        )
      : 'ok'
  const run = await h.api.orchestrate({
    cwd: h.dir,
    goal: 'ship',
    tasks: [job('docs', ['test']), job('test', ['server']), job('server'), job('other')],
    timeoutMs: 6000,
    independentReview: true,
  })
  assert.equal(run.status, 'awaiting_review')
  const opts = { workflowId: run.workflowId, timeoutMs: 6000 }
  const again = await h.api.workflow({ ...opts, action: 'revise', task: 'server', feedback: 'add check' })
  assert.equal(again.status, 'awaiting_review')
  assert.deepEqual(
    again.tasks.map((j) => j.attempts),
    [2, 2, 2, 1],
  )
  assert.deepEqual(
    again.tasks.map((j) => j.worker),
    run.tasks.map((j) => j.worker),
  )
  const done = await h.api.workflow({ ...opts, action: 'accept', feedback: 'verified integration' })
  assert.deepEqual(
    done.reviews.map((r) => r.feedback),
    ['missing assertion', 'add check', 'independent verification', 'verified integration'],
  )
  assert.deepEqual(
    (await (await h.cold()).workflow(opts)).reviews,
    done.reviews.map((r) => JSON.parse(JSON.stringify(r))),
  )
})

test('DSH planner replans a blocked worker without expanding file scope and cannot escalate twice', async (t) => {
  const h = await fixture(t, {
    orchestrator: { planner: 'p/planner', executor: 'p/base', maxRevisions: 0, escalate: true },
    routes: { complex: 'p/complex' },
  })
  h.service.reply = (req) => {
    const input = req.content[0].text
    if (input.startsWith('Replan only'))
      return JSON.stringify({ task: 'server', reason: 'use existing method', files: ['unowned'] })
    if (input.includes('use existing method')) return 'ok'
    return 'BLOCKED: unavailable method'
  }
  const run = await h.api.orchestrate({
    cwd: h.dir,
    goal: 'ship',
    tasks: [job('server'), job('second', ['server'])],
    timeoutMs: 5000,
  })
  assert.equal(run.status, 'blocked', JSON.stringify(run))
  assert.equal(run.revisions, 1)
  assert.deepEqual(run.tasks[0].files, ['server.js'])
  assert.deepEqual(h.selections, ['base', 'planner', 'complex', 'base'])
  await assert.rejects(
    h.api.workflow({ workflowId: run.workflowId, action: 'revise', task: 'second', feedback: 'again' }),
    /limit/,
  )
})

const costs = { input: 1, output: 2, cacheRead: 0.5 }
test('one budget covers all tasks, prevents further dispatch and survives restart', async (t) => {
  const h = await fixture(t, { prices: { 'p/a': costs, 'p/b': costs } })
  const run = await h.api.batch({ budget: 15e-6, tasks: [job('a'), job('b'), job('c')], timeoutMs: 4000 })
  assert.equal(run.status, 'blocked', JSON.stringify(run))
  assert.equal(run.budgetExceeded, true)
  assert.equal(h.requests.length, 2)
  assert.ok(Math.abs(run.spent - 21e-6) < 1e-12)
  assert.ok(Math.abs((await h.api.result({ worker: run.tasks[1].worker })).budget - 4.5e-6) < 1e-12)
  const cold = await h.cold()
  const opts = { workflowId: run.workflowId }
  assert.equal((await cold.workflow(opts)).spent, run.spent)
  await assert.rejects(cold.workflow({ ...opts, action: 'resume' }), /budget/)
  await assert.rejects(h.api.batch({ budget: 0, tasks: [job('bad')] }), /positive/)
  const missing = await h.api.batch({ budget: 1, tasks: [{ ...job('bad'), model: 'p/unpriced' }], timeoutMs: 2000 })
  assert.equal(missing.status, 'blocked')
  assert.match(missing.tasks[0].error, /prices/)
  assert.equal(h.requests.length, 2)
})

test('plans, reviews and revisions share one cumulative budget even on reused workers', async (t) => {
  const h = await fixture(t, { prices: { 'p/a': costs, 'p/reviewer': costs }, routes: { review: 'p/reviewer' } })
  h.service.reply = (req) =>
    req.content[0].text.startsWith('Review only') ? JSON.stringify({ accept: true, evidence: 'checks' }) : 'done'
  const run = await h.api.orchestrate({
    cwd: h.dir,
    goal: 'ship',
    budget: 25e-6,
    tasks: [job('first')],
    independentReview: true,
    timeoutMs: 5000,
  })
  assert.equal(run.status, 'awaiting_review')
  const again = await h.api.workflow({
    workflowId: run.workflowId,
    action: 'revise',
    task: 'first',
    feedback: 'add test',
    timeoutMs: 3000,
  })
  assert.equal(again.status, 'blocked')
  assert.equal(again.budgetExceeded, true)
  assert.equal(h.requests.length, 3)
  assert.ok(Math.abs(again.spent - 31.5e-6) < 1e-12)
})

function failFirst(h, { sideEffect = false, code = 'RATE_LIMIT' } = {}) {
  const prompt = h.service.prompt
  h.service.hold = true
  h.service.prompt = async (req) => {
    const receipt = await prompt(req)
    const s = h.sessions.get(req.sessionId)
    if (h.requests.length === 1) {
      if (sideEffect) h.emit(s, 'tool/call', { name: 'edit', callId: 'call' })
      h.ctx.get('agents').get(s.id).status = 'idle'
      h.emit(s, 'turn/end', { turn: s.turn, reason: { kind: 'error', error: { code } } })
    } else h.finish(s.id, 'fallback ok')
    return receipt
  }
}
for (const kind of ['batch', 'task', 'spawn'])
  test(kind + ' switches on a settled rate limit once, linking immutable attempts', async (t) => {
    const h = await fixture(t, { orchestrator: { executor: { pool: ['p/a', 'p/a'], fallback: ['p/b'] } } })
    failFirst(h)
    if (kind === 'batch') {
      const batch = await h.api.batch({ tasks: [job('main')], timeoutMs: 4000 })
      assert.equal(batch.status, 'completed', JSON.stringify(batch))
      assert.equal(batch.tasks[0].history.length, 2)
    } else if (kind === 'task') {
      const task = await h.api.task({ prompt: 'test', type: 'coding' })
      assert.equal(task.status, 'completed')
      assert.equal(task.created, true)
    } else {
      await h.api.spawn({ taskName: 'main', message: 'test', type: 'coding' })
      assert.equal((await h.api.wait({ targets: ['main'], timeoutMs: 2000 })).status.main.completed, 'fallback ok')
    }
    assert.deepEqual(h.selections, ['a', 'b'])
    const [first, last] = h.state.operations.values()
    assert.equal(first.errorCode, 'RATE_LIMIT')
    assert.equal(first.nextOperationId, last.operationId)
    assert.equal(last.retryOf, first.operationId)
    assert.equal(last.sessionId, first.sessionId)
    assert.equal(h.requests.length, 2)
  })
test('runtime fallback never repeats work after tool calls, ambiguous failures or an explicit model', async (t) => {
  for (const options of [{ sideEffect: true }, { code: 'UNKNOWN' }, { model: 'p/a' }]) {
    const h = await fixture(t)
    failFirst(h, options)
    const res = await h.api.task({ prompt: 'test', type: 'coding', model: options.model })
    assert.equal(res.status, 'turn-error')
    assert.equal(h.requests.length, 1)
  }
})

test('restored workflows read passive history, dispose the lease and never wake a model', async (t) => {
  const h = await fixture(t)
  h.service.hold = true
  const run = await h.api.batch({ tasks: [job('held')], timeoutMs: 200 })
  h.state.disposed = true
  await h.state.saving
  h.finish(h.requests[0].sessionId, 'finished while disconnected')
  const events = [...h.sessions.values()][0].events.map((e, seq) => ({ ...e, seq }))
  let disposed = 0
  const query = {
    observeSession: async () => ({
      cursor: events.length - 1,
      data: { readEvents: async (start, end) => events.slice(start, end) },
      [Symbol.dispose]() {
        disposed++
      },
    }),
  }
  const state = {}
  const api = createApi({ get: (n) => (n === 'sessionQuery' ? query : undefined) }, state, h.settings)
  await loadWorkers(h.settings, state)
  const result = await api.workflow({ workflowId: run.workflowId })
  assert.equal(result.status, 'completed')
  assert.equal(result.tasks[0].text, 'finished while disconnected')
  assert.equal(disposed, 1)
  assert.equal(h.requests.length, 1)
  await state.saving
})

test('nested working directories cannot bypass active file ownership or controlled follow-ups', async (t) => {
  const h = await fixture(t)
  h.service.hold = true
  const run = await h.api.orchestrate({
    cwd: h.dir,
    goal: 'a',
    tasks: [{ ...job('a'), files: ['lib'] }],
    timeoutMs: 150,
  })
  const next = await h.api.orchestrate({ cwd: join(h.dir, 'lib'), goal: 'b', tasks: [job('b')], timeoutMs: 350 })
  assert.equal(next.tasks[0].status, 'queued')
  const worker = run.tasks[0].worker
  const sessionId = h.requests[0].sessionId
  await assert.rejects(h.api.followup({ worker, message: 'accidental repeat' }), /owned by an active workflow/)
  await assert.rejects(h.api.task({ sessionId, prompt: 'direct', mode: 'steer' }), /owned by an active workflow/)
  await assert.rejects(h.api.dispatch({ sessionId, text: 'direct' }), /owned by an active workflow/)
  assert.equal(h.requests.length, 1)
  await h.api.workflow({ workflowId: next.workflowId, action: 'cancel' })
  await h.api.workflow({ workflowId: run.workflowId, action: 'cancel' })
})

test('standalone followup retries on a confirmed capacity error, without moving the original operation', async (t) => {
  const h = await fixture(t)
  await h.api.spawn({ taskName: 'one', message: 'start' })
  h.requests.length = 0
  failFirst(h, { code: 'SERVER' })
  const first = await h.api.followup({ worker: 'one', type: 'coding', message: 'next' })
  const waited = await h.api.wait({ targets: ['one'], timeoutMs: 2500 })
  assert.equal(waited.status.one.completed, 'fallback ok', JSON.stringify(waited))
  const op = await h.api.result({ operationId: first.operationId })
  assert.equal(op.errorCode, 'SERVER')
  assert.equal(op.nextOperationId, waited.report.one.operationId)
  assert.deepEqual(h.selections, ['a', 'b'])
})

test('a steer waiting for RPC delivery cannot capture an unrelated prior turn', async (t) => {
  const h = await fixture(t)
  h.service.hold = true
  const first = await h.api.spawn({ taskName: 'same', message: 'one', model: 'p/a' })
  const s = h.sessions.get(first.sessionId)
  let msg
  h.service.prompt = async (req) => {
    msg = req
    return { accepted: true }
  }
  const follow = await h.api.followup({ worker: 'same', mode: 'steer', message: 'two' })
  h.finish(s.id, 'prior reply')
  assert.equal((await h.api.result({ operationId: first.operationId })).usage.totalTokens, 10)
  const read = () => h.api.result({ operationId: follow.operationId })
  assert.equal((await read()).status, 'queued')
  h.emit(s, 'turn/start', { turn: ++s.turn })
  h.emit(s, 'user/message', { source: { kind: 'user', rpcId: msg.requestId } })
  h.finish(s.id, 'actual reply')
  assert.equal((await read()).text, 'actual reply')
  assert.equal((await read()).usage.totalTokens, 10)
})

test('a confirmed retry uses the same session and a new operation under the workflow budget', async (t) => {
  const h = await fixture(t, { prices: { 'p/a': costs } })
  const prompt = h.service.prompt
  h.service.hold = true
  h.service.prompt = async (req) => {
    const receipt = await prompt(req)
    h.finish(
      req.sessionId,
      h.requests.length === 1 ? 'attempt failed' : 'ok',
      h.requests.length === 1 ? 'error' : 'completed',
    )
    return receipt
  }
  const run = await h.api.batch({ tasks: [job('a')], retries: 1, budget: 30e-6, timeoutMs: 3500 })
  assert.equal(run.status, 'completed', JSON.stringify(run))
  assert.equal(h.requests.length, 2)
  assert.equal(h.requests[0].sessionId, h.requests[1].sessionId)
  assert.notEqual(h.requests[0].requestId, h.requests[1].requestId)
  assert.ok(Math.abs(run.spent - 21e-6) < 1e-12)
})

test('a paid workflow with missing usage cannot mark success or admit another worker', async (t) => {
  const h = await fixture(t, { prices: { 'p/a': costs, 'p/b': costs } })
  const prompt = h.service.prompt
  h.service.hold = true
  h.service.prompt = async (req) => {
    const receipt = await prompt(req)
    h.finish(req.sessionId, 'done', 'completed', null)
    return receipt
  }
  const run = await h.api.batch({ tasks: [job('a'), job('b')], budget: 1, timeoutMs: 3000 })
  assert.equal(run.status, 'blocked')
  assert.equal(run.unpriced, 1)
  assert.equal(h.requests.length, 1)
})

function hostServices(h, services) {
  const get = h.ctx.get
  h.ctx.get = name => services[name] ?? get(name)
}

test('catalog preflight skips unavailable models before creating any checkout or blank session', async t => {
  const h = await fixture(t, {
    routes: { review: { pool: ['p/offline'], fallback: ['p/misconfigured', 'p/working'] } },
  })
  const calls = []
  hostServices(h, { llm: {
    isModelInCatalog(provider, model) {
      calls.push([model, h.sessions.size])
      return model !== 'offline'
    },
    resolveCallConfig(choice) {
      if (choice.model === 'misconfigured') throw new Error('not configured')
      return choice
    },
  } })
  await assert.rejects(h.api.task({ model: 'p/offline', prompt: 'x', isolation: 'worktree' }), /unavailable/)
  await assert.rejects(h.api.spawn({ model: 'p/offline', type: 'review', taskName: 'pin', message: 'x' }), /unavailable/)
  assert.equal(h.sessions.size, 0)
  assert.equal(h.state.reserved.size, 0)
  const result = await h.api.spawn({ taskName: 'verify', type: 'review', message: 'x' })
  assert.deepEqual(result.skippedModels, ['p/offline', 'p/misconfigured'])
  assert.deepEqual(h.selections, ['working'])
  assert.equal(calls.length, 5)
  assert.ok(calls.every(([, size]) => size === 0))
  assert.equal(h.sessions.size, 1)
  assert.equal(h.requests.length, 1)
  assert.deepEqual((await h.api.result({ operationId: result.operationId })).skippedModels, result.skippedModels)
})

test('a named route without a reserve falls back only to configured executors', async t => {
  const h = await fixture(t, { routes: { review: 'p/missing' } })
  hostServices(h, { llm: { listModels: () => [{ id: 'a' }] } })
  const reply = await h.api.task({ type: 'review', prompt: 'x' })
  assert.equal(reply.model.model, 'a')
  assert.deepEqual(reply.skippedModels, ['p/missing'])
  const other = await fixture(t, { orchestrator: {}, routes: { review: 'p/missing' } })
  hostServices(other, { llm: { isModelInCatalog: () => false } })
  await assert.rejects(other.api.task({ type: 'review', prompt: 'x' }), /Configure a fallback/)
  assert.equal(other.sessions.size, 0)
})

test('a late selector failure archives only a newly created, confirmed idle blank', async t => {
  const h = await fixture(t)
  const archived = []
  hostServices(h, { workspaceRegistry: { archiveSession: id => archived.push(id) } })
  h.service.list = () => ({ items: [...h.sessions.keys()].map(sessionId => ({ sessionId, blank: true })) })
  await assert.rejects(h.api.spawn({ taskName: 'bad', message: 'x', model: 'p/down' }), /unavailable/)
  await assert.rejects(h.api.task({ prompt: 'x', model: 'p/down' }), /unavailable/)
  h.state.owned.add('session-1')
  await assert.rejects(h.api.task({ sessionId: 'session-1', prompt: 'x', model: 'p/down' }), /unavailable/)
  h.service.fork = () => ({ sessionId: 'session-1' })
  await assert.rejects(h.api.spawn({ taskName: 'fork', message: 'x', forkTurns: 'all', from: 'session-1', model: 'p/down' }), /unavailable/)
  const select = h.service.selectModel
  h.service.selectModel = req => {
    h.emit(h.sessions.get(req.sessionId), 'user/message', {})
    return select(req)
  }
  await assert.rejects(h.api.task({ prompt: 'x', model: 'p/down' }), /unavailable/)
  h.service.prompt = () => { throw new Error('lost receipt') }
  await assert.rejects(h.api.task({ prompt: 'x' }), /unknown/)
  assert.deepEqual(archived, ['session-1', 'session-2'])
})

test('summary exposes a retained result link, two independent truncation limits and bounded dependency data', async t => {
  const h = await fixture(t)
  const answer = 'head-' + 'x'.repeat(4200) + '-critical limitation'
  h.service.reply = () => answer
  const run = await h.api.orchestrate({
    cwd: h.dir, goal: 'work', tasks: [job('a'), job('b', ['a'])], timeoutMs: 4000,
  })
  const a = run.tasks[0]
  assert.equal(a.truncated, true)
  assert.equal(a.retainedChars, answer.length)
  assert.equal(a.text.length, 1500)
  assert.equal(a.result.tool, 'dsh_result')
  assert.equal((await (await h.cold()).result(a.result.arguments)).text, answer)
  const prompt = h.requests[1].content[0].text
  assert.match(prompt, /critical limitation/)
  assert.doesNotMatch(prompt, /x{1001}/)
  assert.match(prompt, /"truncated":true/)
  h.settings.maxResultChars = 200
  const short = await h.api.batch({ tasks: [job('c')], timeoutMs: 3000 })
  assert.equal(short.tasks[0].retentionLimitReached, true)
  assert.equal((await h.api.result(short.tasks[0].result.arguments)).truncated, true)
})

test('an observed failure overrides a success claim until that exact check passes', async t => {
  const h = await fixture(t)
  const prompt = h.service.prompt
  h.service.hold = true
  h.service.prompt = async req => {
    const receipt = await prompt(req)
    const s = h.sessions.get(req.sessionId)
    const run = (callId, suite, fail) => {
      h.emit(s, 'tool/call', { name: 'bash', callId, arguments: { command: 'node --test ' + suite } })
      h.emit(s, 'tool/result', { message: { toolCallId: callId, content: [{ type: 'text',
        text: 'private log\nℹ tests 5\nℹ pass ' + (5 - fail) + '\nℹ fail ' + fail }] } })
    }
    run('first', 'private-suite', 1)
    run('second', h.requests.length === 1 ? 'other' : 'private-suite', 0)
    h.finish(s.id, 'Everything passed')
    return receipt
  }
  const run = await h.api.orchestrate({ cwd: h.dir, goal: 'work', tasks: [job('a')], timeoutMs: 3000 })
  assert.equal(run.status, 'blocked')
  assert.match(run.tasks[0].error, /Observed check failed/)
  assert.equal(run.tasks[0].checks[0].counts.fail, 1)
  assert.doesNotMatch(JSON.stringify(run), /private-suite|private log/)
  await assert.rejects(h.api.workflow({ workflowId: run.workflowId, action: 'accept', feedback: 'pass' }), /not ready/)
  const fixed = await h.api.workflow({ workflowId: run.workflowId, action: 'revise', task: 'a', feedback: 'fix', timeoutMs: 3000 })
  assert.equal(fixed.status, 'awaiting_review')
  assert.equal(fixed.tasks[0].checks[0].retried, true)
  assert.equal(fixed.tasks[0].checks[1].counts.pass, 5)
})

test('unknown price is null in usage, workflow list and details, including mixed rates and restarts', async t => {
  const h = await fixture(t)
  const run = await h.api.orchestrate({ cwd: h.dir, goal: 'work', tasks: [job('a')], timeoutMs: 3000 })
  assert.equal(run.spent, null)
  assert.equal((await h.api.workflow({}))[0].spent, null)
  assert.equal((await h.api.usage()).groups[0].estimatedCost, null)
  h.settings.prices = { 'p/a': { input: 1, output: 1 }, 'p/free': { input: 0, output: 0 } }
  await h.api.task({ prompt: 'x', type: 'coding', cwd: h.dir, model: 'p/a' })
  await h.api.task({ prompt: 'x', model: 'p/free' })
  const usage = await (await h.cold()).usage()
  assert.equal(usage.today, null)
  assert.equal(usage.todayUnpriced, 1)
  assert.ok(usage.todayPricedSubtotal > 0)
  assert.equal(usage.groups[0].estimatedCost, null)
  assert.equal(usage.groups[0].pricedSubtotal, usage.todayPricedSubtotal)
  assert.equal(usage.groups[1].estimatedCost, 0)
})

test('reload reconciles a completed final receipt to caller review without dispatching or accepting it', async t => {
  const h = await fixture(t)
  h.service.hold = true
  const run = await h.api.orchestrate({ cwd: h.dir, goal: 'work', tasks: [job('a')], timeoutMs: 180 })
  h.state.disposed = true
  await h.state.saving
  h.finish(h.requests[0].sessionId, 'finished')
  const state = {}
  const api = createApi(h.ctx, state, h.settings)
  await loadWorkers(h.settings, state)
  const opts = { workflowId: run.workflowId }
  const after = await api.workflow(opts)
  assert.equal(after.status, 'awaiting_review')
  assert.equal(after.canResume, false)
  assert.equal(h.requests.length, 1)
  assert.equal((await api.workflow({ ...opts, action: 'accept', feedback: 'verified' })).status, 'completed')
  await state.saving
})

test('compact tools are scoped per turn, released on completion and optional', async t => {
  const h = await fixture(t, { routes: { review: 'p/reviewer' } })
  const create = h.service.create
  const scopes = []
  let released = 0
  h.service.create = async req => {
    const result = await create(req)
    const agent = h.ctx.get('agents').get(result.sessionId)
    agent.ctx = { tools: {
      getAll: () => ['bash', 'read', 'write', 'remote_search', 'run_code', 'other'].map(name => ({ name })),
      restrict: ({ allow }) => { scopes.push(allow); return () => { released++ } },
    } }
    return result
  }
  h.service.reply = req => req.content[0].text.startsWith('Review only') ? '{"accept":true,"evidence":"ok"}' : 'done'
  const args = { cwd: h.dir, goal: 'ship', tasks: [job('a')], timeoutMs: 5000 }
  const run = await h.api.orchestrate({ ...args, independentReview: true })
  assert.deepEqual(scopes, [['bash', 'read', 'write'], ['bash', 'read']])
  assert.equal(released, 2)
  assert.equal(run.tasks[0].toolScope.selected, 3)
  await h.api.workflow({ workflowId: run.workflowId, action: 'revise', task: 'a', feedback: 'new condition', timeoutMs: 5000 })
  assert.match(h.requests.at(-1).content[0].text, /new condition/)
  assert.equal(released, 4)
  await h.api.orchestrate({ ...args, compactTools: false })
  assert.equal(scopes.length, 4)
  assert.equal(h.state.scopedTools.size, 0)
})

test('a completed independent receipt restores caller review once without starting a second reviewer', async t => {
  const h = await fixture(t, { routes: { review: 'p/review' } })
  h.service.reply = req => req.content[0].text.startsWith('Review only')
    ? '{"accept":true,"evidence":"verified file and test"}' : 'done'
  const run = await h.api.orchestrate({
    cwd: h.dir, goal: 'ship', tasks: [job('a')], independentReview: true, timeoutMs: 5000,
  })
  assert.equal(run.status, 'awaiting_review')
  await h.state.saving
  const saved = JSON.parse(await readFile(h.settings.workersFile, 'utf8'))
  const flow = saved.workflows[0]
  // Recreate a restart between journaling the final operation and processing its verdict.
  flow.status = 'running'
  flow.reviews = []
  delete flow.review
  await writeFile(h.settings.workersFile, JSON.stringify(saved))
  for (let i = 0; i < 2; ++i) {
    const api = await h.cold()
    const restored = await api.workflow({ workflowId: run.workflowId })
    assert.equal(restored.status, 'awaiting_review')
    assert.equal(restored.reviews.length, 1)
    assert.equal(restored.reviews[0].operationId, run.control.operationId)
    assert.equal(restored.reviews[0].feedback, 'verified file and test')
    assert.equal(restored.canResume, false)
  }
  assert.equal(h.requests.length, 2)
})

test('orchestration creates a project only on explicit opt-in', async t => {
  const h = await fixture(t)
  const created = []
  hostServices(h, { workspaceRegistry: {
    resolveByPath: () => undefined,
    create: cwd => { created.push(cwd); return { id: 'demo', path: cwd } },
  } })
  const run = workspace => h.api.orchestrate({
    cwd: h.dir, goal: 'project isolation', tasks: [job('one')], workspace, timeoutMs: 5000,
  })
  const first = await run()
  assert.equal(first.status, 'awaiting_review')
  assert.deepEqual(created, [])
  await h.api.workflow({ action: 'accept', workflowId: first.workflowId, feedback: 'checked' })
  assert.equal((await run(true)).status, 'awaiting_review')
  assert.deepEqual(created, [h.dir])
})
