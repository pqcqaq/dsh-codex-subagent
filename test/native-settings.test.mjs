import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'

const root = resolve('dist')
const native = await import(pathToFileURL(resolve(root, 'src/native-settings.js')))
const plugin = await import(pathToFileURL(resolve(root, 'index.js')))

const raw = {
  enabled: true,
  dashboard: true,
  orchestrator: {
    mode: 'auto',
    planner: 'caller',
    executor: { pool: [{ model: 'acme/orion', reasoningEffort: 'high' }], fallback: [], strategy: 'round_robin' },
    routes: { review: ['acme/critic'] },
    concurrency: 4,
    maxRevisions: 2,
    compactTools: true,
  },
  currency: 'CNY',
  dailyBudget: 12,
}

function fixture(initial = raw) {
  let stored = structuredClone(initial)
  const edited = []
  const llm = {
    listProviders: async () => [
      { id: 'acme', name: 'Acme Cloud' },
      { id: 'offline', name: 'Offline provider' },
    ],
    listModels: async id => {
      if (id === 'offline') throw new Error('provider offline')
      return [
        { id: 'orion', name: 'Orion' },
        { id: 'critic', name: 'Critic' },
      ]
    },
    resolveModelInfo: async (provider, id) => ({
      reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
    }),
  }
  const workspaces = { list: () => [{ id: 'w1', path: 'C:/work/project', title: 'Project' }] }
  const ctx = {
    fiber: { entry: { options: { config: stored } } },
    get(name) {
      if (name === 'llm') return llm
      if (name === 'workspaceRegistry') return workspaces
      if (name === 'configEditor') return { edit: editorEdit }
      return undefined
    },
  }
  async function editorEdit(entry, change) {
    assert.equal(entry, ctx.fiber.entry)
    const next = await change(stored, {})
    edited.push(next)
    stored = next
    ctx.fiber.entry.options.config = next
    return { changed: true }
  }
  return { ctx, edited, get stored() { return stored } }
}

test('snapshot exposes live providers, models, efforts, workspaces and canonical settings', async () => {
  const h = fixture()
  const route = native.nativeSettingsRoute(h.ctx)
  assert.equal(route.path, '/api/codex-subagent/settings')
  const response = await route.fetch(new Request('http://dsh.internal/api/codex-subagent/settings'))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control'), /no-store/)
  const snap = await response.json()
  assert.equal(snap.ok, true)
  assert.deepEqual(snap.catalog.providers, [{ id: 'acme', name: 'Acme Cloud' }, { id: 'offline', name: 'Offline provider' }])
  assert.deepEqual(snap.catalog.models.map(m => m.key), ['acme/orion', 'acme/critic'])
  assert.deepEqual(snap.catalog.models[0].efforts.map(e => e.id), ['low', 'high'])
  assert.equal(snap.catalog.models[0].defaultEffort, 'high')
  assert.equal(snap.catalog.warnings.length, 1)
  assert.deepEqual(snap.catalog.workspaces, [{ id: 'w1', path: 'C:/work/project', title: 'Project' }])
  assert.equal(snap.preferences.executor.pool[0].reasoningEffort, 'high')
  assert.equal(snap.preferences.routes.review.pool[0].model, 'acme/critic')
  assert.equal(snap.preferences.concurrency, 4)
  assert.equal(snap.budget.currency, 'CNY')
  assert.equal(snap.effective.dashboard, true)
})

test('settings route is same-origin only and persists through configEditor with optimistic revision', async () => {
  const h = fixture()
  const route = native.nativeSettingsRoute(h.ctx)
  assert.equal((await route.fetch(new Request('http://dsh.internal/api/codex-subagent/settings', { method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } }))).status, 403)
  const snap = await (await route.fetch(new Request('http://dsh.internal/api/codex-subagent/settings'))).json()
  const payload = {
    revision: snap.revision,
    changes: {
      dashboard: false,
      approvals: false,
      orchestrator: {
        mode: 'manual',
        planner: 'caller',
        executor: { pool: [{ model: 'acme/critic', reasoningEffort: 'low' }], fallback: [], strategy: 'random' },
        routes: {},
        concurrency: 8,
        maxRevisions: 0,
        independentReview: true,
        escalate: false,
        compactTools: false,
      },
      currency: 'USD',
      dailyBudget: null,
      port: 49888,
    },
  }
  const response = await route.fetch(new Request('http://dsh.internal/api/codex-subagent/settings', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://dsh.internal', host: 'dsh.internal' }, body: JSON.stringify(payload) }))
  assert.equal(response.status, 200)
  assert.equal(h.edited.length, 1)
  assert.equal(h.stored.dashboard, false)
  assert.equal(h.stored.approvals, false)
  assert.equal(h.stored.orchestrator.planner, 'caller')
  assert.equal(h.stored.orchestrator.compactTools, false)
  assert.equal(h.stored.orchestrator.independentReview, true)
  assert.deepEqual(h.stored.orchestrator.routes, {})
  assert.equal(h.stored.orchestrator.routes.review, undefined)
  assert.equal(h.stored.currency, 'USD')
  assert.equal(h.stored.dailyBudget, null)
  assert.equal(h.stored.port, 49888)
  // The stale snapshot can no longer overwrite the edited profile entry.
  const stale = await route.fetch(new Request('http://dsh.internal/api/codex-subagent/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...payload, changes: { dashboard: true } }) }))
  assert.equal(stale.status, 400)
  assert.match((await stale.json()).error, /已在别处更新/)
  // Cross-origin writes are rejected before touching configEditor.
  const cross = await route.fetch(new Request('http://dsh.internal/api/codex-subagent/settings', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://attacker.invalid', host: 'dsh.internal', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify(payload) }))
  assert.equal(cross.status, 403)
  assert.equal(h.edited.length, 1)
})

test('invalid models, invalid numbers and unknown fields are rejected without writing', async () => {
  const h = fixture()
  const base = { revision: JSON.stringify(h.stored) }
  for (const changes of [
    { currency: 'usd' },
    { dailyBudget: -1 },
    { port: 70000 },
    { orchestrator: { mode: 'auto', planner: 'caller', executor: { pool: [], fallback: [] }, routes: {} } },
    { secret: 'value' },
  ]) {
    await assert.rejects(() => native.saveNativeSettings(h.ctx, { ...base, changes }))
  }
  assert.equal(h.edited.length, 0)
  // A deliberately disabled bridge can still be saved without an executor.
  await native.saveNativeSettings(h.ctx, { revision: base.revision, changes: { enabled: false, orchestrator: { mode: 'off', planner: 'caller', routes: {} } } })
  assert.equal(h.stored.enabled, false)
  assert.equal(h.stored.orchestrator.executor, undefined)
})

test('native settings route remains registered when bridge is disabled', async () => {
  const registered = []
  const ctx = {
    inject(names, callback) {
      assert.deepEqual([...names], ['connection'])
      callback({ effect: setup => setup(), connection: { fetch: { register(route) { registered.push(route) } } } })
    },
  }
  plugin.apply(ctx, { enabled: false })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].path, '/api/codex-subagent/settings')
})

test('client bundle registers a native settings section and exposes visible hints', async () => {
  let definition
  const sandbox = { window: { __ModuleLoader__: { load(value) { definition = value } } }, document: {}, navigator: {} }
  vm.runInNewContext(await readFile(resolve(root, 'client.js'), 'utf8'), sandbox)
  assert.equal(definition.id, 'dsh-codex-subagent')
  const react = {}
  const exported = definition.factory(name => { assert.equal(name, 'react'); return react })
  assert.deepEqual(Array.from(exported.inject), ['slots'])
  const registrations = []
  exported.apply({
    slots: {
      inject(name, callback) { registrations.push({ type: 'inject', name }); callback() },
      register(options, component) { registrations.push({ type: 'register', options, component }); return () => {} },
    },
  })
  const section = registrations.find(x => x.type === 'register' && x.options.name === 'settings.section')
  assert.ok(section)
  assert.equal(section.options.id, 'codex-subagent')
  assert.equal(typeof section.options.label, 'function')
  assert.equal(typeof section.component, 'function')
  assert.ok(registrations.some(x => x.type === 'register' && x.options.name === 'conversation.input.right'))
})

test('legacy panel model picker uses catalog-backed selects and effort options', async () => {
  const source = await readFile('panel/app.js', 'utf8')
  assert.match(source, /modelCatalog = await call\('models'\)/)
  assert.match(source, /const input = el\('select'\)/)
  assert.match(source, /for \(const e of model\?\.efforts/)
  assert.doesNotMatch(source, /input\.setAttribute\('list', 'models'\)/)
})
