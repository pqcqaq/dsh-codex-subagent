// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).
import { readFileSync } from 'node:fs'
import { isJsonObject, type JsonValue } from './utils.js'

function readPackageVersion(): string {
  try {
    const raw: JsonValue = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    if (isJsonObject(raw) && typeof raw.version === 'string' && raw.version !== '') return raw.version
  } catch {
    // A packaged layout or a partially written manifest may be unreadable.
  }
  return '0.0.0'
}

export const PACKAGE_VERSION: string = readPackageVersion()

/** MCP protocol revisions this server understands, newest first. */
export const PROTOCOL_VERSIONS: string[] = ['2025-06-18', '2025-03-26', '2024-11-05']

/** Largest JSON-RPC body accepted on the bridge endpoint. */
export const MAX_BODY_BYTES: number = 1024 * 1024

/** Longest a single tool call may block: the MCP client gives up at 300s. */
export const MAX_BLOCKING_SECONDS: number = 240

/** Worker records kept on disk; the oldest closed ones drop off first. */
export const MAX_PERSISTED_WORKERS: number = 200

/** Largest result body returned from one session read. */
export const MAX_RESULT_CHARS: number = 20000

/** Longest single long-poll wait, so an MCP client's own timeout stays in charge. */
export const MAX_WAIT_SECONDS: number = 55

export const ASSUMPTION_POLICY: string =
  'If information is missing or a choice between options is required, pick the most reasonable default, finish the task, and state the assumption in one line. Do not hand the decision back to the user and do not call ask_user_question.'
