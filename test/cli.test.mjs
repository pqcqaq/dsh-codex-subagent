// CLI installer lifecycle tests: isolated temporary DSH/Codex homes only.
// Covers the `install -> status -> doctor -> uninstall` flow, legacy bridge
// migration, unrelated hook/MCP/cordis preservation and `uninstall --force`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  install,
  getStatus,
  doctor,
  uninstall,
  upsertCordisRow,
  removeCordisRow,
  readCordisRow,
  hookGroup,
  quoteHookArg,
  mergeHooksJson,
} from '../dist/src/install.js'

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-cli-'))
  const dshHome = join(root, 'dsh')
  const profileDir = join(dshHome, 'profiles', 'desktop')
  const codexHome = join(root, 'codex')
  const stateDir = join(root, 'state')
  await mkdir(profileDir, { recursive: true })
  await mkdir(codexHome, { recursive: true })

  // A representative existing profile: one unrelated cordis row, package and bundle.
  await writeFile(
    join(profileDir, 'package.json'),
    JSON.stringify(
      {
        name: 'fixture-profile',
        private: true,
        dependencies: { 'other-pkg': '1.0.0', 'dsh-subagent-bridge': '0.9.0' },
        dsh: { profile: { bundles: ['other-bundle', 'dsh-subagent-bridge'] } },
      },
      null,
      2,
    ) + '\n',
  )
  await writeFile(
    join(profileDir, 'cordis.patch.yml'),
    "# user comment kept\n- id: 'ui-chat'\n  name: '@deepseek-ai/dsh-client-ui-chat'\n- id: 'subagent-bridge'\n  name: 'dsh-subagent-bridge'\n  config:\n    port: 43123\n",
  )
  await writeFile(
    join(codexHome, 'config.toml'),
    'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-mcp"\nargs = []\n\n[mcp_servers.dsh-bridge]\nurl = "http://127.0.0.1:43123/mcp/legacy-token"\n',
  )
  return { root, dshHome, profileDir, codexHome, stateDir }
}

test('cordis.patch.yml: upsert/remove our block row and keep unrelated YAML', () => {
  const input = (port) => ({
    name: 'dsh-codex-subagent',
    port,
    dashboard: true,
    endpointFile: '/state/endpoint.json',
    workersFile: '/state/workers.json',
  })
  const base = "# header\n- id: 'ui-chat'\n  name: '@deepseek-ai/dsh-client-ui-chat'\n"
  const added = upsertCordisRow(base, input(43123))
  assert.match(added, /ui-chat/)
  assert.match(added, /name: 'dsh-codex-subagent'/)
  const row = readCordisRow(added)
  assert.equal(row.id, 'codex-subagent')
  assert.equal(row.name, 'dsh-codex-subagent')
  assert.equal(row.port, 43123)
  assert.equal(row.endpointFile, '/state/endpoint.json')
  assert.equal(row.workersFile, '/state/workers.json')
  // installing twice with a new port replaces our row rather than duplicating it
  const again = upsertCordisRow(added, input(43124))
  assert.equal(again.match(/name: 'dsh-codex-subagent'/g).length, 1)
  assert.match(again, /port: 43124/)
  const removed = removeCordisRow(again, 'codex-subagent')
  assert.equal(removed.removed, true)
  assert.match(removed.text, /ui-chat/)
  assert.doesNotMatch(removed.text, /dsh-codex-subagent/)
  // an empty flow-style list is replaced cleanly, never appended after `[]`
  const empty = upsertCordisRow('[ ]\n', input(43125))
  assert.doesNotMatch(empty, /\[\s*\]/)
  assert.match(empty, /id: ['"]?codex-subagent['"]?/)
})

test('hooks merge: legacy PostToolUse bridge entry is replaced, unrelated groups survive', () => {
  const codexHome = join(tmpdir(), 'dsh-codex-hooks-unit')
  const hooksDir = join(codexHome, 'dsh-codex-subagent')
  const legacyDir = join(codexHome, 'dsh-subagent-bridge')
  const hash = 'a'.repeat(64)
  const legacyCmd = `"C:\\fake\\node.exe" ${quoteHookArg(join(legacyDir, `bridge-${hash}.mjs`))} --dsh-bridge-hook-v1`
  const ownCmd = `"C:\\fake\\node.exe" ${quoteHookArg(join(hooksDir, 'bridge-bbb.mjs'))} --dsh-bridge-hook-v1`
  const raw = JSON.stringify(
    {
      hooks: {
        PostToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: legacyCmd, timeout: 30 }] }],
        PreToolUse: [{ matcher: 'other', hooks: [{ type: 'command', command: 'echo other' }] }],
      },
    },
    null,
    2,
  )
  const merged = mergeHooksJson(raw, hooksDir, ownCmd)
  const data = JSON.parse(merged.text)
  assert.equal(data.hooks.PostToolUse, undefined, 'stale legacy PostToolUse event should be removed')
  assert.equal(merged.removed.filter((h) => h.kind === 'runtime').length, 1)
  const own = hookGroup('PreToolUse', ownCmd)
  assert.ok(data.hooks.PreToolUse.some((g) => JSON.stringify(g) === JSON.stringify(own)))
  assert.ok(data.hooks.PreToolUse.some((g) => g.matcher === 'other' && g.hooks[0].command === 'echo other'))
  assert.ok(data.hooks.UserPromptSubmit.some((g) => JSON.stringify(g) === JSON.stringify(hookGroup('UserPromptSubmit', ownCmd))))
})

test('install -> status -> doctor -> uninstall retires a legacy bridge and keeps unrelated config', { timeout: 60000 }, async () => {
  const fx = await makeFixture()
  try {
    const hash = 'b'.repeat(64)
    const legacyDir = join(fx.codexHome, 'dsh-subagent-bridge')
    await mkdir(legacyDir, { recursive: true })
    const legacyRuntime = join(legacyDir, `bridge-${hash}.mjs`)
    await writeFile(legacyRuntime, '// old bridge runtime\n')
    await writeFile(join(legacyDir, 'dsh-bridge-hook.cmd'), '@echo off\r\n')
    const legacyCmd = `"C:\\fake\\node.exe" ${quoteHookArg(legacyRuntime)} --dsh-bridge-hook-v1`
    await writeFile(
      join(fx.codexHome, 'hooks.json'),
      JSON.stringify(
        {
          hooks: {
            PostToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: legacyCmd, timeout: 30 }] }],
            PreToolUse: [{ matcher: 'other', hooks: [{ type: 'command', command: 'echo other' }] }],
          },
        },
        null,
        2,
      ),
    )

    const port = await freePort()
    const scope = { dshHome: fx.dshHome, codexHome: fx.codexHome, stateDir: fx.stateDir }
    const report = await install({ ...scope, port, replace: true })
    assert.equal(report.ok, true)
    assert.equal(report.port, port)
    assert.equal(report.payloadCopied, true)
    assert.equal(report.mcpRegistered, true)
    assert.equal(report.hooksChanged, true)
    assert.equal(report.replacedLegacy, true)
    assert.ok(existsSync(join(fx.dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-codex-subagent', 'package.json')))

    // unrelated config survives install
    const profile = JSON.parse(await readFile(join(fx.profileDir, 'package.json'), 'utf8'))
    assert.ok(profile.dependencies['dsh-codex-subagent'])
    assert.equal(profile.dependencies['other-pkg'], '1.0.0')
    assert.equal(profile.dependencies['dsh-subagent-bridge'], undefined)
    assert.ok(profile.dsh.profile.bundles.includes('dsh-codex-subagent'))
    assert.ok(profile.dsh.profile.bundles.includes('other-bundle'))
    assert.ok(!profile.dsh.profile.bundles.includes('dsh-subagent-bridge'))
    const cordis = await readFile(join(fx.profileDir, 'cordis.patch.yml'), 'utf8')
    assert.match(cordis, /# user comment kept/)
    assert.match(cordis, /ui-chat/)
    assert.match(cordis, /name: 'dsh-codex-subagent'/)
    assert.doesNotMatch(cordis, /subagent-bridge/)
    const toml = await readFile(join(fx.codexHome, 'config.toml'), 'utf8')
    assert.match(toml, /model = "gpt-5"/)
    assert.match(toml, /\[mcp_servers\.other\]/)
    assert.doesNotMatch(toml, /\[mcp_servers\.dsh-bridge\]/)
    assert.match(toml, /\[mcp_servers\.dsh-codex-subagent\]/)

    // old PostToolUse group gone, our two events installed, unrelated hook group kept
    const hooks = JSON.parse(await readFile(join(fx.codexHome, 'hooks.json'), 'utf8'))
    assert.equal(hooks.hooks.PostToolUse, undefined)
    assert.equal(hooks.hooks.PreToolUse.length, 2)
    assert.ok(hooks.hooks.PreToolUse.some((g) => g.matcher === 'other' && g.hooks[0].command === 'echo other'))
    assert.equal(hooks.hooks.UserPromptSubmit.length, 1)
    const hookDir = join(fx.codexHome, 'dsh-codex-subagent')
    const ownPre = hooks.hooks.PreToolUse.find((g) => g.hooks[0].command.includes('dsh-codex-subagent'))
    assert.ok(ownPre, 'our PreToolUse group exists')
    const runtimePath = ownPre.hooks[0].command.match(/bridge-[a-f0-9]{64}\.mjs/)[0]
    assert.ok(existsSync(join(hookDir, runtimePath)))
    // legacy files are preserved as user data, just no longer registered
    assert.ok(existsSync(legacyRuntime))
    assert.ok(existsSync(join(legacyDir, 'dsh-bridge-hook.cmd')))

    // status reports the installed, migrated state (endpoint is not started here)
    const st = await getStatus(scope)
    assert.equal(st.installed, true)
    assert.equal(st.version, report.version)
    assert.equal(st.hooks.active, true)
    assert.equal(st.mcp.configured, true)
    assert.equal(st.legacy.found, false)

    // doctor fails only endpoint-live (nothing listening); hooks must pass
    const doc = await doctor(scope)
    const hooksCheck = doc.checks.find((c) => c.name === 'hooks')
    assert.equal(hooksCheck.ok, true)
    assert.equal(doc.ok, true)
    assert.ok(doc.checks.some((c) => c.name === 'endpoint-live' && c.ok === 'warn'))

    // keep a worker registry around to verify uninstall never deletes history
    await mkdir(fx.stateDir, { recursive: true })
    await writeFile(join(fx.stateDir, 'workers.json'), JSON.stringify({ version: 1, workers: [], preferences: { mode: 'auto' } }))

    const removed = await uninstall({ ...scope, force: true })
    assert.equal(removed.removed, true)
    assert.equal(removed.payloadRemoved, true)
    assert.equal(removed.profileDependencyRemoved, true)
    assert.equal(removed.bundleEntryRemoved, true)
    assert.equal(removed.cordisRowRemoved, true)
    assert.equal(removed.mcpRemoved, true)
    assert.equal(removed.hooksRemoved, 2)
    assert.equal(removed.endpointRemoved, true)
    assert.equal(existsSync(join(fx.dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-codex-subagent')), false)

    const p2 = JSON.parse(await readFile(join(fx.profileDir, 'package.json'), 'utf8'))
    assert.equal(p2.dependencies['dsh-codex-subagent'], undefined)
    assert.equal(p2.dependencies['other-pkg'], '1.0.0')
    assert.deepEqual(p2.dsh.profile.bundles, ['other-bundle'])
    const c2 = await readFile(join(fx.profileDir, 'cordis.patch.yml'), 'utf8')
    assert.match(c2, /# user comment kept/)
    assert.match(c2, /ui-chat/)
    assert.doesNotMatch(c2, /dsh-codex-subagent/)
    const t2 = await readFile(join(fx.codexHome, 'config.toml'), 'utf8')
    assert.match(t2, /\[mcp_servers\.other\]/)
    assert.doesNotMatch(t2, /\[mcp_servers\.dsh-codex-subagent\]/)
    const h2 = JSON.parse(await readFile(join(fx.codexHome, 'hooks.json'), 'utf8'))
    assert.equal(h2.hooks.PostToolUse, undefined)
    assert.equal(h2.hooks.PreToolUse.length, 1)
    assert.equal(h2.hooks.PreToolUse[0].matcher, 'other')
    assert.equal(h2.hooks.UserPromptSubmit, undefined)
    assert.ok(existsSync(legacyRuntime), 'legacy folder is user data and stays on disk')
    assert.ok(existsSync(join(fx.stateDir, 'workers.json')))
    assert.ok(removed.backupDir && existsSync(removed.backupDir), 'uninstall keeps a backup')
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})
