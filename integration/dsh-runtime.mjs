// Real DSH sessions, event validation and model selection. Only provider
// responses and the desktop command transport are simulated.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const rootPath = resolve(process.env.BRIDGE_PACKAGE ?? '.')
const manifest = JSON.parse(await readFile(join(rootPath, 'package.json'), 'utf8'))
const sources = manifest.files.find(pattern => pattern.startsWith('src')).split('/')[0]
const plugin = file => import(pathToFileURL(join(rootPath, file.replace(/^src\//, sources + '/'))))
const { createApi, createBridgeServer } = await plugin('index.js')
const { resolveSettings } = await plugin('src/settings.js')
const { codexHooks } = await plugin('src/codex-hooks.js')
const { onSessionEvent } = await plugin('src/tracking.js')

const version = process.env.DSH_VERSION
const legacy = version.startsWith('0.2.')
const load = (name) =>
  import('../node_modules/dsh-' + version + '/node_modules/@deepseek-ai/dsh-' + name + '/lib/index.js')
const session = await load('session')
const agent = await load('agent')
const store = legacy ? session : await load('session-store')
const data = legacy ? null : await load('session-data')

function createSession(id) {
  if (legacy) return new session.Session(id)
  const log = session.checkSessionLog(id, session.buildSessionHeader(id), undefined, undefined, 'snapshot')
  return store.Session.fromData(new data.ArraySessionData(log, {}), { mode: 'create' })
}

function liveAgent(s) {
  const events = new Map()
  const instance = { session: s, status: 'idle', current: undefined }
  if (legacy) {
    const selection = {}
    agent.installModelSelection(
      {
        on: (event, fn) => {
          events.set(event, fn)
          return () => events.delete(event)
        },
      },
      selection,
    )
    instance.select = (choice) => {
      s.append('model/selection', choice)
      selection.current = choice
    }
    instance.current = async () => {
      await events.get('system-prompt/assemble')({}, {}, async () => ({ variables: {} }))
      return events.get('agent/request')({}, async () => ({}))
    }
  } else {
    instance.model = new agent.AgentModel(
      () => ({
        lastUsed: null,
        pending: s.snapshotEvents().findLast((e) => e.type === 'model/selection')?.data ?? null,
      }),
      s,
      {},
    )
    instance.current = () => instance.model.current()
  }
  return instance
}
test('DSH ' + version + ' session + Hook + loopback MCP + multi-model review', async (t) => {
  const home = await mkdtemp(join(process.cwd(), '.bridge-compat-'))
  const settings = resolveSettings({
    workersFile: join(home, 'workers.json'),
    endpointFile: join(home, 'endpoint.json'),
    orchestrator: { executor: ['test/primary', 'test/reserve'] },
    routes: { review: 'test/reviewer' },
  })
  const sessions = new Map(),
    agents = new Map(),
    state = {},
    used = []
  let defaultWrites = 0,
    review = 0
  const sessionController = {
    agents: legacy ? { selectForNextRequest: (target, choice) => target.select(choice) } : {},
    selectModel: () => {
      defaultWrites++
      throw new Error('global model write')
    },
    async create() {
      const s = createSession('session-' + sessions.size)
      sessions.set(s.id, s)
      agents.set(s.id, liveAgent(s))
      return { sessionId: s.id }
    },
    async prompt(req) {
      const s = sessions.get(req.sessionId)
      const current = await agents.get(req.sessionId).current()
      used.push(current.model)
      const send = (type, data, ...args) => onSessionEvent(ctx, state, settings, s, s.append(type, data, ...args))
      const turn = 1 + s.snapshotEvents().filter((e) => e.type === 'turn/start').length
      send('turn/start', { turn })
      send(
        'user/message',
        { role: 'user', source: { kind: 'user', rpcId: req.requestId }, content: req.content },
        { surfaceOp: 'append' },
      )
      // The desktop host appends context as user-role messages after the prompt.
      for (const kind of ['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context']) {
        send('user/message', { role: 'user', source: { kind }, content: [{ type: 'text', text: 'context' }] }, { surfaceOp: 'append' })
      }
      if (current.model === 'primary') {
        send('turn/end', { turn, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: 'fixture' } } })
        return { accepted: true }
      }
      const text =
        current.model === 'reviewer'
          ? JSON.stringify(
              ++review === 1
                ? { accept: false, task: 'verify', reason: 'missing check' }
                : { accept: true, evidence: 'reviewed again' },
            )
          : 'done'
      send(
        'assistant/message',
        {
          turn,
          step: 1,
          stream: [],
          usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
          message: { role: 'assistant', content: [{ type: 'text', text }] },
        },
        { surfaceOp: 'append' },
      )
      send('turn/end', { turn, reason: { kind: 'completed' } })
      return { accepted: true }
    },
  }
  const services = {
    sessionController,
    sessions,
    agents,
    agentDefaultModel: {
      saveSelection() {
        defaultWrites++
      },
    },
    llm: { isModelInCatalog: () => true, resolveCallConfig: (choice) => choice },
  }
  const ctx = { get: (name) => services[name] }
  const api = createApi(ctx, state, settings)
  const token = randomBytes(24).toString('base64url')
  const server = createBridgeServer({ api, token, port: 0 })
  await server.listen()
  t.after(async () => {
    state.disposed = true
    await server.close()
    await state.saving
    await rm(home, { recursive: true, force: true })
  })
  await writeFile(settings.endpointFile, JSON.stringify({ port: server.port, token }))
  await codexHooks(settings, state, home)('install')
  const command = JSON.parse(await readFile(join(home, 'hooks.json'), 'utf8')).hooks.UserPromptSubmit[0].hooks[0]
    .command
  const hook = await new Promise((resolve, reject) => {
    const child = execFile(
      '/bin/sh',
      ['-c', command],
      { env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home } },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    )
    child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: home, prompt: 'Implement feature' }))
  })
  assert.match(JSON.parse(hook).hookSpecificOutput.additionalContext, /dsh_orchestrate/)
  const call = async (name, args) => {
    const reply = await fetch('http://127.0.0.1:' + server.port + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const { result } = await reply.json()
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  assert.equal((await call('dsh_policy', { cwd: home })).profile.mode, 'auto')
  const run = await call('dsh_orchestrate', {
    cwd: home,
    goal: 'verify',
    tasks: [{ name: 'verify', message: 'check', files: [], acceptance: 'pass' }],
    independentReview: true,
    timeoutMs: 6000,
  })
  assert.equal(run.status, 'awaiting_review', JSON.stringify(run))
  const id = { workflowId: run.workflowId }
  const revision = await call('dsh_workflow', {
    ...id,
    action: 'revise',
    task: 'verify',
    feedback: 'check again',
    timeoutMs: 6000,
  })
  assert.equal(revision.status, 'awaiting_review', JSON.stringify(revision))
  assert.deepEqual(used, ['primary', 'reserve', 'reviewer', 'reserve', 'reviewer'])
  assert.equal(defaultWrites, 0)
  const done = await call('dsh_workflow', { ...id, action: 'accept', feedback: 'all tests verified' })
  assert.equal(done.status, 'completed')
  assert.equal(done.reviews.length, 4)
  assert.equal(
    (await call('dsh_usage', {})).groups.reduce((n, g) => n + g.totalTokens, 0),
    20,
  )

  // Check the MCP dispatch/read path on two independent workers, including
  // upgrading a runtime whose old in-memory chain would block all callers.
  state.chain = { depth: 1, active: 1, until: Date.now() + 60000 }
  const jobs = await Promise.all(['left', 'right'].map(task_name =>
    call('dsh_spawn', { task_name, message: 'start', model: 'test/reserve', fork_turns: 'none', cwd: home })))
  assert.notEqual(jobs[0].sessionId, jobs[1].sessionId)
  const replies = await Promise.all(jobs.map(async ({ sessionId }) => {
    const dispatch = await call('dsh_dispatch', { sessionId, text: 'continue' })
    assert.equal(dispatch.accepted, true)
    const read = await call('dsh_read_result', { sessionId, sinceSeq: dispatch.seqAtDispatch, waitSeconds: 0 })
    assert.equal(read.text, 'done')
    return dispatch.operationId
  }))
  assert.notEqual(replies[0], replies[1])
  assert.equal(defaultWrites, 0)
})
