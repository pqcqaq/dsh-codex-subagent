// Builds the npm tarball without rewriting or copying the checkout. `npm test` and
// `npm run pack:release` build first; --ignore-scripts avoids building twice.
import { execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const output = resolve('output')
await mkdir(output, { recursive: true })
const raw = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', [
  'pack', '--ignore-scripts', '--json', '--pack-destination', output,
], { cwd: process.cwd(), encoding: 'utf8', shell: process.platform === 'win32' })
const archive = JSON.parse(raw)[0]
if (!archive?.filename || !archive.files?.some(file => file.path === 'dist/index.js')) {
  throw new Error('Release file list is incomplete')
}
console.log(JSON.stringify(archive, null, 2))
