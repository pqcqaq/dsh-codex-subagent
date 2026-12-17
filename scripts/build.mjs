#!/usr/bin/env node
/** Deterministic TypeScript build plus static assets needed by the installed DSH bundle. */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
if (process.argv.includes('--clean-only')) {
  await rm(dist, { recursive: true, force: true })
  process.exit(0)
}
await rm(dist, { recursive: true, force: true })
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
const built = spawnSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.json')], {
  cwd: root, stdio: 'inherit', env: process.env,
})
if (built.status !== 0) process.exit(built.status ?? 1)
await mkdir(dist, { recursive: true })
// DSH loads the client entry as a classic script (window.__ModuleLoader__),
// while NodeNext marks every emitted file as an ES module. Remove only the
// compiler's trailing module marker so the bundle stays directly runnable.
const clientPath = join(dist, 'client.js')
let clientBundle = await readFile(clientPath, 'utf8')
clientBundle = clientBundle
  .replace(/\n\/\/# sourceMappingURL=client\.js\.map\s*$/u, '\n')
  .replace(/\nexport \{\};\s*$/u, '\n')
await writeFile(clientPath, clientBundle)
for (const dir of ['panel', 'locale']) {
  await cp(join(root, dir), join(dist, dir), { recursive: true })
}
for (const name of ['cordis.patch.yml', 'icon.svg', 'README.md', 'README.zh-CN.md', 'INSTALL.md', 'INSTALL.zh-CN.md', 'ORCHESTRATION.md', 'LICENSE', 'package.json']) {
  await cp(join(root, name), join(dist, name))
}
// `dist/` is also a self-contained DSH bundle copied straight into a profile's
// node_modules. Keep its runtime identity (the unscoped plugin/package name)
// separate from the scoped npm distribution name, and rewrite its entry points
// to be relative to that installed root; the repository's root package.json
// keeps the ./dist/... paths used by npm.
const payload = JSON.parse(await readFile(join(dist, 'package.json'), 'utf8'))
payload.name = 'dsh-codex-subagent'
const local = value => typeof value === 'string' ? value.replace(/^\.\/dist\//, './') : value
payload.main = local(payload.main)
payload.types = local(payload.types)
payload.bin = Object.fromEntries(Object.entries(payload.bin ?? {}).map(([key, value]) => [key, local(value)]))
for (const [key, value] of Object.entries(payload.exports ?? {})) {
  payload.exports[key] = typeof value === 'string'
    ? local(value)
    : Object.fromEntries(Object.entries(value).map(([condition, target]) => [condition, local(target)]))
}
delete payload.scripts?.prepack
await writeFile(join(dist, 'package.json'), `${JSON.stringify(payload, null, 2)}\n`)
await cp(join(root, 'skills'), join(dist, 'skills'), { recursive: true })
console.log(`Built TypeScript bridge into ${dist}`)
