import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const pkg = resolve('dist')
const { claimRuntime } = await import(`file:///${pkg.replaceAll('\\', '/')}/src/handoff.js`)
const { createBridgeState } = await import(`file:///${pkg.replaceAll('\\', '/')}/src/registry.js`)
const { attachQuestionAnswerer } = await import(`file:///${pkg.replaceAll('\\', '/')}/src/questions.js`)
const { installApprovals } = await import(`file:///${pkg.replaceAll('\\', '/')}/src/approvals.js`)
const { createApi } = await import(`file:///${pkg.replaceAll('\\', '/')}/src/api.js`)

const sid = 'session-live'
const settings = { endpointFile: '', workersFile: '', approvalTimeoutSeconds: 60, approvals: true }
function seed() {
  const state = createBridgeState({ reserved: new Map(), openQuestions: new Map(), questionAnswerers: new Map() })
  state.owned.add(sid)
  state.dispatched.add(sid)
  state.workers.set('live', { taskName: 'live', sessionId: sid, operationId: 'op-live', status: 'open', createdAt: 1, updatedAt: 2 })
  state.operations.set('op-live', { operationId: 'op-live', taskName: 'live', kind: 'task', mode: 'task', status: 'accepted', sessionId: sid, seqStart: 0, queued: false })
  return state
}

test('hot reload adopts the live state and a pending question survives on the original waiter', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.bridge-handoff-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cfg = { ...settings, endpointFile: join(dir, 'endpoint.json'), workersFile: join(dir, 'workers.json') }
  const first = claimRuntime(cfg, seed)
  const state = first.state
  const hooks = []
  const agent = {
    id: sid,
    ctx: {
      on(event, listener) {
        assert.equal(event, 'user-questions/request')
        hooks.unshift(listener)
        return () => hooks.splice(hooks.indexOf(listener), 1)
      },
    },
  }
  attachQuestionAnswerer(state, agent)
  assert.equal(hooks.length, 1)
  const asked = hooks[0]({ questions: [{ id: 'mode', question: '继续吗？', options: [{ label: 'A' }] }] }, () => Promise.reject(new Error('must not fall through')))
  assert.equal(state.openQuestions.size, 1)

  first.release(true)
  assert.notEqual(state.disposed, true, 'a hot-reload handoff must not dispose live state')
  assert.equal(state.openQuestions.size, 1)
  assert.equal(hooks.length, 1, 'the agent-scoped answerer must stay attached until retirement')

  const second = claimRuntime(cfg, () => { throw new Error('must adopt, not create new state') })
  assert.equal(second.adopted, true)
  assert.equal(second.state, state)
  const liveSession = { id: sid, seq: 0, snapshotEvents: () => [] }
  const newCtx = {
    logger: { info() {}, warn() {} },
    on: () => () => {},
    get(name) {
      if (name === 'sessions') return { get: (id) => id === sid ? liveSession : undefined }
      if (name === 'agents') return { get: () => ({ status: 'idle' }) }
      return undefined
    },
  }
  const api = createApi(newCtx, state, cfg)
  const result = await api.answer({ worker: 'live', answers: [{ id: 'mode', selected: ['A'] }] })
  assert.equal(result.answered, true)
  assert.deepEqual(await asked, { answers: [{ id: 'mode', selected: ['A'] }] })
  assert.equal(state.openQuestions.size, 0)
  assert.notEqual(state.disposed, true)
  second.release(false)
  assert.equal(state.disposed, true)
})

test('an approval listener can be detached during reload without cancelling its live tool call', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.bridge-handoff-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cfg = { ...settings, endpointFile: join(dir, 'endpoint.json'), workersFile: join(dir, 'workers.json') }
  const first = claimRuntime(cfg, seed)
  const state = first.state
  let oldApproval
  const oldCtx = {
    logger: { info() {}, warn() {} },
    on(event, listener) {
      if (event === 'approval/request') {
        oldApproval = listener
        return () => { oldApproval = undefined }
      }
      return () => {}
    },
    get: () => undefined,
  }
  installApprovals(oldCtx, state, cfg, () => true)
  const pending = oldApproval({ agent: { id: sid, session: { id: sid } }, toolName: 'pwsh', reason: 'run' }, () => Promise.resolve('unavailable'))
  assert.equal(state.pendingApprovals.size, 1)
  const id = [...state.pendingApprovals.keys()][0]
  state.approvalCleanup()
  assert.equal(state.pendingApprovals.size, 1, 'detaching the old listener must keep the live waiter')
  assert.equal(state.approvalRoutingInstalled, false)

  first.release(true)
  const second = claimRuntime(cfg, () => { throw new Error('must adopt live state') })
  assert.equal(second.state, state)
  const api = createApi({ logger: { info() {}, warn() {} }, on: () => () => {}, get: () => undefined }, state, cfg)
  const decided = await api.decideApproval({ id, decision: 'allow-once' })
  assert.equal(decided.decision, 'allow-once')
  assert.equal(await pending, 'allowed-once')
  second.release(false)
  assert.equal(state.disposed, true)
  assert.equal(state.pendingApprovals.size, 0)
})
