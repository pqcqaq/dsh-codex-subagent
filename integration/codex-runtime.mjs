// Opt-in check against the installed CLI. No model request or trust change.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { resolveSettings } from '../src/settings.js'
import { codexHooks } from '../src/codex-hooks.js'

async function listHooks(home) {
  const child = spawn('codex', ['app-server', '--stdio'], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, LANG: 'en_US.UTF-8' },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  const timer = setTimeout(() => child.kill(), 15000)
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n')
  const lines = createInterface({ input: child.stdout })
  try {
    send({
      method: 'initialize',
      id: 0,
      params: {
        clientInfo: { name: 'dsh_validation', title: 'DSH', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      },
    })
    for await (const line of lines) {
      const m = JSON.parse(line)
      if (m.id === 0) {
        assert.ok(!m.error, m.error?.message)
        send({ method: 'initialized', params: {} })
        send({ method: 'hooks/list', id: 1, params: { cwds: [home] } })
      }
      if (m.id === 1) {
        assert.ok(!m.error, m.error?.message)
        const reply = m.result.data[0]
        assert.deepEqual(reply.errors, [])
        return reply.hooks.filter((h) => h.source === 'user')
      }
    }
    throw new Error('No Codex hooks/list response')
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    child.kill()
    await done
  }
}

test('Codex app-server discovers both hooks in an isolated home without approving trust', async (t) => {
  const home = await mkdtemp(join(process.cwd(), '.hook-validation-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const hooks = codexHooks(
    resolveSettings({ workersFile: join(home, 'workers.json'), endpointFile: join(home, 'endpoint.json') }),
    {},
    home,
  )
  await hooks('install')
  const entries = await listHooks(home)
  assert.deepEqual(entries.map((h) => h.eventName).sort(), ['preToolUse', 'userPromptSubmit'])
  assert.ok(entries.every((h) => h.enabled && h.trustStatus === 'untrusted'))
  await hooks('remove')
  assert.deepEqual(await listHooks(home), [])
})
