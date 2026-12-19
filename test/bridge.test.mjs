import assert from 'node:assert/strict'
import test from 'node:test'

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { attachQuestionAnswerer, createApi, createBridgeServer, handleJsonRpc, pendingQuestion, saveWorkers, sumUsage, operationReport } from '../dist/index.js'

const SESSION_ID = 'session-test'
const TOKEN = 'k'.repeat(32)

/**
 * Build a Host context stand-in with one scripted session.
 * @param options - scripted prompt behaviour.
 * @returns `{ ctx, calls }`.
 */
function fakeHost(options = {}) {
  const calls = { prompt: [], list: 0 }
  const events = [
    { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '早先的回复' }] } } },
    { seq: 12, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '派活之后的回复' }] } } },
    { seq: 13, type: 'tool/call', data: {} },
  ]
  const state = { running: true }
  const teamEnabled = []
  const session = { seq: 10, snapshotEvents: () => events }
  const ctx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          list: async () => {
            calls.list += 1
            return {
              items: [
                { sessionId: SESSION_ID, cwd: '/tmp', running: true, blank: false, updatedAt: 1792670000, projections: { secret: 'history' } },
                { sessionId: 'session-cold', running: false, blank: true, updatedAt: 1792660000 },
              ],
            }
          },
          prompt: async (request, signal) => {
            calls.prompt.push({ request, hasSignal: signal instanceof AbortSignal })
            if (options.reject === true) throw new Error('agent is unavailable')
            events.splice(1, 0, { seq: 11, type: 'user/message', data: { source: { rpcId: request.requestId } } })
            session.seq = 13
            return { accepted: true }
          },
        }
      }
      if (name === 'sessions') return { get: (id) => (id === SESSION_ID ? session : undefined) }
      if (name === 'sessionTitle') return { get: () => ({ title: '演示会话' }) }
      if (name === 'agents') return { get: (id) => (id === SESSION_ID ? { status: state.running ? 'running' : 'idle' } : undefined) }
      if (name === 'agentTeams') {
        return { enabled: teamEnabled, async setEnabled(agent, value) { teamEnabled.push({ agent, value }) } }
      }
      return undefined
    },
  }
  return { ctx, calls, events, state, session }
}

/**
 * Build the api under test.
 * @param options - scripted host behaviour.
 * @returns the api plus its context and recorded calls.
 */
function apiUnderTest(options = {}) {
  const state = { dispatched: new Set(), owned: new Set([SESSION_ID, 'session-cold']) }
  const host = fakeHost(options)
  const api = createApi(host.ctx, state, { maxResultChars: 100 })
  return { api, ...host }
}

test('reports the MCP handshake for a supported version', async () => {
  const { api } = apiUnderTest()
  const reply = await handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, api)
  assert.equal(reply.result.protocolVersion, '2025-03-26')
  assert.equal(reply.result.serverInfo.name, 'dsh-codex-subagent')
  assert.deepEqual(reply.result.capabilities.tools, { listChanged: false })
})

test('falls back to the newest version it knows', async () => {
  const { api } = apiUnderTest()
  const reply = await handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, api)
  assert.equal(reply.result.protocolVersion, '2025-06-18')
})

test('answers notifications with nothing', async () => {
  const { api } = apiUnderTest()
  assert.equal(await handleJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, api), null)
})

test('lists the bridge tools', async () => {
  const { api } = apiUnderTest()
  const reply = await handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, api)
  assert.deepEqual(reply.result.tools.map((tool) => tool.name), [
    'dsh_task',
    'dsh_spawn',
    'dsh_followup',
    'dsh_close',
    'dsh_answer',
    'dsh_list_workers',
    'dsh_dispatch',
    'dsh_wait',
    'dsh_read_result',
    'dsh_list_sessions',
    'dsh_status', 'dsh_result', 'dsh_logs', 'dsh_cancel', 'dsh_usage', 'dsh_worktree',
    'dsh_batch', 'dsh_policy', 'dsh_orchestrate', 'dsh_workflow',
    'dsh_permissions', 'dsh_approvals', 'dsh_decide_approval',
  ])
  assert.deepEqual(reply.result.tools[0].inputSchema.required, ['prompt'])
  assert.match(reply.result.tools[0].description, /subagent/)
})

test('enables Team mode on the worker root before dispatch when asked', async () => {
  const { api, ctx } = apiUnderTest()
  const reply = await handleJsonRpc(
    { jsonrpc: '2.0', id: 91, method: 'tools/call', params: { name: 'dsh_task', arguments: { prompt: '做点事', sessionId: SESSION_ID, mode: 'steer', team: true, timeoutSeconds: 1 } } },
    api,
  )
  assert.equal(reply.error, undefined, JSON.stringify(reply.error))
  const team = ctx.get('agentTeams')
  assert.equal(team.enabled.length, 1, 'Team mode must be enabled exactly once')
  assert.equal(team.enabled[0].value, true)
  assert.equal(team.enabled[0].agent?.status, 'running', 'setEnabled must receive the live root Agent')
})

test('leaves Team mode untouched when the worker does not ask for it', async () => {
  const { api, ctx } = apiUnderTest()
  await handleJsonRpc(
    { jsonrpc: '2.0', id: 92, method: 'tools/call', params: { name: 'dsh_task', arguments: { prompt: '做点事', sessionId: SESSION_ID, timeoutSeconds: 1 } } },
    api,
  )
  assert.equal(ctx.get('agentTeams').enabled.length, 0)
})

test('rejects an unknown method', async () => {
  const { api } = apiUnderTest()
  const reply = await handleJsonRpc({ jsonrpc: '2.0', id: 3, method: 'resources/list' }, api)
  assert.equal(reply.error.code, -32601)
})

test('rejects an unknown tool inside the tool result', async () => {
  const { api } = apiUnderTest()
  const reply = await handleJsonRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } }, api)
  assert.equal(reply.error.code, -32602)
})

test('reports missing arguments as a tool error, not a protocol error', async () => {
  const { api } = apiUnderTest()
  const reply = await handleJsonRpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'dsh_dispatch', arguments: { sessionId: SESSION_ID } } }, api)
  assert.equal(reply.result.isError, true)
  assert.match(reply.result.content[0].text, /text must be a non-empty string/)
})

test('lists session metadata without message content', async () => {
  const { api, calls } = apiUnderTest()
  const reply = await handleJsonRpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'dsh_list_sessions', arguments: {} } }, api)
  const items = JSON.parse(reply.result.content[0].text)
  assert.equal(calls.list, 1)
  assert.deepEqual(items[0], { sessionId: SESSION_ID, title: '演示会话', cwd: '/tmp', running: true, blank: false, updatedAt: 1792670000 })
  assert.equal(JSON.stringify(items).includes('history'), false)
})

test('dispatches a prompt through the session controller', async () => {
  const { api, calls } = apiUnderTest()
  const result = await api.dispatch({ sessionId: SESSION_ID, text: '把它交给 DSH', mode: 'queue' })
  assert.equal(result.accepted, true)
  assert.equal(result.sessionId, SESSION_ID)
  assert.equal(result.seqAtDispatch, 10)
  assert.match(result.requestId, /^[0-9a-f-]{36}$/)
  const [{ request, hasSignal }] = calls.prompt
  assert.equal(hasSignal, true)
  assert.deepEqual(request.content, [{ type: 'text', text: '把它交给 DSH' }])
  assert.equal(request.mode, 'queue')
})

test('surfaces a refused dispatch', async () => {
  const { api } = apiUnderTest({ reject: true })
  await assert.rejects(() => api.dispatch({ sessionId: SESSION_ID, text: 'x', mode: 'queue' }), /agent is unavailable/)
})

test('reads only assistant text produced after the dispatch', async () => {
  const { api } = apiUnderTest()
  const dispatched = await api.dispatch({ sessionId: SESSION_ID, text: 'go', mode: 'queue' })
  const result = await api.readResult({ sessionId: SESSION_ID, sinceSeq: dispatched.seqAtDispatch })
  assert.deepEqual(result.text, '派活之后的回复')
  assert.equal(result.lastSeq, 13)
})

test('refuses to read a session it never dispatched to', async () => {
  const { api } = apiUnderTest()
  await assert.rejects(() => api.readResult({ sessionId: SESSION_ID, sinceSeq: 0 }), /has not dispatched/)
})

test('serves JSON-RPC over HTTP with the capability token', async () => {
  const { api } = apiUnderTest()
  const bridge = createBridgeServer({ api, token: TOKEN, port: 0 })
  await bridge.listen()
  try {
    const unauthorized = await fetch(bridge.url.replace(TOKEN, 'x'.repeat(32)), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(unauthorized.status, 404)

    const listed = await fetch(bridge.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(listed.status, 200)
    const reply = await listed.json()
    assert.equal(reply.result.tools.length, 23)

    const notification = await fetch(bridge.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    assert.equal(notification.status, 202)

    const viaBearer = await fetch(`http://127.0.0.1:${bridge.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    })
    assert.deepEqual((await viaBearer.json()).result, {})

    const get = await fetch(bridge.url)
    assert.equal(get.status, 405)
  } finally {
    await bridge.close()
  }
})

test('long-polls for late text and returns as soon as it lands', async () => {
  const state = { dispatched: new Set(), owned: new Set([SESSION_ID, 'session-cold']) }
  const host = fakeHost()
  host.events.length = 0
  const api = createApi(host.ctx, state, { maxResultChars: 100, readWaitSeconds: 5 })
  await api.dispatch({ sessionId: SESSION_ID, text: 'go', mode: 'queue' })
  setTimeout(() => {
    host.events.push({ seq: 14, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '晚到的回复' }] } } })
    host.session.seq = 14
    host.state.running = false
  }, 120)
  const started = Date.now()
  const result = await api.readResult({ sessionId: SESSION_ID, sinceSeq: 10, waitSeconds: 5 })
  assert.equal(result.text, '晚到的回复')
  assert.equal(result.timedOut, false)
  assert.ok(Date.now() - started < 3000)
})

test('gives up when the wait expires with nothing new', async () => {
  const state = { dispatched: new Set(), owned: new Set([SESSION_ID, 'session-cold']) }
  const host = fakeHost()
  host.events.length = 0
  const api = createApi(host.ctx, state, { maxResultChars: 100, readWaitSeconds: 5 })
  await api.dispatch({ sessionId: SESSION_ID, text: 'go', mode: 'queue' })
  const started = Date.now()
  const result = await api.readResult({ sessionId: SESSION_ID, sinceSeq: 10, waitSeconds: 0.4 })
  assert.equal(result.text, '')
  assert.equal(result.timedOut, true)
  assert.ok(Date.now() - started >= 350)
})

test('stops waiting when the caller cancels', async () => {
  const state = { dispatched: new Set(), owned: new Set([SESSION_ID, 'session-cold']) }
  const host = fakeHost()
  host.events.length = 0
  const api = createApi(host.ctx, state, { maxResultChars: 100, readWaitSeconds: 5 })
  await api.dispatch({ sessionId: SESSION_ID, text: 'go', mode: 'queue' })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 100)
  const result = await api.readResult({ sessionId: SESSION_ID, sinceSeq: 10, waitSeconds: 5, signal: controller.signal })
  assert.equal(result.timedOut, true)
  assert.equal(result.aborted, true)
})

/**
 * Build a host whose session controller opens a worker that finishes a turn.
 * @param options - whether the turn ever ends.
 * @returns `{ api, created, events }`.
 */
function taskHost(options = {}) {
  const events = []
  const listeners = new Set()
  const created = []
  const session = { id: 'session-worker', seq: 0, snapshotEvents: () => events }
  const ctx = {
    on(name, listener) {
      if (name === 'session/event') listeners.add(listener)
      return () => listeners.delete(listener)
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 'session-worker' ? session : undefined) }
      if (name === 'agents') return { get: () => ({ status: 'idle' }) }
      if (name === 'workspaceRegistry') {
        return {
          resolveByPath: async (path) => (options.workspaceByPath?.[path] ?? undefined),
          list: () => options.workspaces ?? [],
          create: async (path, title) => {
            calls.workspaceCreate.push({ path, title })
            const workspace = {
              id: `ws-${String(calls.workspaceCreate.length)}`,
              path,
              title: title ?? basename(path) ?? path,
              attached: [],
              attachSession: async (id) => { workspace.attached.push(id) },
            }
            calls.workspaceAttached.push(workspace)
            return workspace
          },
        }
      }
      if (name === 'userQuestions') {
        return {
          answer: (agent, callId, payload) => {
            calls.questionAnswers.push({ callId, answers: payload.answers })
            return true
          },
        }
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => options.defaultSelection ?? { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } }
      }
      if (name === 'sessionController') {
        return {
          create: async (request) => {
            created.push(request)
            return { sessionId: 'session-worker' }
          },
          prompt: async () => {
            events.push({ seq: 1, type: 'turn/start', data: { turn: 1 } })
            events.push({
              seq: 2,
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: '实施完成' }] } },
            })
            session.seq = 2
            if (options.finish !== false) {
              setTimeout(() => {
                session.seq = 3
                for (const listener of listeners) {
                  listener(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
                }
              }, 20)
            }
            return { accepted: true }
          },
          list: async () => ({ items: [] }),
        }
      }
      return undefined
    },
  }
  return { api: createApi(ctx, { dispatched: new Set() }, { maxResultChars: 1000, taskTimeoutSeconds: 5 }), created, events }
}

test('dsh_task opens a worker, waits for its turn, and returns the answer', async () => {
  const { api, created } = taskHost()
  const result = await api.task({ prompt: '实现 X', cwd: '/tmp' })
  assert.equal(result.sessionId, 'session-worker')
  assert.equal(result.created, true)
  assert.equal(result.status, 'completed')
  assert.equal(result.text, '实施完成')
  assert.equal(result.turns, 1)
  assert.deepEqual(created[0], { cwd: '/tmp' })
})

test('dsh_task reports a timeout instead of hanging', async () => {
  const { api } = taskHost({ finish: false })
  const result = await api.task({ prompt: 'never ends', timeoutSeconds: 1 })
  assert.equal(result.status, 'timeout')
  assert.equal(result.text, '实施完成')
})

test('dsh_task delivers only the final answer, not the whole turn', async () => {
  const events = []
  const listeners = new Set()
  const session = { id: 'session-worker', seq: 0, snapshotEvents: () => events }
  const ctx = {
    on(name, listener) {
      if (name === 'session/event') listeners.add(listener)
      return () => listeners.delete(listener)
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 'session-worker' ? session : undefined) }
      if (name === 'agents') return { get: () => ({ status: 'idle' }) }
      if (name === 'workspaceRegistry') {
        return {
          resolveByPath: async (path) => (options.workspaceByPath?.[path] ?? undefined),
          list: () => options.workspaces ?? [],
          create: async (path, title) => {
            calls.workspaceCreate.push({ path, title })
            const workspace = {
              id: `ws-${String(calls.workspaceCreate.length)}`,
              path,
              title: title ?? basename(path) ?? path,
              attached: [],
              attachSession: async (id) => { workspace.attached.push(id) },
            }
            calls.workspaceAttached.push(workspace)
            return workspace
          },
        }
      }
      if (name === 'userQuestions') {
        return {
          answer: (agent, callId, payload) => {
            calls.questionAnswers.push({ callId, answers: payload.answers })
            return true
          },
        }
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => options.defaultSelection ?? { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } }
      }
      if (name === 'sessionController') {
        return {
          create: async () => ({ sessionId: 'session-worker' }),
          prompt: async () => {
            events.push({ seq: 1, type: 'turn/start', data: { turn: 1 } })
            events.push({ seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '我先看一下文件。' }] } } })
            events.push({ seq: 3, type: 'tool/call', data: {} })
            events.push({ seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '改好了：修了 3 个用例。' }] } } })
            session.seq = 5
            setTimeout(() => {
              for (const listener of listeners) {
                listener(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
              }
            }, 20)
            return { accepted: true }
          },
        }
      }
      return undefined
    },
  }
  const api = createApi(ctx, { dispatched: new Set() }, { maxResultChars: 1000, taskTimeoutSeconds: 5 })
  const result = await api.task({ prompt: '实现 X' })
  assert.equal(result.text, '改好了：修了 3 个用例。')
})

/**
 * Host whose two workers finish at different times.
 * @param options - which workers exist and how they end.
 * @returns an api plus the machine to drive it.
 */
function waitHost(options = {}) {
  const listeners = new Set()
  const sessions = new Map()
  const make = (id, kind) => {
    const events = []
    sessions.set(id, { id, seq: 0, snapshotEvents: () => events, events, kind })
    return sessions.get(id)
  }
  make('session-slow', 'running')
  if (options.fastCompletes !== false) make('session-fast', 'completed')
  const ctx = {
    on(name, listener) {
      if (name === 'session/event') listeners.add(listener)
      return () => listeners.delete(listener)
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions.get(id) }
      if (name === 'agents') return { get: (id) => ({ status: sessions.get(id)?.kind === 'running' ? 'running' : 'idle' }) }
      return undefined
    },
  }
  const state = { dispatched: new Set(['session-slow', 'session-fast']), baseline: new Map([['session-slow', 0], ['session-fast', 0]]) }
  const fast = sessions.get('session-fast')
  if (fast !== undefined) {
    fast.events.push({ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '我先看看。' }] } } })
    fast.events.push({ seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '这个函数有越界风险。' }] } } })
    fast.events.push({ seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  }
  return { api: createApi(ctx, state, { maxResultChars: 1000 }), sessions }
}

test('dsh_wait returns as soon as one worker finishes, with its final answer', async () => {
  const { api } = waitHost()
  const started = Date.now()
  const result = await api.wait({ targets: ['session-slow', 'session-fast'], timeoutMs: 5000 })
  assert.equal(result.timedOut, false)
  assert.equal(result.status['session-slow'], 'running')
  assert.deepEqual(result.status['session-fast'], { completed: '这个函数有越界风险。' })
  assert.ok(Date.now() - started < 1000)
})

test('dsh_wait times out when nothing finishes and reports current states', async () => {
  const { api } = waitHost({ fastCompletes: false })
  const result = await api.wait({ targets: ['session-slow'], timeoutMs: 400 })
  assert.equal(result.timedOut, true)
  assert.equal(result.status['session-slow'], 'running')
})

test('dsh_wait marks sessions this bridge never dispatched and reports errors', async () => {
  const { api, sessions } = waitHost({ fastCompletes: false })
  const broken = sessions.get('session-slow')
  broken.kind = 'failed'
  broken.events.push({ seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
  const result = await api.wait({ targets: ['session-slow', 'session-unknown'], timeoutMs: 500 })
  assert.equal(result.timedOut, false)
  assert.deepEqual(result.status['session-slow'], { errored: 'error' })
  assert.equal(result.status['session-unknown'], 'not_found')
})

/**
 * Host that can open workers and fork sessions.
 * @param options - worker limit and fork behaviour.
 * @returns an api plus the recorded calls.
 */
function workerHost(options = {}) {
  const calls = { create: [], fork: [], prompt: [], selectModel: [], workspaceCreate: [], workspaceAttached: [], cancel: [], questionAnswers: [] }
  const sessions = new Map()
  const listeners = new Set()
  let counter = 0
  const make = (id) => {
    const session = { id, seq: 0, snapshotEvents: () => session.events, events: [] }
    if (options.preloadTurn !== undefined) {
      session.events.push({ seq: 1, type: 'turn/start', data: { turn: options.preloadTurn } })
      session.seq = 1
    }
    sessions.set(id, session)
    return session
  }
  const ctx = {
    on(name, listener) {
      if (name === 'session/event') listeners.add(listener)
      return () => listeners.delete(listener)
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions.get(id) }
      if (name === 'agents') return { get: () => ({ status: options.agentStatus ?? 'idle' }) }
      if (name === 'workspaceRegistry') {
        return {
          resolveByPath: async (path) => (options.workspaceByPath?.[path] ?? undefined),
          list: () => options.workspaces ?? [],
          create: async (path, title) => {
            calls.workspaceCreate.push({ path, title })
            const workspace = {
              id: `ws-${String(calls.workspaceCreate.length)}`,
              path,
              title: title ?? basename(path) ?? path,
              attached: [],
              attachSession: async (id) => { workspace.attached.push(id) },
            }
            calls.workspaceAttached.push(workspace)
            return workspace
          },
        }
      }
      if (name === 'userQuestions') {
        return {
          answer: (agent, callId, payload) => {
            calls.questionAnswers.push({ callId, answers: payload.answers })
            return true
          },
        }
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => options.defaultSelection ?? { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } }
      }
      if (name === 'sessionController') {
        return {
          create: async (request) => {
            calls.create.push(request)
            if (options.failCreate === true) throw new Error('create failed')
            counter += 1
            const id = `session-new${String(counter)}`
            make(id)
            return { sessionId: id }
          },
          fork: async (request) => {
            calls.fork.push(request)
            counter += 1
            const id = `session-fork${String(counter)}`
            make(id)
            return { sessionId: id }
          },
          cancel: async (request) => {
            calls.cancel.push(request.sessionId)
            const session = sessions.get(request.sessionId)
            if (session !== undefined) {
              const last = session.events.filter((event) => event.type === 'turn/start').slice(-1)[0]
              if (last !== undefined) {
                session.seq += 1
                session.events.push({ seq: session.seq, type: 'turn/end', data: { turn: Number(last.data.turn), reason: { kind: 'aborted', reason: { kind: 'user' } } } })
                for (const listener of listeners) listener(session, { type: 'turn/end', data: { turn: Number(last.data.turn), reason: { kind: 'aborted' } } })
              }
            }
            return { accepted: true }
          },
          selectModel: async (request) => {
            calls.selectModel.push(request)
            return { selected: { provider: request.provider, model: request.model, ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }) } }
          },
          prompt: async (request) => {
            calls.prompt.push(request)
            /* A pre-existing session id must not fail the fake: only its agent is busy. */
            const session = sessions.get(request.sessionId) ?? make(request.sessionId)
            const open = session.events.filter((event) => event.type === 'turn/start').length > 0
              && session.events.filter((event) => event.type === 'turn/end').length < session.events.filter((event) => event.type === 'turn/start').length
            const turn = open
              ? Number(session.events.filter((event) => event.type === 'turn/start').slice(-1)[0].data.turn)
              : calls.prompt.filter((call) => call.sessionId === request.sessionId).length
            const base = session.seq
            session.events.push({ seq: base + 1, type: 'turn/start', data: { turn } })
            session.events.push({ seq: base + 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `第${String(turn)}轮结果` }] } } })
            session.events.push({ seq: base + 3, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
            session.seq = base + 3
            for (const listener of listeners) {
              listener(session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
            }
            return { accepted: true }
          },
        }
      }
      return undefined
    },
  }
  const state = { dispatched: new Set(), owned: new Set(['session-parent', 'session-busy', 'session-running']), openQuestions: new Map(), questionAnswerers: new Map(), reserved: new Map() }
  const api = createApi(ctx, state, {
    maxResultChars: 1000,
    maxWorkers: options.maxWorkers ?? 4,
    workerTtlMs: options.workerTtlMs ?? 24 * 60 * 60 * 1000,
    maxHops: options.maxHops ?? 1,
    dispatchPerMinute: options.dispatchPerMinute ?? 1000,
    dispatchWindowMs: options.dispatchWindowMs ?? 60000,
    assumeDefaults: options.assumeDefaults ?? true,
    assumptionPolicy: options.assumptionPolicy ?? '',
  })
  return { api, calls, sessions, ctx, make, state }
}

test('dsh_spawn returns immediately and registers the worker', async () => {
  const { api, calls } = workerHost()
  const spawned = await api.spawn({ taskName: 'review_pr', message: '审一下这个 PR', forkTurns: 'none', cwd: '/tmp' })
  assert.equal(spawned.task_name, 'review_pr')
  assert.equal(spawned.accepted, true)
  assert.match(spawned.sessionId, /^session-new/)
  assert.deepEqual(calls.create[0], { cwd: '/tmp' })
  const listed = await api.listWorkers()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].task_name, 'review_pr')
  assert.deepEqual(listed[0].status, { completed: '第1轮结果' })
})

test('dsh_spawn with fork_turns all forks the named session', async () => {
  const { api, calls } = workerHost()
  await api.spawn({ taskName: 'cont', message: '接着干', forkTurns: 'all', from: 'session-parent' })
  assert.deepEqual(calls.fork[0], { sessionId: 'session-parent' })
  assert.equal(calls.create.length, 0)
})

test('dsh_spawn enforces the worker limit until one is closed', async () => {
  const { api } = workerHost({ maxWorkers: 1 })
  await api.spawn({ taskName: 'one', message: 'a', forkTurns: 'none' })
  await assert.rejects(() => api.spawn({ taskName: 'two', message: 'b', forkTurns: 'none' }), /worker limit reached/)
  await api.close({ worker: 'one' })
  const spawned = await api.spawn({ taskName: 'two', message: 'b', forkTurns: 'none' })
  assert.equal(spawned.task_name, 'two')
})

test('dsh_followup reuses the worker session and rebases its final answer', async () => {
  const { api, calls, sessions } = workerHost()
  const spawned = await api.spawn({ taskName: 'w1', message: '第一件事', forkTurns: 'none' })
  const before = calls.prompt.length
  const followup = await api.followup({ worker: 'w1', message: '第二件事' })
  assert.equal(followup.sessionId, spawned.sessionId)
  assert.equal(calls.prompt.length, before + 1)
  const status = await api.listWorkers()
  assert.deepEqual(status[0].status, { completed: '第2轮结果' })
  void sessions
})

test('dsh_wait settles immediately on unknown or closed targets', async () => {
  const { api } = workerHost()
  const started = Date.now()
  const unknown = await api.wait({ targets: ['nope'], timeoutMs: 5000 })
  assert.equal(unknown.timedOut, false)
  assert.equal(unknown.status.nope, 'not_found')
  await api.spawn({ taskName: 'w9', message: 'a', forkTurns: 'none' })
  await api.close({ worker: 'w9' })
  const closed = await api.wait({ targets: ['w9'], timeoutMs: 5000 })
  assert.equal(closed.timedOut, false)
  assert.equal(closed.status.w9, 'closed')
  assert.ok(Date.now() - started < 1000)
})

test('dsh_wait accepts task names and marks closed workers', async () => {
  const { api } = workerHost()
  await api.spawn({ taskName: 'w2', message: 'a', forkTurns: 'none' })
  const waited = await api.wait({ targets: ['w2'], timeoutMs: 1000 })
  assert.deepEqual(waited.status.w2, { completed: '第1轮结果' })
  await api.close({ worker: 'w2' })
  assert.equal((await api.wait({ targets: ['w2'], timeoutMs: 1000 })).status.w2, 'closed')
  assert.equal((await api.wait({ targets: ['nope'], timeoutMs: 1000 })).status.nope, 'not_found')
})

test('the worker registry survives a restart', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { loadWorkers, saveWorkers } = await import('../dist/index.js')

  const dir = await mkdtemp(join(tmpdir(), 'bridge-registry-'))
  const settings = { workersFile: join(dir, 'workers.json') }
  try {
    const state = { dispatched: new Set(), baseline: new Map(), workers: new Map() }
    await loadWorkers(settings, state)
    state.workers.set('persisted', { taskName: 'persisted', sessionId: 'session-done', status: 'open', createdAt: 1, updatedAt: 1, outcome: { completed: '旧答案' } })
    state.baseline.set('session-done', 7)
    state.dispatched.add('session-done')
    await saveWorkers(settings, state)

    const restored = { dispatched: new Set(), baseline: new Map(), workers: new Map() }
    await loadWorkers(settings, restored)
    assert.equal(restored.workers.size, 1)
    assert.deepEqual(restored.workers.get('persisted').outcome, { completed: '旧答案' })
    assert.equal(restored.baseline.get('session-done'), 7)
    // Old cached receipts remain readable without restoring live session access.
    assert.equal(restored.dispatched.has('session-done'), false)

    /* A cold session with a cached outcome still answers from the cache. */
    const coldCtx = { on: () => () => {}, get: (name) => (name === 'sessions' ? { get: () => undefined } : undefined) }
    const api = createApi(coldCtx, restored, { maxResultChars: 1000 })
    const waited = await api.wait({ targets: ['persisted'], timeoutMs: 5000 })
    assert.deepEqual(waited.status.persisted, { completed: '旧答案' })
    assert.equal(waited.timedOut, false)

    /* A cold session without a cached outcome reports offline and settles. */
    restored.workers.set('lost', { taskName: 'lost', sessionId: 'session-lost', status: 'open', createdAt: 1, updatedAt: 1 })
    restored.dispatched.add('session-lost')
    const offline = await api.wait({ targets: ['lost'], timeoutMs: 5000 })
    assert.equal(offline.status.lost, 'offline')
    assert.equal(offline.timedOut, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the persisted registry drops the oldest closed workers first', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { loadWorkers, saveWorkers } = await import('../dist/index.js')

  const dir = await mkdtemp(join(tmpdir(), 'bridge-prune-'))
  const settings = { workersFile: join(dir, 'workers.json') }
  try {
    const state = { dispatched: new Set(), baseline: new Map(), workers: new Map() }
    for (let index = 0; index < 205; index += 1) {
      state.workers.set(`w${String(index)}`, {
        taskName: `w${String(index)}`,
        sessionId: `session-${String(index)}`,
        status: index < 200 ? 'closed' : 'open',
        createdAt: index,
        updatedAt: index,
      })
    }
    state.workers.set('open_one', { taskName: 'open_one', sessionId: 'session-open', status: 'open', createdAt: 999, updatedAt: 999 })
    await saveWorkers(settings, state)
    const restored = { dispatched: new Set(), baseline: new Map(), workers: new Map() }
    await loadWorkers(settings, restored)
    assert.ok(restored.workers.size <= 200)
    assert.equal(restored.workers.has('open_one'), true)
    assert.equal(restored.workers.has('w204'), true)
    assert.equal(restored.workers.has('w0'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('legacy maxHops zero keeps dispatch disabled before worker creation', async () => {
  const { api, calls } = workerHost({ maxHops: 0 })
  await assert.rejects(api.spawn({ taskName: 'first', message: 'a', forkTurns: 'none' }), /maxHops: 0/)
  await assert.rejects(api.task({ prompt: 'test' }), /maxHops: 0/)
  assert.equal(calls.create.length, 0)
})

test('concurrent MCP dispatches are independent of any legacy process-wide depth', async () => {
  const { api, state } = workerHost()
  assert.equal(Object.hasOwn(state, 'chain'), false)
  state.chain = { depth: 1, active: 1, until: Date.now() + 60000 }
  const jobs = await Promise.all(['first', 'second'].map(taskName =>
    api.spawn({ taskName, message: taskName, forkTurns: 'none' })))
  assert.notEqual(jobs[0].sessionId, jobs[1].sessionId)
  const results = await Promise.all(jobs.map(({ sessionId }) =>
    api.dispatch({ sessionId, text: 'next', mode: 'queue' })))
  assert.ok(results.every(reply => reply.accepted))
  assert.notEqual(results[0].operationId, results[1].operationId)
})

test('the rolling rate limit refuses the burst and mentions the retry window', async () => {
  const { api } = workerHost({ dispatchPerMinute: 2 })
  await api.spawn({ taskName: 'r1', message: 'a', forkTurns: 'none' })
  await api.spawn({ taskName: 'r2', message: 'b', forkTurns: 'none' })
  await assert.rejects(() => api.spawn({ taskName: 'r3', message: 'c', forkTurns: 'none' }), /rate limit: 2 dispatches per 60s reached; retry in \d+s/)
})

test('the rate window expires', async () => {
  const { api } = workerHost({ dispatchPerMinute: 1, dispatchWindowMs: 300 })
  await api.spawn({ taskName: 'e1', message: 'a', forkTurns: 'none' })
  await assert.rejects(() => api.spawn({ taskName: 'e2', message: 'b', forkTurns: 'none' }), /rate limit/)
  await new Promise((resolve) => setTimeout(resolve, 350))
  const ok = await api.spawn({ taskName: 'e2', message: 'b', forkTurns: 'none' })
  assert.equal(ok.task_name, 'e2')
})

test('follow-ups count against the same budget', async () => {
  const { api } = workerHost({ dispatchPerMinute: 2 })
  await api.spawn({ taskName: 'f1', message: 'a', forkTurns: 'none' })
  await api.followup({ worker: 'f1', message: 'b' })
  await assert.rejects(() => api.followup({ worker: 'f1', message: 'c' }), /rate limit/)
})

test('the handshake reports the manifest version', async () => {
  const { readFileSync } = await import('node:fs')
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const { api } = apiUnderTest()
  const reply = await handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, api)
  assert.equal(reply.result.serverInfo.version, manifest.version)
})

test('blocking tasks do not consume the spawn budget', async () => {
  const { api } = workerHost({ maxWorkers: 2 })
  for (const name of ['t1', 't2', 't3']) {
    const result = await api.task({ prompt: name, timeoutSeconds: 5 })
    assert.equal(result.status, 'completed')
  }
  const spawned = await api.spawn({ taskName: 's1', message: 'a', forkTurns: 'none' })
  assert.equal(spawned.task_name, 's1')
  /* Two spawned workers still hit the limit. */
  await api.spawn({ taskName: 's2', message: 'b', forkTurns: 'none' })
  await assert.rejects(() => api.spawn({ taskName: 's3', message: 'c', forkTurns: 'none' }), /worker limit reached/)
})

test('stale worker records stop holding a slot after the TTL', async () => {
  const { api } = workerHost({ maxWorkers: 1 })
  /* One global slot, already taken. */
  await api.spawn({ taskName: 'a1', message: 'a', forkTurns: 'none', cwd: '/repo/a' })
  await assert.rejects(() => api.spawn({ taskName: 'a2', message: 'b', forkTurns: 'none', cwd: '/repo/a' }), /global worker limit reached \(1\)/)

  const stale = workerHost({ maxWorkers: 1, workerTtlMs: 1000 })
  await stale.api.spawn({ taskName: 'old1', message: 'a', forkTurns: 'none', cwd: '/repo/a' })
  const record = (await stale.api.listWorkers()).find((row) => row.task_name === 'old1')
  assert.ok(record)
  await new Promise((resolve) => setTimeout(resolve, 1100))
  const fresh = await stale.api.spawn({ taskName: 'new1', message: 'b', forkTurns: 'none', cwd: '/repo/a' })
  assert.equal(fresh.task_name, 'new1')
})

test('working directories share one worker budget', async () => {
  const { api } = workerHost({ maxWorkers: 2 })
  await api.spawn({ taskName: 'a1', message: 'a', forkTurns: 'none', cwd: '/repo/a' })
  /* A different project draws from the same budget. */
  await api.spawn({ taskName: 'b1', message: 'c', forkTurns: 'none', cwd: '/repo/b' })
  await assert.rejects(
    () => api.spawn({ taskName: 'c1', message: 'e', forkTurns: 'none', cwd: '/repo/c' }),
    /global worker limit reached \(2\)/,
  )
})

test('a timed-out task reports that the worker is still running', async () => {
  const events = []
  const session = { id: 'session-slow', seq: 0, snapshotEvents: () => events }
  const ctx = {
    on: () => () => {},
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 'session-slow' ? session : undefined) }
      if (name === 'agents') return { get: () => ({ status: 'running' }) }
      if (name === 'sessionController') {
        return {
          create: async () => ({ sessionId: 'session-slow' }),
          /* Never finishes: the call has to time out. */
          prompt: async () => ({ accepted: true }),
        }
      }
      return undefined
    },
  }
  const api = createApi(ctx, { dispatched: new Set() }, { maxResultChars: 1000, taskTimeoutSeconds: 1, maxHops: 1, dispatchPerMinute: 100 })
  const result = await api.task({ prompt: '长任务' })
  assert.equal(result.status, 'timeout')
  assert.equal(result.running, true)
  assert.match(result.next, /do not end the turn/)
  assert.match(result.next, /dsh_wait/)
})

test('blocking durations stay under the MCP client timeout', async () => {
  const { api } = workerHost()
  /* A caller asking for an hour gets clamped, not a client-side timeout error. */
  const waited = await api.wait({ targets: ['nobody'], timeoutMs: 3_600_000 })
  assert.equal(waited.timedOut, false)
  assert.equal(waited.status.nobody, 'not_found')
  const task = await api.task({ prompt: 'x', timeoutSeconds: 3600 })
  assert.equal(task.status, 'completed')
})

test('a spawned worker is attached to the workspace its directory belongs to', async () => {
  const attached = []
  const host = workerHost()
  const workspace = { id: 'ws-clawer', attachSession: async (id) => { attached.push(id) } }
  const ctx = {
    ...host.ctx,
    get(name) {
      if (name === 'workspaceRegistry') {
        return { resolveByPath: async (path) => (path === '/repo/clawer' ? workspace : undefined) }
      }
      return host.ctx.get(name)
    },
  }
  const api = createApi(ctx, { dispatched: new Set() }, { maxResultChars: 1000, maxWorkers: 4, maxHops: 1, dispatchPerMinute: 100 })
  const spawned = await api.spawn({ taskName: 'w', message: 'a', forkTurns: 'none', cwd: '/repo/clawer' })
  assert.deepEqual(attached, [spawned.sessionId])

  /* A directory outside every workspace stays ungrouped instead of throwing. */
  const outside = await api.spawn({ taskName: 'w2', message: 'b', forkTurns: 'none', cwd: '/elsewhere' })
  assert.equal(attached.length, 1)
  assert.ok(outside.sessionId)
})

test('dsh_task switches the worker to the requested provider/model', async () => {
  const { api, calls } = workerHost()
  const result = await api.task({ prompt: '做点事', cwd: '/tmp', model: 'zai-coding-cn/glm-5.3', reasoningEffort: 'max' })
  assert.equal(calls.selectModel.length, 1)
  assert.deepEqual(calls.selectModel[0], {
    sessionId: result.sessionId,
    provider: 'zai-coding-cn',
    model: 'glm-5.3',
    reasoningEffort: 'max',
  })
  assert.equal(result.model.provider, 'zai-coding-cn')
  assert.equal(result.model.model, 'glm-5.3')
  /* The selection must land before the prompt, otherwise the first turn runs on the old model. */
  assert.equal(calls.prompt.length, 1)
})

test('a bare model id keeps the default provider', async () => {
  const { api, calls } = workerHost()
  await api.spawn({ taskName: 'w', message: 'a', forkTurns: 'none', cwd: '/tmp', model: 'glm-5.3' })
  assert.equal(calls.selectModel[0].provider, 'opencode-go')
  assert.equal(calls.selectModel[0].model, 'glm-5.3')
})

test('dsh_spawn carries the model onto the forked worker too', async () => {
  const { api, calls } = workerHost()
  await api.spawn({ taskName: 'w', message: 'a', forkTurns: 'none', cwd: '/tmp' })
  await api.followup({ worker: 'w', message: '继续', model: 'deepseek-account/deepseek-flash' })
  assert.equal(calls.selectModel.length, 1)
  assert.equal(calls.selectModel[0].provider, 'deepseek-account')
  assert.equal(calls.selectModel[0].model, 'deepseek-flash')
  assert.equal(calls.selectModel[0].reasoningEffort, undefined)
})

test('an unusable model spec fails the dispatch with a clear message', async () => {
  const { api, calls } = workerHost()
  await assert.rejects(
    () => api.task({ prompt: 'x', cwd: '/tmp', model: '/glm-5.3' }),
    /model must look like "provider\/model"/,
  )
  assert.equal(calls.prompt.length, 0)
})

test('no model argument leaves the session untouched', async () => {
  const { api, calls } = workerHost()
  await api.task({ prompt: 'x', cwd: '/tmp' })
  assert.equal(calls.selectModel.length, 0)
})

test('workspace: true creates a project for the directory and groups the worker in it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-workspace-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'new-project')
  const { api, calls } = workerHost()
  const result = await api.task({ prompt: 'x', cwd, workspace: true })
  assert.deepEqual(calls.workspaceCreate, [{ path: cwd, title: undefined }])
  assert.deepEqual(calls.workspaceAttached[0].attached, [result.sessionId])
  assert.equal(result.workspace.title, 'new-project')
})

test('a workspace title is passed through', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-workspace-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'p')
  const { api, calls } = workerHost()
  const result = await api.spawn({ taskName: 'w', message: 'x', forkTurns: 'none', cwd, workspace: 'Clawer' })
  assert.deepEqual(calls.workspaceCreate, [{ path: cwd, title: 'Clawer' }])
  assert.equal(result.workspace.title, 'Clawer')
})

test('an explicit title that already names another directory is refused, not duplicated', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-workspace-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'tmp-clone')
  const existing = { id: 'ws-real', path: join(dir, 'real-project'), title: 'AI-SaaS' }
  await mkdir(existing.path, { recursive: true })
  const { api, calls } = workerHost({ workspaces: [existing] })
  const result = await api.task({ prompt: 'x', cwd, workspace: 'AI-SaaS' })
  assert.equal(calls.workspaceCreate.length, 0, 'a duplicate title must not create a second project')
  assert.equal(result.workspace.skipped, true)
  assert.equal(result.workspace.reason, 'duplicate-title')
  assert.equal(result.workspace.title, 'AI-SaaS')
  assert.equal(result.workspace.existingPath, existing.path)
  assert.equal(calls.workspaceAttached.length, 0, 'the worker is left ungrouped instead of misplaced')
})

test('a directory-derived title is refused too when another project owns that name', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-workspace-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'repo')
  const existing = { id: 'ws-other', path: join(dir, 'elsewhere', 'repo'), title: 'repo' }
  await mkdir(existing.path, { recursive: true })
  const { api, calls } = workerHost({ workspaces: [existing] })
  const result = await api.task({ prompt: 'x', cwd, workspace: true })
  assert.equal(calls.workspaceCreate.length, 0)
  assert.equal(result.workspace.reason, 'duplicate-title')
})

test('the same title on the same directory is a reuse, not a collision', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-workspace-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const owner = { id: 'ws-here', path: dir, title: 'AI-SaaS', attached: [], attachSession: async (id) => { owner.attached.push(id) } }
  const { api, calls } = workerHost({ workspaceByPath: { [dir]: owner }, workspaces: [owner] })
  const result = await api.task({ prompt: 'x', cwd: dir, workspace: 'AI-SaaS' })
  assert.equal(calls.workspaceCreate.length, 0)
  assert.equal(result.workspace.id, 'ws-here')
  assert.deepEqual(owner.attached, [result.sessionId])
})

test('without the flag an unowned directory leaves the worker ungrouped, and is never created', async () => {
  const { api, calls } = workerHost()
  const result = await api.task({ prompt: 'x', cwd: '/repo/loose' })
  assert.equal(calls.workspaceCreate.length, 0)
  assert.equal(result.workspace, undefined)
})

test('an existing project is reused instead of created', async () => {
  const existing = { id: 'ws-known', path: '/repo/known', title: 'Known', attached: [], attachSession: async (id) => { existing.attached.push(id) } }
  const { api, calls } = workerHost({ workspaceByPath: { '/repo/known': existing } })
  const result = await api.task({ prompt: 'x', cwd: '/repo/known' })
  assert.equal(calls.workspaceCreate.length, 0)
  assert.deepEqual(existing.attached, [result.sessionId])
  assert.equal(result.workspace.title, 'Known')
})

test('dsh_task queues by default and steers when asked', async () => {
  const queued = workerHost()
  await queued.api.task({ prompt: 'x', cwd: '/tmp' })
  assert.equal(queued.calls.prompt[0].mode, 'queue')

  const steered = workerHost()
  const result = await steered.api.task({ prompt: 'x', cwd: '/tmp', mode: 'steer' })
  assert.equal(steered.calls.prompt[0].mode, 'steer')
  assert.equal(result.mode, 'steer')
})

test('dsh_spawn and dsh_followup carry the mode through', async () => {
  const { api, calls } = workerHost()
  await api.spawn({ taskName: 'w', message: 'a', forkTurns: 'none', cwd: '/tmp', mode: 'steer' })
  assert.equal(calls.prompt[0].mode, 'steer')
  await api.followup({ worker: 'w', message: 'b', mode: 'steer' })
  assert.equal(calls.prompt[1].mode, 'steer')
})

test('a running session is refused for queue but accepted for steer', async () => {
  const busy = workerHost({ agentStatus: 'running' })
  await assert.rejects(
    () => busy.api.task({ prompt: 'x', sessionId: 'session-busy' }),
    /that session is running; pass mode:"steer" to insert into that turn/,
  )
  const busy2 = workerHost({ agentStatus: 'running' })
  await busy2.api.task({ prompt: 'x', sessionId: 'session-busy', mode: 'steer' })
  assert.equal(busy2.calls.prompt[0].mode, 'steer')
})

test('steering into a running turn resolves on that turn, not a newer one', async () => {
  /* A running turn already started, and the steered message is absorbed by it: the fake
   * host ends turn 1 rather than opening turn 2, which is what the real Host does. */
  const host = workerHost({ agentStatus: 'running', preloadTurn: 1 })
  const result = await host.api.task({ prompt: '停一下', sessionId: 'session-running', mode: 'steer', timeoutSeconds: 5 })
  assert.equal(result.status, 'completed')
  assert.equal(result.mode, 'steer')
  assert.equal(host.calls.prompt[0].mode, 'steer')
})


test('a steered answer starts at the delivered message, not the turn start', async () => {
  /* The turn is mid-task: it already produced assistant text before our message. A steered
   * reply must not be confused with that earlier text when the turn later continues. */
  const host = workerHost({ agentStatus: 'running', preloadTurn: 1 })
  const session = host.make('session-running')
  session.events.push({ seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '原任务第 5 步的输出' }] } } })
  session.seq = 2
  const result = await host.api.task({ prompt: '只回复：插话被看到', sessionId: 'session-running', mode: 'steer', timeoutSeconds: 5 })
  assert.equal(result.mode, 'steer')
  assert.equal(result.text, '第1轮结果')
})

function activeQuestion(state, sessionId) {
  state.owned.add(sessionId)
  state.workers.set(sessionId, { status: 'open', sessionId, operationId: 'test-op' })
  state.operations.set('test-op', { status: 'accepted', sessionId, seqStart: 0, operationId: 'test-op' })
}

test('a worker blocked on ask_user_question reports the question, and answers reach the service', async () => {
  const host = workerHost({ agentStatus: 'running' })
  activeQuestion(host.state, 'session-asking')
  const session = host.make('session-asking')
  session.events.push({
    seq: 10,
    type: 'tool/call',
    data: {
      turn: 1,
      step: 1,
      callId: 'call_abc',
      name: 'ask_user_question',
      arguments: JSON.stringify({
        questions: [
          {
            id: 'mode',
            question: '用哪种模式？',
            header: 'Choose Mode',
            options: [{ label: '快速', description: '只跑单测' }, { label: '完整' }],
          },
        ],
      }),
    },
  })
  session.seq = 10

  const asked = pendingQuestion(host.ctx, 'session-asking')
  assert.deepEqual(asked, {
    callId: 'call_abc',
    questions: [
      {
        id: 'mode',
        question: '用哪种模式？',
        header: 'Choose Mode',
        options: [{ label: '快速', description: '只跑单测' }, { label: '完整' }],
      },
    ],
  })

  const result = await host.api.answer({ worker: 'session-asking', answers: [{ id: 'mode', selected: ['快速'] }] })
  assert.equal(result.answered, true)
  assert.equal(result.callId, 'call_abc')
  assert.deepEqual(host.calls.questionAnswers, [{ callId: 'call_abc', answers: [{ id: 'mode', selected: ['快速'] }] }])
})

test('an answered question is no longer pending', async () => {
  const host = workerHost({ agentStatus: 'idle' })
  activeQuestion(host.state, 'session-done')
  const session = host.make('session-done')
  session.events.push({
    seq: 3,
    type: 'tool/call',
    data: { callId: 'call_x', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'q', question: '?' }] }) },
  })
  session.events.push({ seq: 4, type: 'tool/result', data: { callId: 'call_x' } })
  session.seq = 4
  assert.equal(pendingQuestion(host.ctx, 'session-done'), undefined)
  await assert.rejects(() => host.api.answer({ worker: 'session-done', answers: [{ id: 'q', selected: [] }] }), /not waiting on a question/)
})

test('an open question is answered through the waterfall waiter, not the continued API', async () => {
  const host = workerHost({ agentStatus: 'running' })
  const state = host.state
  host.make('session-open')
  activeQuestion(state, 'session-open')
  const questions = [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }]
  let resolved
  const waiter = {
    questions,
    settle: (answer) => {
      state.openQuestions.delete('session-open')
      resolved = answer
    },
    fail: () => {
      resolved = { failed: true }
    },
    cleanup: () => {},
  }
  state.openQuestions.set('session-open', waiter)

  const asked = pendingQuestion(host.ctx, 'session-open', state)
  assert.equal(asked.callId, 'open:session-open')
  assert.equal(asked.questions[0].options.length, 2)

  const result = await host.api.answer({ worker: 'session-open', answers: [{ id: 'q1', selected: ['A'] }] })
  assert.equal(result.answered, true)
  assert.deepEqual(resolved, { answers: [{ id: 'q1', selected: ['A'] }] })
  assert.equal(state.openQuestions.has('session-open'), false)
})

test('the bridge answerer runs before a Web UI answerer registered earlier', async () => {
  const host = workerHost({ agentStatus: 'running' })
  const state = host.state
  host.make('session-order')
  activeQuestion(state, 'session-order')
  /*
   * Cordis waterfall listeners run in registration order. The real DSH Web UI
   * registers its answerer before the bridge polls the worker; that listener
   * holds the question until a human clicks in the browser. Model that here:
   * the UI listener can never settle, so a bridge listener appended late
   * starves forever. `{ prepend: true }` must put the bridge in front of it.
   */
  const hooks = []
  const ui = () => Promise.resolve({ answers: [{ id: 'q1', selected: ['browser'] }] })
  hooks.push(ui)
  const agent = {
    id: 'session-order',
    ctx: {
      on(event, listener, options) {
        assert.equal(event, 'user-questions/request')
        if (options?.prepend === true) hooks.unshift(listener)
        else hooks.push(listener)
        return () => {}
      },
    },
  }
  attachQuestionAnswerer(state, agent)
  assert.notEqual(hooks[0], ui, 'bridge listener must be prepended before the existing UI listener')
  assert.equal(hooks.length, 2)

  const request = { questions: [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] }
  const invoke = (index) => index >= hooks.length
    ? Promise.resolve({ answers: [] })
    : hooks[index](request, () => invoke(index + 1))
  const pending = invoke(0)
  assert.equal(state.openQuestions.has('session-order'), true, 'bridge waiter should own the pending question')
  assert.equal(pendingQuestion(host.ctx, 'session-order', state)?.callId, 'open:session-order')

  const result = await host.api.answer({ worker: 'session-order', answers: [{ id: 'q1', selected: ['A'] }] })
  assert.equal(result.answered, true)
  assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['A'] }] })
  assert.equal(state.openQuestions.has('session-order'), false)
})

test('delegated tasks carry the standing assumption policy', async () => {
  const { api, calls } = workerHost()
  await api.task({ prompt: '整理一下这个仓库', cwd: '/tmp' })
  const delivered = calls.prompt[0].content[0].text
  assert.match(delivered, /pick the most reasonable default/)
  assert.match(delivered, /do not call ask_user_question/)

  const off = workerHost({ assumeDefaults: false })
  await off.api.task({ prompt: '整理一下这个仓库', cwd: '/tmp' })
  assert.equal(off.calls.prompt[0].content[0].text, '整理一下这个仓库')
})

test('a prompt that already talks about asking is left alone', async () => {
  const { api, calls } = workerHost()
  await api.task({ prompt: '不要用 ask_user_question，直接决定', cwd: '/tmp' })
  assert.equal(calls.prompt[0].content[0].text, '不要用 ask_user_question，直接决定')
})

test('a custom assumption policy replaces the built-in text', async () => {
  const host = workerHost({ assumptionPolicy: 'Pick a sensible default and continue; state the assumption in one line.' })
  await host.api.task({ prompt: 'Write a README', cwd: '/tmp' })
  const delivered = host.calls.prompt[0].content[0].text
  assert.match(delivered, /Pick a sensible default and continue/)
  assert.doesNotMatch(delivered, /pick the most reasonable default/)
})

test('concurrent spawns cannot exceed the worker budget', async () => {
  const host = workerHost({ maxWorkers: 1 })
  const first = host.api.spawn({ taskName: 'a', message: 'x', cwd: '/tmp/race' })
  const second = host.api.spawn({ taskName: 'b', message: 'y', cwd: '/tmp/race' })
  const results = await Promise.allSettled([first, second])
  const ok = results.filter((result) => result.status === 'fulfilled')
  const failed = results.filter((result) => result.status === 'rejected')
  assert.equal(ok.length, 1)
  assert.equal(failed.length, 1)
  assert.match(String(failed[0].reason), /worker limit reached/)
  assert.equal(host.calls.create.length, 1)
})

test('a duplicate task_name is refused even when both calls are in flight', async () => {
  const host = workerHost()
  const first = host.api.spawn({ taskName: 'same', message: 'x', cwd: '/tmp' })
  const second = host.api.spawn({ taskName: 'same', message: 'y', cwd: '/tmp' })
  const results = await Promise.allSettled([first, second])
  assert.equal(results[0].status, 'fulfilled')
  assert.equal(results[1].status, 'rejected')
  assert.match(String(results[1].reason), /already in use/)
  assert.equal(host.calls.create.length, 1)
})

test('a failed spawn releases its reservation', async () => {
  const host = workerHost({ failCreate: true })
  await assert.rejects(() => host.api.spawn({ taskName: 'boom', message: 'x', cwd: '/tmp/f' }))
  assert.equal(host.state.reserved.size, 0)
  const again = workerHost()
  await again.api.spawn({ taskName: 'boom', message: 'x', cwd: '/tmp/f' })
  assert.equal(again.calls.create.length, 1)
})

test('closing by session id releases the slot and clears the cached answer', async () => {
  const host = workerHost()
  const spawned = await host.api.spawn({ taskName: 'w', message: 'x', cwd: '/tmp' })
  await host.api.wait({ targets: ['w'], timeoutMs: 5000 })
  await host.api.close({ worker: spawned.sessionId })
  assert.equal(host.state.workers.get('w').status, 'closed')
  const next = await host.api.spawn({ taskName: 'w2', message: 'y', cwd: '/tmp', mode: 'queue' })
  assert.ok(next.sessionId)
})

test('followup by session id clears the cached answer of that worker', async () => {
  const host = workerHost()
  const spawned = await host.api.spawn({ taskName: 'w', message: 'x', cwd: '/tmp' })
  await host.api.wait({ targets: ['w'], timeoutMs: 5000 })
  assert.ok(host.state.workers.get('w').outcome !== undefined)
  await host.api.followup({ worker: spawned.sessionId, message: 'again' })
  assert.equal(host.state.workers.get('w').outcome, undefined)
})

test('a closed worker is reopened by followup and pays for a slot again', async () => {
  const host = workerHost({ maxWorkers: 1 })
  await host.api.spawn({ taskName: 'w', message: 'x', cwd: '/tmp' })
  await host.api.close({ worker: 'w' })
  const result = await host.api.followup({ worker: 'w', message: 'again' })
  assert.equal(result.worker, 'w')
  assert.equal(host.state.workers.get('w').status, 'open')
})

test('wait stops when the caller cancels', async () => {
  const host = workerHost({ agentStatus: 'running' })
  const slow = await host.api.spawn({ taskName: 'slow', message: 'x', cwd: '/tmp' })
  // This fixture normally completes synchronously. Keep its turn open for the abort.
  host.sessions.get(slow.sessionId).events.pop()
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 30)
  await assert.rejects(() => host.api.wait({ targets: ['slow'], timeoutMs: 10000, signal: controller.signal }), /cancelled/)
})

test('the registry is replaced atomically and leaves no temporary file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-atomic-'))
  try {
    const settings = { workersFile: join(dir, 'workers.json'), maxResultChars: 100, workerTtlMs: 1000 }
    const state = { workers: new Map(), baselines: new Map() }
    state.workers.set('w1', { taskName: 'w1', sessionId: 's1', status: 'open', createdAt: 1, updatedAt: 1 })
    await saveWorkers(settings, state)
    state.workers.set('w2', { taskName: 'w2', sessionId: 's2', status: 'open', createdAt: 2, updatedAt: 2 })
    await saveWorkers(settings, state)
    const parsed = JSON.parse(await readFile(settings.workersFile, 'utf8'))
    assert.equal(parsed.workers.length, 2)
    const leftovers = (await readdir(dir)).filter((name) => name.includes('.tmp-'))
    assert.deepEqual(leftovers, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed registry write warns instead of vanishing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fail-'))
  const warnings = []
  const original = console.warn
  console.warn = (message) => warnings.push(String(message))
  try {
    /* A file where the directory should be makes mkdir fail. */
    await writeFile(join(dir, 'blocker'), 'x')
    const settings = { workersFile: join(dir, 'blocker', 'workers.json'), maxResultChars: 100, workerTtlMs: 1000 }
    const state = { workers: new Map([['w', { taskName: 'w', sessionId: 's', status: 'open', createdAt: 1, updatedAt: 1 }]]), baselines: new Map() }
    await saveWorkers(settings, state)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /could not save/)
  } finally {
    console.warn = original
    await rm(dir, { recursive: true, force: true })
  }
})

test('each dispatch gets its own operation id and sequence window', async () => {
  const host = workerHost()
  const first = await host.api.task({ prompt: 'one', cwd: '/tmp' })
  const second = await host.api.task({ prompt: 'two', sessionId: first.sessionId })
  assert.notEqual(first.operationId, second.operationId)
  assert.equal(typeof first.requestId, 'string')
  assert.ok(second.seqStart >= first.seqEnd, 'the second window starts where the first ended')
  assert.equal(host.state.operations.size, 2)
})

test('a task reports the model and usage the session actually produced', async () => {
  const host = workerHost()
  const spawned = await host.api.spawn({ taskName: 'u', message: 'x', cwd: '/tmp' })
  const session = host.sessions.get(spawned.sessionId)
  // Usage belongs inside the turn. Later interactive chat must never change this report.
  const end = session.events.pop()
  const base = session.seq - 1
  session.events.push({ seq: base + 1, type: 'request/context', data: { provider: 'zai-coding-cn', model: 'glm-5.3', contextWindow: 1000 } })
  session.events.push({
    seq: base + 2,
    type: 'assistant/message',
    data: { usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 }, message: { content: [{ type: 'text', text: 'ok' }] } },
  })
  session.seq = base + 3
  session.events.push({ ...end, seq: session.seq })
  const report = await host.api.wait({ targets: ['u'], timeoutMs: 1000 })
  assert.ok(report.report?.u !== undefined, 'the wait result carries a per-worker report')
  assert.equal(report.report.u.model.provider, 'zai-coding-cn')
  assert.equal(report.report.u.model.model, 'glm-5.3')
  assert.deepEqual(report.report.u.usage, { inputTokens: 10, outputTokens: 4, totalTokens: 14 })
})

test('usage sums only inside the operation window', async () => {
  const host = workerHost()
  const session = host.make('s-window')
  session.events.push({ seq: 1, type: 'assistant/message', data: { usage: { inputTokens: 999 }, message: { content: [] } } })
  session.seq = 1
  host.state.dispatched.add('s-window')
  const usage = sumUsage(host.ctx, 's-window', 1)
  assert.equal(usage, undefined, 'nothing after the window start means no usage')
  session.events.push({ seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 5, outputTokens: 1 }, message: { content: [] } } })
  assert.deepEqual(sumUsage(host.ctx, 's-window', 1), { inputTokens: 5, outputTokens: 1 })
})
