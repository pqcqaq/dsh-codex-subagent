// After test:compat and pack:release, pass the previous version as argv[2].
// Install only tarballs from output/ into an isolated, disposable npm prefix.
import { createServer } from 'node:net'
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Context } from '../node_modules/dsh-0.3.0-rc.2/node_modules/@deepseek-ai/cordis/lib/index.js'
const previous = process.argv[2]
assert.match(previous ?? '', /^\d+\.\d+\.\d+[a-z0-9.-]*$/i, 'Pass an earlier version, e.g. 1.0.0-rc.5')
const current = JSON.parse(await readFile('package.json', 'utf8')).version
const home = await mkdtemp(join(process.cwd(), 'output/upgrade-'))
const file = name => join(home, name)
const server = createServer()
await new Promise(done => server.listen(0, '127.0.0.1', done))
const port = server.address().port
await new Promise(done => server.close(done))
const config = { port, workersFile: file('workers.json'), endpointFile: file('endpoint.json'), dashboard: true }
// Version 0.24 stores receipts without recording who created the live session.
const saved = { taskName: 'legacy', sessionId: 'session-old', status: 'open', createdAt: Date.now(), updatedAt: Date.now(), outcome: { completed: 'saved answer' } }
const npm = (...args) => execFileSync('npm', [...args,'--prefix', home, '--cache', resolve('node_modules/.npm-cache'), '--offline','--ignore-scripts','--no-audit','--no-fund','--package-lock=false'], { stdio: 'pipe' })
await writeFile(file('package.json'), '{"name":"bridge-upgrade-trial","private":true}')
let url
try {
  await writeFile(config.workersFile, JSON.stringify({ version: 1, workers: [saved], baselines: { [saved.sessionId]: 7 } }))
  for (const version of [previous, current, current, previous]) {
    npm('install', resolve('output/dsh-subagent-bridge-' + version + '.tgz'))
    const root = file('node_modules/dsh-subagent-bridge')
    const manifest = JSON.parse(await readFile(join(root,'package.json')))
    assert.equal(manifest.version, version)
    const ctx = new Context()
    let route
    ctx.provide('connection', { fetch: { register: value => { route = value; return () => { route = undefined } } } })
    // Simulate a loader that evicts only the plugin entrypoint.
    const runtime = await import(pathToFileURL(join(root, 'index.js')) + '?' + version + Math.random())
    const fiber = ctx.plugin(runtime, config)
    try {
      let response
      for (let i=0;i<150 && !response;i++) {
        await delay(20)
        const endpoint = await readFile(config.endpointFile,'utf8').then(JSON.parse).catch(()=>null)
        if (!endpoint?.url) continue
        url ??= endpoint.url
        assert.ok(url === endpoint.url,'endpoint token changed')
        response = await fetch(url,{ method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({jsonrpc:'2.0',method:'initialize',id:1,params:{protocolVersion:'2025-03-26'}}) }).catch(()=>null)
      }
      assert.ok(response, 'plugin failed to start')
      const versionLoaded = (await response.json()).result.serverInfo.version
      assert.equal(versionLoaded, version)
      assert.equal(route?.path, manifest.dsh?.client ? '/api/subagent-bridge' : undefined)
      if (version === current) {
        const call = async (name, args) => {
          const reply = await fetch(url, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 2, params: { name, arguments: args } }),
          })
          return (await reply.json()).result
        }
        const receipt = await call('dsh_wait', { targets: [saved.taskName], timeoutMs: 1000 })
        assert.ok(!receipt.isError, receipt.content[0].text)
        assert.deepEqual(JSON.parse(receipt.content[0].text).status.legacy, saved.outcome)
        const live = await call('dsh_read_result', { sessionId: saved.sessionId, sinceSeq: 7, waitSeconds: 0 })
        assert.equal(live.isError, true)
        assert.match(live.content[0].text, /has not dispatched/)
        console.log(versionLoaded, 'saved receipt retained, live session access refused')
      }
      console.log(versionLoaded, 'handshake verified, token retained, panel', route ? 'registered' : 'absent')
    } finally {
      await fiber.dispose()
      while (fiber.inertia) await fiber.inertia
      await delay(50)
    }
    assert.equal(route, undefined)
    assert.equal(await fetch(url).then(()=>true,()=>false), false)
  }
  npm('uninstall', 'dsh-subagent-bridge')
  await assert.rejects(readFile(file('node_modules/dsh-subagent-bridge/package.json')), /ENOENT/)
  console.log('uninstall OK')
} finally {
  await rm(home, { recursive:true, force:true })
}
