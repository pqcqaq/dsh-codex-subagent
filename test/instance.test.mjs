import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(process.env.BRIDGE_PACKAGE ?? 'dist')
const plugin = await import(pathToFileURL(join(root, 'index.js')))
const { apply } = plugin
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

async function fixture(t) {
  const dir = await mkdtemp(join(process.cwd(), '.bridge-instance-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const port = async () => {
    const socket = createServer()
    await new Promise(done => socket.listen(0, '127.0.0.1', done))
    const port = socket.address().port
    await new Promise(done => socket.close(done))
    return port
  }
  const options = { dashboard: true, port: await port(), endpointFile: join(dir, 'endpoint.json'), workersFile: join(dir, 'workers.json') }
  function start(extra = {}) {
    const registered = []
    let complete
    const stops = []
    const ready = new Promise(resolve => { complete = resolve })
    const ctx = {
      logger: { info: () => complete('online'), warn: msg => complete(msg) },
      on: key => registered.push(key),
      inject: ([name], fn) => {
        registered.push(name)
        if (name === 'connection') fn({ effect: setup => setup(), connection: { fetch: { register: r => registered.push(r) } } })
      },
      /* DSH runs every registered effect disposer. Keep them all: the plugin
       * installs the approval waterfall as a second effect once online. */
      effect: setup => { const dispose = setup(); if (typeof dispose === 'function') stops.push(dispose) },
      get: () => undefined,
    }
    apply(ctx, { ...options, ...extra })
    let closed
    const close = () => closed ??= (async () => { for (const dispose of stops.reverse()) await dispose() })()
    t.after(close)
    return { close, ready, registered }
  }
  return { start, options, port, dir }
}

async function check(endpoint) {
  const res = await fetch(endpoint.url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-03-26' } }) })
  assert.equal((await res.json()).result.serverInfo.version, manifest.version)
}

test('normal plugin entry, panel, exclusive files, failed port bind, reload and token retention', async t => {
  const { start, options, port, dir } = await fixture(t)
  for (const key of ['runCodex', 'runClaude', 'parseClaudeOutput', 'parseCodexOutput', 'enterChain', 'leaveChain'])
    assert.equal(key in plugin, false)
  const first = start()
  assert.equal(await first.ready, 'online')
  // The native settings route is always registered so it can re-enable a
  // disabled bridge. The legacy dashboard remains gated on a healthy start.
  assert.equal(first.registered[0], 'connection')
  assert.equal(first.registered[1].path, '/api/codex-subagent/settings')
  assert.deepEqual(first.registered.slice(2, 4), ['session/event', 'connection'])
  assert.equal(first.registered.includes('tools'), false)
  const html = await first.registered[4].fetch(new Request('http://dsh.internal/api/codex-subagent'))
  const page = await html.text()
  assert.match(page, /id="profile"/)
  assert.match(page, /id="installHooks"/)
  assert.doesNotMatch(page, /reverseSession|反向调度/)
  const assets = await first.registered[4].fetch(new Request('http://dsh.internal/api/codex-subagent?asset=app.js'))
  const app = await assets.text()
  assert.doesNotMatch(app, /reverseSession|bindReverseSettings/)
  const { Script } = await import('node:vm')
  new Script(app)
  const original = await readFile(options.endpointFile, 'utf8')
  const endpoint = JSON.parse(original)
  await check(endpoint)
  const otherPort = await port()
  const alias = join(dir, 'alias')
  await symlink(dir, alias, 'dir')
  const workers = JSON.stringify({ version: 1, workers: [], preferences: { mode: 'manual' } })
  await writeFile(options.workersFile, workers)
  for (const opts of [
    { port: otherPort },
    { port: otherPort, endpointFile: join(dir, 'unused'), workersFile: join(alias, 'workers.json') },
    { endpointFile: join(dir, 'unused'), workersFile: join(dir, 'other') },
  ]) {
    const conflict = start(opts)
    assert.match(await conflict.ready, /file in use|EADDRINUSE/)
    assert.equal(conflict.registered[0], 'connection')
    assert.equal(conflict.registered[1].path, '/api/codex-subagent/settings')
    assert.equal(conflict.registered.some(item => item?.path === '/api/codex-subagent'), false)
    await conflict.close()
    assert.ok(await readFile(options.endpointFile, 'utf8') === original)
    assert.ok(await readFile(options.workersFile, 'utf8') === workers)
    await check(endpoint)
  }
  await first.close()
  const second = start()
  assert.equal(await second.ready, 'online')
  await check(endpoint)
  await second.close()
  assert.deepEqual((await readdir(dir)).sort(), ['alias', 'endpoint.json', 'workers.json'])
})

test('disposal during startup and unreadable registries do not publish or overwrite files', async t => {
  const { start, dir, options } = await fixture(t)
  await start().close()
  assert.deepEqual(await readdir(dir), [])
  for (const content of ['{', '{"version":2,"workers":[]}']) {
    await writeFile(options.workersFile, content)
    const broken = start()
    assert.match(await broken.ready, /Cannot restore/)
    await broken.close()
    assert.deepEqual(await readdir(dir), ['workers.json'])
    assert.equal(await readFile(options.workersFile, 'utf8'), content)
  }
})
