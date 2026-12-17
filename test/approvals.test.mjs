import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'

import { createApi } from '../dist/src/api.js'
import { loadWorkers, saveWorkers } from '../dist/src/registry.js'

const sleep = (ms) => delay(ms)

async function until(check, ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() >= end) throw new Error('timed out waiting for test condition')
    await sleep(5)
  }
}

/**
 * Minimal host with a real `approval/request` waterfall (prepend order) and a
 * scriptable session controller. `emitApproval` is what DSH's tool pipeline
 * ultimately calls when an auto-review or ask policy asks the user.
 */
async function host(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-approvals-'))
  const settings = {
    workersFile: join(dir, 'workers.json'),
    endpointFile: join(dir, 'endpoint.json'),
    maxResultChars: 5000,
    maxWorkers: 8,
    workerTtlMs: 86400000,
    maxHops: 1,
    dispatchPerMinute: 100,
    dispatchWindowMs: 60000,
    waitTimeoutMs: 1000,
    taskTimeoutSeconds: 10,
    readWaitSeconds: 10,
    assumeDefaults: false,
    approvals: options.approvals !== false,
    approvalTimeoutSeconds: options.approvalTimeoutSeconds ?? 600,
    currency: 'USD',
    prices: {},
  }
  const sessions = new Map()
  const listeners = new Map()
  const logs = []
  const prompts = []
  const creates = []
  let counter = 0
  const addSession = (id) => {
    const session = { id, seq: 0, events: [], snapshotEvents() { return this.events } }
    sessions.set(id, session)
    return session
  }
  const on = (name, listener, opts = {}) => {
    if (!listeners.has(name)) listeners.set(name, [])
    const list = listeners.get(name)
    if (opts?.prepend) list.unshift(listener)
    else list.push(listener)
    return () => {
      const index = list.indexOf(listener)
      if (index !== -1) list.splice(index, 1)
    }
  }
  const h = { api: undefined, state: undefined, settings, sessions, logs, prompts, creates, emitApproval: undefined }
  const emitApproval = async (request, fallback = options.fallback ?? 'unavailable') => {
    let nextCalls = 0
    let next = () => {
      nextCalls += 1
      return Promise.resolve(fallback)
    }
    const chain = [...(listeners.get('approval/request') ?? [])]
    for (let index = chain.length - 1; index >= 0; index--) {
      const listener = chain[index]
      const rest = next
      next = () => listener(request, rest)
    }
    const outcome = await next()
    return { outcome, nextCalls }
  }
  h.emitApproval = emitApproval
  const service = {
    create: async (request) => {
      creates.push(request)
      const sessionId = `session-${++counter}`
      addSession(sessionId)
      return { sessionId }
    },
    prompt: async ({ sessionId }) => {
      prompts.push(sessionId)
      if (options.promptImpl) return await options.promptImpl({ sessionId, emit: emitApproval, h, service })
      return { accepted: true }
    },
    list: async () => ({ items: [] }),
    cancel: async () => ({ accepted: true }),
  }
  const ctx = {
    logger: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
    on,
    get: (name) => {
      if (name === 'sessionController') return service
      if (name === 'sessions') return { get: (id) => sessions.get(id) }
      if (name === 'agents') return { get: () => ({ status: 'idle' }) }
      if (name === 'permissionPresets') return options.permissionPresets
      return undefined
    },
  }
  h.state = { owned: new Set(['existing']), dispatched: new Set() }
  h.api = createApi(ctx, h.state, settings)
  t.after(async () => {
    h.state.approvalCleanup?.()
    await rm(dir, { recursive: true, force: true })
  })
  return h
}

test('a permission preset is validated and applied before the first prompt', async (t) => {
  let currentPreset = 'workspace-write'
  const setCalls = []
  const seenAtPrompt = []
  const permissionPresets = {
    names: ['read-only', 'workspace-write', 'danger-full-access'],
    catalog() { return { options: this.names.map((value) => ({ value })) } },
    current() { return currentPreset },
    set(session, name) {
      setCalls.push({ sessionId: session.id, name, beforePrompt: seenAtPrompt.length === 0 || seenAtPrompt.at(-1).sessionId !== session.id })
      currentPreset = name
    },
  }
  const h = await host(t, {
    permissionPresets,
    promptImpl({ sessionId }) {
      seenAtPrompt.push({ sessionId, preset: currentPreset, setCalls: setCalls.length })
      return { accepted: true }
    },
  })

  assert.deepEqual(await h.api.permissions(), {
    available: true,
    presets: ['read-only', 'workspace-write', 'danger-full-access'],
    auto: false,
    supported: ['read-only', 'workspace-write', 'danger-full-access'],
    approvalRouting: 'bridge',
  })

  const first = await h.api.spawn({ taskName: 'one', message: 'x', forkTurns: 'none', permission: 'read-only' })
  assert.equal(first.permission, 'read-only')
  assert.equal(first.accepted, true)
  assert.deepEqual(setCalls, [{ sessionId: 'session-1', name: 'read-only', beforePrompt: true }])
  assert.deepEqual(seenAtPrompt, [{ sessionId: 'session-1', preset: 'read-only', setCalls: 1 }])
  assert.equal(h.state.workers.get('one').permission, 'read-only')
  assert.equal(h.state.workers.get('one').createdByBridge, true)

  // Omitting permission inherits whatever the session already has and does not write.
  const second = await h.api.spawn({ taskName: 'two', message: 'y', forkTurns: 'none' })
  assert.equal(second.permission, undefined)
  assert.equal(seenAtPrompt[1].preset, 'read-only')
  assert.equal(setCalls.length, 1)
  assert.equal(h.state.workers.get('two').permission, undefined)

  // Auto is selectable only while the host advertises it (live auto-review integration).
  await assert.rejects(
    h.api.spawn({ taskName: 'three', message: 'z', forkTurns: 'none', permission: 'auto' }),
    /auto-review integration is not active/,
  )
  assert.equal(h.creates.length, 2)
  permissionPresets.names.push('auto')
  assert.equal((await h.api.permissions()).auto, true)
  await h.api.spawn({ taskName: 'three', message: 'z', forkTurns: 'none', permission: 'auto' })
  assert.equal(seenAtPrompt[2].preset, 'auto')
  assert.equal(h.state.workers.get('three').permission, 'auto')

  // Unknown presets are refused client-side before any session is created.
  await assert.rejects(
    h.api.spawn({ taskName: 'four', message: 'z', forkTurns: 'none', permission: 'yolo' }),
    /is not available on this DSH host/,
  )
  assert.equal(h.creates.length, 3)
})

test('permission support degrades cleanly on hosts without the service or with an older catalog', async (t) => {
  const plain = await host(t)
  assert.deepEqual(await plain.api.permissions(), {
    available: false, presets: [], auto: false, supported: [], approvalRouting: 'bridge',
  })
  await assert.rejects(
    plain.api.spawn({ taskName: 'one', message: 'x', forkTurns: 'none', permission: 'read-only' }),
    /permission presets are unavailable on this DSH host/,
  )
  assert.equal(plain.creates.length, 0)

  // Older hosts may expose only `catalog()` without a `names` array.
  let currentPreset = 'read-only'
  const legacy = await host(t, {
    permissionPresets: {
      catalog: () => ({ options: [{ value: 'read-only' }, { value: 'workspace-write' }] }),
      current: () => currentPreset,
      set: (_session, name) => { currentPreset = name },
    },
  })
  const info = await legacy.api.permissions()
  assert.equal(info.available, true)
  assert.deepEqual(info.presets, ['read-only', 'workspace-write'])
  assert.deepEqual(info.supported, ['read-only', 'workspace-write'])
})

test('only live bridge-owned sessions claim approval; allow-once reaches the caller', async (t) => {
  const h = await host(t, {
    promptImpl: async ({ sessionId, emit }) => {
      h.emitResult = await emit({
        agent: { id: sessionId, session: { id: sessionId } },
        toolName: 'bash',
        callId: 'call-1',
        reason: 'run the test suite',
        displayReason: 'Run tests',
      })
      return { accepted: true }
    },
  })

  // A foreign or merely recorded session is passed straight through the waterfall.
  const foreign = await h.emitApproval({ agent: { session: { id: 'existing' } }, toolName: 'bash' })
  assert.deepEqual(foreign, { outcome: 'unavailable', nextCalls: 1 })
  assert.equal(h.state.pendingApprovals.size, 0)

  const spawning = h.api.spawn({ taskName: 'one', message: 'x', forkTurns: 'none' })
  await until(() => h.state.pendingApprovals.size === 1)
  const { pending } = await h.api.approvals({})
  assert.equal(pending.length, 1)
  assert.equal(pending[0].sessionId, 'session-1')
  assert.equal(pending[0].worker, 'one')
  assert.equal(pending[0].toolName, 'bash')
  assert.equal(pending[0].callId, 'call-1')
  assert.equal(pending[0].reason, 'run the test suite')
  assert.equal(pending[0].displayReason, 'Run tests')
  assert.match(pending[0].toolInputUnavailable, /no logged tool call matches callId call-1/)
  assert.match(pending[0].id, /^apr_/)

  // Long-poll wake-up while status is waiting for an approval.
  const waiting = await h.api.wait({ targets: ['one'], timeoutMs: 1500 })
  assert.equal(waiting.status.one, 'waiting_approval')
  assert.equal(waiting.pendingApproval?.id, pending[0].id)
  assert.equal(waiting.pendingApproval?.toolName, 'bash')

  const decided = await h.api.decideApproval({ id: pending[0].id, decision: 'allow-once', reason: 'one command only' })
  assert.equal(decided.outcome, 'allowed-once')
  assert.equal(decided.decision, 'allow-once')
  assert.equal(decided.alreadyResolved, false)
  assert.equal(decided.resolution, 'one command only')
  assert.equal(typeof decided.resolvedAt, 'number')
  assert.equal((await spawning).accepted, true)
  assert.deepEqual(h.emitResult, { outcome: 'allowed-once', nextCalls: 0 })
  assert.equal(h.state.pendingApprovals.size, 0)
  const after = await h.api.approvals({ worker: 'one' })
  assert.equal(after.pending.length, 0)
  assert.equal(after.recent[0].outcome, 'allowed-once')
  assert.equal(after.recent[0].decision, 'allow-once')
  assert.match(h.logs.join('\n'), /approval apr_[^ ]+ requested by session-1 \(bash\)/)
})

test('pending approvals carry the exact native tool arguments and schema for the Codex reviewer', async (t) => {
  const command = 'Get-ChildItem -Force | Select-Object Name,Length'
  const description = 'Run a PowerShell command in the worker workspace.'
  const parameters = {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'PowerShell command to execute' },
      description: { type: 'string', description: 'Short explanation shown to the user' },
    },
    required: ['command'],
  }
  const h = await host(t, {
    promptImpl: async ({ sessionId, emit, h }) => {
      const session = h.sessions.get(sessionId)
      session.events.push({
        seq: 1,
        type: 'tool/call',
        data: {
          callId: 'call-pwsh-1',
          name: 'pwsh',
          arguments: JSON.stringify({ command, description: 'List repository files' }),
        },
      })
      session.requestHeader = () => ({ tools: [{ name: 'pwsh', description, parameters }] })
      h.emitResult = await emit({
        agent: { id: sessionId, session: { id: sessionId } },
        toolName: 'pwsh',
        callId: 'call-pwsh-1',
        reason: 'Auto review denied tool "pwsh": missing explicit authorization',
      })
      return { accepted: true }
    },
  })
  const spawning = h.api.spawn({ taskName: 'host-task', message: 'list files', forkTurns: 'none' })
  await until(() => h.state.pendingApprovals.size === 1)
  const [pending] = (await h.api.approvals({})).pending
  assert.deepEqual(pending.toolArguments, { command, description: 'List repository files' })
  assert.equal(pending.toolDescription, description)
  assert.deepEqual(pending.toolParameters, parameters)
  assert.equal(pending.toolInputUnavailable, undefined)

  const waiting = await h.api.wait({ targets: ['host-task'], timeoutMs: 1000 })
  assert.equal(waiting.status['host-task'], 'waiting_approval')
  assert.deepEqual(waiting.pendingApproval?.toolArguments, pending.toolArguments)
  assert.equal(waiting.pendingApproval?.toolDescription, description)

  await h.api.decideApproval({ id: pending.id, decision: 'reject', reason: 'command is not verifiable' })
  await spawning
  const recent = (await h.api.approvals({ worker: 'host-task' })).recent[0]
  assert.deepEqual(recent.toolArguments, pending.toolArguments)
  assert.equal(recent.toolDescription, description)
  assert.deepEqual(recent.toolParameters, parameters)
})

test('pending approvals carry PTC-inner arguments and never invent input when the call cannot be found', async (t) => {
  const args = { command: 'Remove-Item -Recurse .\\build', description: 'Remove generated build output' }
  const h = await host(t, {
    promptImpl: async ({ sessionId, emit, h }) => {
      h.sessions.get(sessionId).events.push({
        seq: 1,
        type: 'tool/ptc-dispatch-start',
        data: { subCallId: 'sub-pwsh-9', parentCallId: 'run-code-1', name: 'pwsh', arguments: args },
      })
      h.emitResult = await emit({
        agent: { id: sessionId, session: { id: sessionId } },
        toolName: 'pwsh',
        callId: 'sub-pwsh-9',
        reason: 'needs approval',
      })
      return { accepted: true }
    },
  })
  const spawning = h.api.spawn({ taskName: 'ptc-task', message: 'clean build', forkTurns: 'none' })
  await until(() => h.state.pendingApprovals.size === 1)
  const [pending] = (await h.api.approvals({ worker: 'ptc-task' })).pending
  assert.deepEqual(pending.toolArguments, args)
  assert.equal(pending.toolInputUnavailable, undefined)
  await h.api.decideApproval({ id: pending.id, decision: 'allow-once' })
  await spawning

  const unknown = await host(t, {
    promptImpl: async ({ sessionId, emit, h }) => {
      h.emitResult = await emit({
        agent: { id: sessionId, session: { id: sessionId } },
        toolName: 'pwsh',
        callId: 'missing-call',
        reason: 'needs approval',
      })
      return { accepted: true }
    },
  })
  const second = unknown.api.spawn({ taskName: 'unknown-task', message: 'x', forkTurns: 'none' })
  await until(() => unknown.state.pendingApprovals.size === 1)
  const [unresolved] = (await unknown.api.approvals({})).pending
  assert.equal(unresolved.toolArguments, undefined)
  assert.match(unresolved.toolInputUnavailable, /no logged tool call matches callId missing-call/)
  await unknown.api.decideApproval({ id: unresolved.id, decision: 'reject' })
  await second
})

test('rejected decisions resolve cancelled/rejected requests once and are idempotent', async (t) => {
  const h = await host(t, {
    promptImpl: async ({ sessionId, emit, h }) => {
      h.emitResult = await emit({ agent: { id: sessionId, session: { id: sessionId } }, toolName: 'pwsh', reason: 'install packages' })
      return { accepted: true }
    },
  })
  const spawning = h.api.spawn({ taskName: 'one', message: 'x', forkTurns: 'none' })
  await until(() => h.state.pendingApprovals.size === 1)
  const [request] = (await h.api.approvals({})).pending
  const decided = await h.api.decideApproval({ id: request.id, decision: 'reject', reason: 'not allowed' })
  assert.equal(decided.outcome, 'rejected')
  assert.equal(decided.decision, 'reject')
  await spawning
  assert.deepEqual(h.emitResult, { outcome: 'rejected', nextCalls: 0 })

  const again = await h.api.decideApproval({ id: request.id, decision: 'allow-once' })
  assert.equal(again.alreadyResolved, true)
  assert.equal(again.outcome, 'rejected')
  assert.equal(again.decision, 'reject')
  await assert.rejects(h.api.decideApproval({ id: 'apr_unknown', decision: 'reject' }), /unknown approval id/)
  await assert.rejects(h.api.decideApproval({ id: request.id, decision: 'maybe' }), /decision must be one of/)
})

test('abort, worker close and timeout all resolve a pending approval as cancelled', async (t) => {
  // 1. The request's AbortSignal fires (tool call cancelled by its caller).
  const aborting = await host(t, {
    promptImpl: async ({ sessionId, emit, h }) => {
      h.abortController = new AbortController()
      h.emitResult = await emit({ agent: { id: sessionId, session: { id: sessionId } }, toolName: 'bash', signal: h.abortController.signal })
      return { accepted: true }
    },
  })
  const abortSpawn = aborting.api.spawn({ taskName: 'one', message: 'x', forkTurns: 'none' })
  await until(() => aborting.state.pendingApprovals.size === 1)
  aborting.abortController.abort()
  await abortSpawn
  assert.deepEqual(aborting.emitResult, { outcome: 'cancelled', nextCalls: 0 })
  assert.equal((await aborting.api.approvals({})).recent[0].decision, 'cancelled')
  assert.match((await aborting.api.approvals({})).recent[0].resolution, /aborted before a decision/)

  // 2. The worker is closed while an approval is pending.
  const closing = await host(t, {
    promptImpl: async ({ sessionId, emit, h }) => {
      h.emitResult = await emit({ agent: { id: sessionId, session: { id: sessionId } }, toolName: 'bash' })
      return { accepted: true }
    },
  })
  const closeSpawn = closing.api.spawn({ taskName: 'one', message: 'x', forkTurns: 'none' })
  await until(() => closing.state.pendingApprovals.size === 1)
  const closed = await closing.api.close({ worker: 'one' })
  assert.equal(closed.cancelledApprovals, 1)
  await closeSpawn
  assert.deepEqual(closing.emitResult, { outcome: 'cancelled', nextCalls: 0 })
  assert.equal((await closing.api.approvals({})).recent[0].resolution, 'worker closed')

  // 3. No caller decision arrives within the configured timeout.
  const timingOut = await host(t, {
    approvalTimeoutSeconds: 1,
    promptImpl: async ({ sessionId, emit, h }) => {
      h.emitResult = await emit({ agent: { id: sessionId, session: { id: sessionId } }, toolName: 'bash' })
      return { accepted: true }
    },
  })
  const started = Date.now()
  // The approval timer is deliberately unref'd so a pending request never keeps
  // a real DSH process alive. This minimal fake host has no other ref'd handles,
  // so hold the event loop open for the duration of the wait.
  const keepAlive = setTimeout(() => {}, 5000)
  try {
    await timingOut.api.spawn({ taskName: 'one', message: 'x', forkTurns: 'none' })
  } finally {
    clearTimeout(keepAlive)
  }
  assert.deepEqual(timingOut.emitResult, { outcome: 'cancelled', nextCalls: 0 })
  assert.ok(Date.now() - started >= 900, 'timeout should wait for approvalTimeoutSeconds')
  const recent = (await timingOut.api.approvals({})).recent[0]
  assert.equal(recent.decision, 'cancelled')
  assert.match(recent.resolution, /no bridge decision within 1s/)
})

test('pending approvals and worker permission survive registry reload as reconciled data', async (t) => {
  const h = await host(t, {
    promptImpl: async ({ sessionId, emit }) => {
      h.emitResult = await emit({ agent: { id: sessionId, session: { id: sessionId } }, toolName: 'bash' })
      return { accepted: true }
    },
  })
  const spawning = h.api.spawn({ taskName: 'one', message: 'x', forkTurns: 'none' })
  await until(() => h.state.pendingApprovals.size === 1)
  const [request] = (await h.api.approvals({})).pending
  const saved = { workers: new Map(), baseline: new Map(), readFloor: new Map(), dispatched: new Set() }
  await saveWorkers(h.settings, h.state)
  await loadWorkers(h.settings, saved)

  // A pending request cannot survive a restart: its tool call is gone.
  assert.equal(saved.pendingApprovals.size, 0)
  assert.equal(saved.approvalAudit.length, 1)
  assert.equal(saved.approvalAudit[0].id, request.id)
  assert.equal(saved.approvalAudit[0].outcome, 'cancelled')
  assert.equal(saved.approvalAudit[0].decision, 'cancelled')
  assert.match(saved.approvalAudit[0].resolution, /restarted before a decision/)
  assert.equal(saved.workers.get('one').createdByBridge, true)

  // Decide the original so its waiter does not stay parked for the test's lifetime.
  await h.api.decideApproval({ id: request.id, decision: 'allow-once' })
  await spawning
})

test('a recorded worker\'s permission is persisted and restored across reload', async (t) => {
  let currentPreset = 'workspace-write'
  const h = await host(t, {
    permissionPresets: {
      names: ['read-only', 'workspace-write', 'danger-full-access'],
      current: () => currentPreset,
      set: (_session, name) => { currentPreset = name },
    },
    promptImpl: async () => ({ accepted: true }),
  })
  await h.api.spawn({ taskName: 'one', message: 'x', forkTurns: 'none', permission: 'danger-full-access' })
  assert.equal(h.state.workers.get('one').permission, 'danger-full-access')
  await saveWorkers(h.settings, h.state)
  const restored = { workers: new Map(), baseline: new Map(), readFloor: new Map(), dispatched: new Set() }
  await loadWorkers(h.settings, restored)
  assert.equal(restored.workers.get('one').permission, 'danger-full-access')
  assert.equal(restored.workers.get('one').createdByBridge, true)
})
