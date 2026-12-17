// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).
// Keep the runner and exit status only. Commands and output can include secrets.

const runners =
  /^(?:(?:npm|yarn|pnpm|bun) (?:run )?(?:test|lint|typecheck|check|build)(?::[a-zA-Z0-9_-]+)?|node --test|go test|cargo test|(?:python3? -m )?(?:pytest|unittest)|(?:npx )?(?:jest|vitest|playwright test)|make (?:test|check)|dotnet test|mvn test)(?=\s|$)/

/** A JSON value as produced by `JSON.parse` and stored in session events. */
type CheckJsonValue =
  | string
  | number
  | boolean
  | null
  | CheckJsonValue[]
  | { [key: string]: CheckJsonValue }

export type CheckStatus = 'unknown' | 'passed' | 'failed'
export type CheckSource = 'bash'

/** Counts parsed from `node --test` summary lines. */
export interface CheckCounts {
  tests?: number
  pass?: number
  fail?: number
  skipped?: number
  cancelled?: number
  todo?: number
}

/** A check observed from a bash tool call. `command` is stored non-enumerably. */
export interface ObservedCheck {
  runner: string
  status: CheckStatus
  source: CheckSource
  /** Ephemeral comparison key; non-enumerable so it never leaves the process. */
  command?: string
  counts?: CheckCounts
  exitCode?: number
  retried?: boolean
}

export interface CheckMessagePart {
  type?: string
  text?: string | null
}

export interface CheckResultMessage {
  toolCallId?: string
  content?: ReadonlyArray<CheckMessagePart> | null
  isError?: boolean
}

export interface CheckEventMeta {
  exitCode?: number | string | null
}

export interface CheckEventData {
  name?: string
  callId?: string
  arguments?: CheckJsonValue
  run_in_background?: CheckJsonValue
  message?: CheckResultMessage | null
  meta?: CheckEventMeta | null
  exitCode?: number | string | null
  error?: CheckJsonValue
}

/** Minimal structural shape of a session event consumed by `observeCheck`. */
export interface CheckEvent {
  type: string
  data?: CheckEventData | null
}

function isJsonRecord(value: CheckJsonValue | null | undefined): value is { [key: string]: CheckJsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseArguments(raw: CheckJsonValue | undefined): CheckJsonValue | undefined {
  if (typeof raw !== 'string') return raw
  try {
    const parsed: CheckJsonValue = JSON.parse(raw)
    return parsed
  } catch {
    return undefined
  }
}

export function observeCheck(calls: Map<string, ObservedCheck>, event: CheckEvent): void {
  const data = event.data
  if (event.type === 'tool/call' && data?.name === 'bash' && data.callId) {
    const args = parseArguments(data.arguments)
    if (!isJsonRecord(args)) return
    const command = typeof args.command === 'string' ? args.command.trim() : ''
    if (!command || args.run_in_background || /[;&|\n\`$<>]/.test(command)) return
    const runner = command.match(runners)?.[0]
    if (runner) {
      // Keep the command in an ephemeral comparison key only. A different
      // command with the same runner must not mask a failing suite.
      const check: ObservedCheck = { runner: runner.split(':')[0], status: 'unknown', source: 'bash' }
      Object.defineProperty(check, 'command', { value: command })
      calls.set(data.callId, check)
    }
  }
  if (event.type !== 'tool/result') return
  const message = data?.message
  const callId = message?.toolCallId ?? data?.callId
  if (typeof callId !== 'string') return
  const check = calls.get(callId)
  if (!check) return
  const last = message?.content?.at?.(-1)?.text?.trim?.() ?? ''
  if (check.runner === 'node --test') {
    const counts: CheckCounts = {}
    for (const match of last.matchAll(/^(?:#|ℹ) (tests|pass|fail|skipped|cancelled|todo) (\d+)\s*$/gm)) {
      const value = Number(match[2])
      switch (match[1]) {
        case 'tests': counts.tests = value; break
        case 'pass': counts.pass = value; break
        case 'fail': counts.fail = value; break
        case 'skipped': counts.skipped = value; break
        case 'cancelled': counts.cancelled = value; break
        case 'todo': counts.todo = value; break
      }
    }
    if (Number.isSafeInteger(counts.tests) && Number.isSafeInteger(counts.pass) && Number.isSafeInteger(counts.fail))
      check.counts = counts
  }
  const exit = data?.meta?.exitCode ?? data?.exitCode ?? last.match(/\[exit code: (\d+)\]$/)?.[1]
  if (exit != null && Number.isInteger(Number(exit))) check.exitCode = Number(exit)
  if (message?.isError || data?.error || check.counts?.fail || check.counts?.cancelled || /\[(?:killed by signal:|timed out after|stopped:)/.test(last))
    check.status = 'failed'
  else if (check.exitCode != null) check.status = check.exitCode === 0 ? 'passed' : 'failed'
  // DSH foreground bash appends a marker only for a nonzero exit or interruption.
  else if (
    last &&
    !/\[(?:still running|background job|running in background)/i.test(last) &&
    !Object.hasOwn(data?.meta ?? {}, 'exitCode')
  )
    check.status = 'passed'
  if (check.status === 'passed') {
    for (const prior of calls.values()) {
      if (prior === check) break
      if (prior.command === check.command && prior.status === 'failed') prior.retried = true
    }
  }
}
