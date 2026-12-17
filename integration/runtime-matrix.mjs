// Opt-in integration tests. Keep the two host dependency trees separate
// and out of the plugin package. No user profile or model account is used.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

for (const version of ['0.2.1-rc.5', '0.3.0-rc.1', '0.3.0-rc.2']) {
  const legacy = version.startsWith('0.2.')
  const modules = ['agent', 'session', 'llm', 'scope', ...(legacy ? [] : ['error', 'session-store', 'session-data'])]
  execFileSync(
    'npm',
    [
      'install',
      '--prefix',
      join('node_modules', 'dsh-' + version),
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--legacy-peer-deps',
      '--no-save',
      '--package-lock=false',
      ...modules.map((name) => '@deepseek-ai/dsh-' + name + '@' + version),
      '@deepseek-ai/cordis@' + (legacy ? '~4.0.5' : '~4.2.0'),
    ],
    { stdio: 'inherit' },
  )
  execFileSync(process.execPath, ['--test', 'integration/dsh-runtime.mjs'], {
    stdio: 'inherit',
    env: { ...process.env, DSH_VERSION: version },
  })
}
