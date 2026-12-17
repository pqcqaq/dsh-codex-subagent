// @ts-nocheck
// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
// Keep the runner and exit status only. Commands and output can include secrets.
const runners =
  /^(?:(?:npm|yarn|pnpm|bun) (?:run )?(?:test|lint|typecheck|check|build)(?::[a-zA-Z0-9_-]+)?|node --test|go test|cargo test|(?:python3? -m )?(?:pytest|unittest)|(?:npx )?(?:jest|vitest|playwright test)|make (?:test|check)|dotnet test|mvn test)(?=\s|$)/

export function observeCheck(calls, event) {
  const data = event.data
  if (event.type === 'tool/call' && data?.name === 'bash' && data.callId) {
    let args = data.arguments
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args)
      } catch {
        return
      }
    }
    const command = args?.command?.trim?.()
    if (!command || args.run_in_background || /[;&|\n\`$<>]/.test(command)) return
    const runner = command.match(runners)?.[0]
    if (runner) {
      // Keep the command in an ephemeral comparison key only. A different
      // command with the same runner must not mask a failing suite.
      const check = { runner: runner.split(':')[0], status: 'unknown', source: 'bash' }
      Object.defineProperty(check, 'command', { value: command })
      calls.set(data.callId, check)
    }
  }
  if (event.type !== 'tool/result') return
  const message = data?.message
  const check = calls.get(message?.toolCallId ?? data?.callId)
  if (!check) return
  const last = message?.content?.at?.(-1)?.text?.trim?.() ?? ''
  if (check.runner === 'node --test') {
    const counts = {}
    for (const match of last.matchAll(/^(?:#|ℹ) (tests|pass|fail|skipped|cancelled|todo) (\d+)\s*$/gm))
      counts[match[1]] = Number(match[2])
    if (Number.isSafeInteger(counts.tests) && Number.isSafeInteger(counts.pass) && Number.isSafeInteger(counts.fail))
      check.counts = counts
  }
  const exit = data.meta?.exitCode ?? data.exitCode ?? last.match(/\[exit code: (\d+)\]$/)?.[1]
  if (exit != null && Number.isInteger(Number(exit))) check.exitCode = Number(exit)
  if (message?.isError || data.error || check.counts?.fail || check.counts?.cancelled || /\[(?:killed by signal:|timed out after|stopped:)/.test(last))
    check.status = 'failed'
  else if (check.exitCode != null) check.status = check.exitCode === 0 ? 'passed' : 'failed'
  // DSH foreground bash appends a marker only for a nonzero exit or interruption.
  else if (
    last &&
    !/\[(?:still running|background job|running in background)/i.test(last) &&
    !Object.hasOwn(data.meta ?? {}, 'exitCode')
  )
    check.status = 'passed'
  if (check.status === 'passed') {
    for (const prior of calls.values()) {
      if (prior === check) break
      if (prior.command === check.command && prior.status === 'failed') prior.retried = true
    }
  }
}
