// Keep release module identities distinct when the host reloads only the
// package entry in a long-running process. Do not modify the checkout.
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const output = resolve('output')
await mkdir(output, { recursive: true })
const stage = await mkdtemp(join(output, 'pack-'))
const pack = (cwd, ...args) => JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', ...args], { cwd }))[0]
try {
  const { files, version } = pack(process.cwd(), '--dry-run')
  const internal = 'src-' + version
  for (const { path } of files) {
    const target = join(stage, path.replace(/^src\//, internal + '/'))
    await mkdir(dirname(target), { recursive: true })
    if (path === 'index.js') {
      const source = await readFile(path, 'utf8')
      await writeFile(target, source.replaceAll("'./src/", "'./" + internal + "/"))
    } else if (path === 'ORCHESTRATION.md') {
      const guide = await readFile(path, 'utf8')
      await writeFile(target, guide.replaceAll('](src/', '](' + internal + '/'))
    } else if (path === 'package.json') {
      const manifest = JSON.parse(await readFile(path, 'utf8'))
      manifest.files = manifest.files.map(pattern => pattern.replace(/^src\//, internal + '/'))
      await writeFile(target, JSON.stringify(manifest, null, 2) + '\n')
    } else await copyFile(path, target)
  }
  const archive = pack(stage, '--pack-destination', output)
  if (archive.files.length !== files.length) throw new Error('Release file list is incomplete')
  console.log(JSON.stringify(archive, null, 2))
} finally {
  await rm(stage, { recursive: true, force: true })
}
