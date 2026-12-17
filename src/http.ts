// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { dirname } from 'node:path'
import { MAX_BODY_BYTES, PACKAGE_VERSION, PROTOCOL_VERSIONS } from './constants.js'
import { requireTaskName } from './registry.js'
import { BRIDGE_INSTRUCTIONS, ORCHESTRATOR } from './prompts.js'
import { TOOLS } from './tools.js'
import type { ApprovalDecisionArgs } from './approvals.js'
import type { BatchArgs, UsageReportArgs, WorkflowArgs, WorkflowPolicyArgs } from './types.js'
import { errorResponse, isJsonObject, ok, requireString, text } from './utils.js'
import type { JsonObject, JsonRpcErrorResponse, JsonRpcId, JsonRpcSuccess, JsonValue } from './utils.js'

/** A JSON-RPC reply that can be serialized back to the caller. */
export type JsonRpcReply = JsonRpcSuccess<object> | JsonRpcErrorResponse

/** Cancellation handed to a single JSON-RPC request. */
export interface JsonRpcOptions {
  signal?: AbortSignal
}

/**
 * Untrusted MCP tool arguments. The original bridge forwarded an arbitrary JSON
 * bag and validated individual fields; the index signature keeps that wire
 * contract while named fields below describe what each tool actually consumes.
 */
type HttpToolArgs = {
  signal?: AbortSignal
  permission?: string
  [key: string]: JsonValue | AbortSignal | undefined
}

/** Routing options shared by the spawning tools. */
export interface HttpRoutingArgs {
  type?: string
  budget?: number
  isolation?: 'worktree'
  permission?: string
}

export type HttpSpawnArgs = HttpToolArgs &
  HttpRoutingArgs & {
    taskName: string
    message: string
    forkTurns: 'all' | 'none'
    from?: string
    cwd?: string
    agentPreset?: string
    team?: boolean
    workspace?: string | boolean
    mode?: 'steer'
    model?: string
    reasoningEffort?: string
  }

export type HttpFollowupArgs = HttpToolArgs &
  HttpRoutingArgs & {
    worker: string
    message: string
    mode?: 'steer'
    model?: string
    reasoningEffort?: string
  }

export type HttpTaskArgs = HttpToolArgs &
  HttpRoutingArgs & {
    prompt: string
    cwd?: string
    sessionId?: string
    agentPreset?: string
    team?: boolean
    workspace?: string | boolean
    mode?: 'steer'
    model?: string
    reasoningEffort?: string
    timeoutSeconds?: number
  }

export interface HttpWaitArgs {
  targets: string[]
  timeoutMs?: number
  signal?: AbortSignal
}

export interface HttpCloseArgs {
  worker: string
}

/** One answer entry accepted by `dsh_answer`. */
export interface HttpQuestionAnswer {
  id: string
  selected: string[]
  custom?: string
}

export interface HttpAnswerArgs {
  worker: string
  answers: HttpQuestionAnswer[]
}

export interface HttpDispatchArgs {
  sessionId: string
  text: string
  mode: 'queue' | 'steer'
}

export interface HttpReadResultArgs {
  sessionId: string
  sinceSeq: number
  waitSeconds?: number
  signal?: AbortSignal
}

type HttpWorkerStatusArgs = HttpToolArgs & { worker?: string; operationId?: string }
type HttpLogsArgs = HttpToolArgs & { worker?: string; operationId?: string; limit?: number }
type HttpCancelArgs = HttpToolArgs & { worker?: string; operationId?: string; timeoutMs?: number }
type HttpUsageArgs = HttpToolArgs & UsageReportArgs
type HttpWorktreeArgs = HttpToolArgs & {
  worker?: string
  operationId?: string
  action?: string
  files?: string[]
  confirm?: boolean
}
type HttpPolicyArgs = HttpToolArgs & WorkflowPolicyArgs
type HttpWorkflowArgs = HttpToolArgs & WorkflowArgs
type HttpBatchArgs = HttpToolArgs & BatchArgs
type HttpApprovalsArgs = HttpToolArgs & { worker?: string }
type HttpDecideApprovalArgs = HttpToolArgs & ApprovalDecisionArgs
type HttpListWorkersArgs = HttpToolArgs & {
  status?: string
  root?: string
  offset?: number
  limit?: number
  includeResults?: boolean
}

/**
 * Bridge operations consumed by the HTTP/JSON-RPC transport. Every parameter
 * shape mirrors what this transport sends; results are opaque documents that
 * are serialized into MCP text content (`text` accepts any JSON value).
 */
export interface HttpBridgeApi {
  listSessions(): Promise<object>
  spawn(args: HttpSpawnArgs): Promise<object>
  followup(args: HttpFollowupArgs): Promise<object>
  close(args: HttpCloseArgs): Promise<object>
  answer(args: HttpAnswerArgs): Promise<object>
  listWorkers(args: HttpListWorkersArgs): Promise<object>
  wait(args: HttpWaitArgs): Promise<object>
  task(args: HttpTaskArgs): Promise<object>
  dispatch(args: HttpDispatchArgs): Promise<object>
  readResult(args: HttpReadResultArgs): Promise<object>
  status(args: HttpWorkerStatusArgs): Promise<object>
  result(args: HttpWorkerStatusArgs): Promise<object>
  logs(args: HttpLogsArgs): Promise<object>
  cancel(args: HttpCancelArgs): Promise<object>
  usage(args: HttpUsageArgs): Promise<object>
  worktree(args: HttpWorktreeArgs): Promise<object>
  batch(args: HttpBatchArgs): Promise<object>
  /** Policy lookup is synchronous in some hosts and awaited uniformly here. */
  policy(args: HttpPolicyArgs): Promise<object> | object
  orchestrate(args: HttpBatchArgs): Promise<object>
  workflow(args: HttpWorkflowArgs): Promise<object>
  permissions(): Promise<object>
  approvals(args: HttpApprovalsArgs): Promise<object>
  decideApproval(args: HttpDecideApprovalArgs): Promise<object>
}

/** Options for {@link createBridgeServer}. */
export interface BridgeServerOptions {
  api: HttpBridgeApi
  token: string
  host?: string
  port?: number
  isReady?: () => boolean
}

/** A listening bridge server; `port` and `url` reflect the bound socket. */
export interface BridgeServer {
  readonly port: number | undefined
  readonly url: string
  listen(): Promise<void>
  close(): Promise<void>
}

/** Node request handler returned by {@link createHandler}. */
export type BridgeRequestHandler = (request: IncomingMessage, response: ServerResponse) => Promise<void>

/** Token stored beside the endpoint description. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/

/** Build the HTTP server that exposes the bridge as an MCP endpoint. */
export function createBridgeServer({ api, token, host = '127.0.0.1', port, isReady = () => true }: BridgeServerOptions): BridgeServer {
  const handler = createHandler(api, token)
  const server = createServer((request, response) => {
    if (!isReady()) {
      response.writeHead(503).end()
      return
    }
    void handler(request, response)
  })
  const bound = (): number | undefined => {
    const address = server.address()
    if (address !== null && typeof address === 'object') return address.port
    return port
  }
  return {
    get port() {
      return bound()
    },
    get url() {
      return `http://${host}:${bound()}/mcp/${token}`
    },
    listen() {
      return new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error)
        server.once('error', onError)
        server.listen(port, host, () => {
          server.off('error', onError)
          resolve()
        })
      })
    },
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}

/**
 * Build the node request handler.
 * @param api - bridge operations.
 * @param token - capability token; every request must carry it.
 * @returns a node request handler.
 */
export function createHandler(api: HttpBridgeApi, token: string): BridgeRequestHandler {
  return async function safeHandle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      await handle(request, response)
    } catch {
      if (response.destroyed || response.writableEnded) return
      if (response.headersSent) {
        response.destroy()
        return
      }
      try {
        response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('internal server error')
      } catch {
        response.destroy()
      }
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let url: URL
    try {
      url = new URL(request.url ?? '/', 'http://127.0.0.1')
    } catch {
      response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('invalid request target')
      return
    }
    if (!authorized(request, url, token)) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('not found')
      return
    }

    if (request.method === 'GET') {
      /* No server-initiated stream in this version. */
      response.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' })
      response.end('method not allowed')
      return
    }
    if (request.method === 'DELETE') {
      response.writeHead(204).end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' })
      response.end()
      return
    }

    let body: string
    try {
      body = await readBody(request)
    } catch (error) {
      response.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(error instanceof Error ? error.message : 'body too large')
      return
    }

    let message: JsonValue
    try {
      message = JSON.parse(body)
    } catch {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify(errorResponse(null, -32700, 'parse error')))
      return
    }

    /* A long-poll read must stop waiting when the client hangs up. */
    const controller = new AbortController()
    const onClose = (): void => {
      if (!response.writableEnded) controller.abort()
    }
    const onAborted = (): void => controller.abort()
    response.on('close', onClose)
    request.on('aborted', onAborted)
    if (request.aborted || (response.destroyed && !response.writableEnded)) controller.abort()

    try {
      if (controller.signal.aborted) return
      const reply = await handleJsonRpc(message, api, { signal: controller.signal })
      if (controller.signal.aborted || response.destroyed || response.writableEnded) return
      if (reply === null) {
        response.writeHead(202).end()
        return
      }
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify(reply))
    } finally {
      response.off('close', onClose)
      request.off('aborted', onAborted)
    }
  }
}

/** Only string/number ids are echoed back; anything else is reported as null. */
function requestIdOf(value: JsonValue | undefined): JsonRpcId {
  return typeof value === 'string' || typeof value === 'number' ? value : null
}

/**
 * Handle one JSON-RPC message.
 * @param message - parsed request or notification.
 * @param api - bridge operations.
 * @param options - caller cancellation.
 * @returns the response, or null for a notification.
 */
export async function handleJsonRpc(
  message: JsonValue | undefined,
  api: HttpBridgeApi,
  options: JsonRpcOptions = {},
): Promise<JsonRpcReply | null> {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return errorResponse(null, -32600, 'invalid request')
  }
  const { id: rawId, method, params } = message
  if (typeof method !== 'string') return errorResponse(requestIdOf(rawId), -32600, 'invalid request')
  if (rawId === undefined || rawId === null) return null
  const id = requestIdOf(rawId)

  switch (method) {
    case 'initialize': {
      const requested = isJsonObject(params) ? params.protocolVersion : undefined
      const version = typeof requested === 'string' && PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0]
      return ok(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
        instructions: BRIDGE_INSTRUCTIONS,
        serverInfo: { name: 'dsh-codex-subagent', version: PACKAGE_VERSION },
      })
    }
    case 'ping':
      return ok(id, {})
    case 'prompts/list':
      return ok(id, {
        prompts: [
          {
            name: 'orchestrate',
            description: '编排模式 · Plan and verify here, execute through DSH',
            arguments: [{ name: 'goal', description: 'Goal and constraints', required: true }],
          },
        ],
      })
    case 'prompts/get': {
      const goal = isJsonObject(params) && isJsonObject(params.arguments) ? params.arguments.goal : undefined
      if (!isJsonObject(params) || params.name !== 'orchestrate' || typeof goal !== 'string' || !goal.trim()) {
        return errorResponse(id, -32602, 'Expected orchestrate with a non-empty goal')
      }
      return ok(id, {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: ORCHESTRATOR + '\nRead dsh_policy for this project. Use orchestration mode for this request:\n' + goal,
            },
          },
        ],
      })
    }
    case 'tools/list':
      return ok(id, { tools: TOOLS })
    case 'tools/call':
      return callTool(id, params, api, options.signal)
    default:
      return errorResponse(id, -32601, `unknown method ${JSON.stringify(method)}`)
  }
}

/**
 * Run one MCP tool call.
 * @param id - JSON-RPC id.
 * @param params - `{ name, arguments }`.
 * @param api - bridge operations.
 * @param signal - caller cancellation.
 * @returns the JSON-RPC response; tool failures travel inside `isError`.
 */
export async function callTool(
  id: JsonRpcId,
  params: JsonValue | undefined,
  api: HttpBridgeApi,
  signal: AbortSignal | undefined,
): Promise<JsonRpcReply> {
  const toolParams = isJsonObject(params) ? params : {}
  const toolName = toolParams.name
  const rawArguments = toolParams.arguments
  const args: JsonObject = isJsonObject(rawArguments) ? rawArguments : {}
  try {
    if (args.isolation !== undefined && args.isolation !== 'worktree') throw new Error('Unsupported isolation')
    const rawPermission = args.permission
    if (rawPermission !== undefined) {
      if (typeof rawPermission !== 'string' || rawPermission.trim() === '') throw new Error('permission must be a non-empty string')
    }
    // Presets are validated by the API against the live host catalog; the
    // bridge only forwards the caller's non-empty string unmodified.
    const permission = rawPermission === undefined ? undefined : rawPermission

    /* Extended tools receive the raw bag plus the validated routing overrides. */
    const extendedArgs = { ...args, ...(permission === undefined ? {} : { permission }), signal }
    switch (toolName) {
      case 'dsh_status':
        return ok(id, text(await api.status(extendedArgs)))
      case 'dsh_result':
        return ok(id, text(await api.result(extendedArgs)))
      case 'dsh_logs':
        return ok(id, text(await api.logs(extendedArgs)))
      case 'dsh_cancel':
        return ok(id, text(await api.cancel(extendedArgs)))
      case 'dsh_usage':
        return ok(id, text(await api.usage(extendedArgs)))
      case 'dsh_worktree':
        return ok(id, text(await api.worktree(extendedArgs)))
      case 'dsh_batch':
        return ok(id, text(await api.batch(extendedArgs)))
      case 'dsh_policy':
        return ok(id, text(await api.policy(extendedArgs)))
      case 'dsh_orchestrate':
        return ok(id, text(await api.orchestrate(extendedArgs)))
      case 'dsh_workflow':
        return ok(id, text(await api.workflow(extendedArgs)))
      case 'dsh_permissions':
        return ok(id, text(await api.permissions()))
      case 'dsh_approvals':
        return ok(id, text(await api.approvals(extendedArgs)))
      case 'dsh_decide_approval':
        return ok(id, text(await api.decideApproval(extendedArgs)))
      default:
        break
    }

    const routing: HttpRoutingArgs = {
      type: typeof args.type === 'string' ? args.type : undefined,
      budget: typeof args.budget === 'number' ? args.budget : undefined,
      isolation: args.isolation === 'worktree' ? 'worktree' : undefined,
      ...(permission === undefined ? {} : { permission }),
    }
    switch (toolName) {
      case 'dsh_list_sessions':
        return ok(id, text(await api.listSessions()))
      case 'dsh_spawn': {
        const taskName = requireTaskName(typeof args.task_name === 'string' ? args.task_name : undefined)
        const message = requireString(args.message, 'message')
        const forkTurns: 'all' | 'none' = args.fork_turns === 'all' ? 'all' : 'none'
        if (forkTurns === 'all' && (typeof args.from !== 'string' || args.from === '')) {
          throw new Error('from is required when fork_turns is "all"')
        }
        return ok(
          id,
          text(
            await api.spawn({
              ...routing,
              taskName,
              message,
              forkTurns,
              from: typeof args.from === 'string' ? args.from : undefined,
              cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
              agentPreset: typeof args.agentPreset === 'string' && args.agentPreset !== '' ? args.agentPreset : undefined,
              team: args.team === true ? true : undefined,
              workspace:
                args.workspace === true || (typeof args.workspace === 'string' && args.workspace !== '') ? args.workspace : undefined,
              mode: args.mode === 'steer' ? 'steer' : undefined,
              model: typeof args.model === 'string' && args.model !== '' ? args.model : undefined,
              reasoningEffort:
                typeof args.reasoningEffort === 'string' && args.reasoningEffort !== '' ? args.reasoningEffort : undefined,
            }),
          ),
        )
      }
      case 'dsh_followup': {
        const worker = requireString(args.worker, 'worker')
        const message = requireString(args.message, 'message')
        return ok(
          id,
          text(
            await api.followup({
              ...routing,
              worker,
              message,
              mode: args.mode === 'steer' ? 'steer' : undefined,
              model: typeof args.model === 'string' && args.model !== '' ? args.model : undefined,
              reasoningEffort:
                typeof args.reasoningEffort === 'string' && args.reasoningEffort !== '' ? args.reasoningEffort : undefined,
            }),
          ),
        )
      }
      case 'dsh_close': {
        const worker = requireString(args.worker, 'worker')
        return ok(id, text(await api.close({ worker })))
      }
      case 'dsh_answer': {
        const worker = requireString(args.worker, 'worker')
        if (!Array.isArray(args.answers) || args.answers.length === 0) throw new Error('answers must be a non-empty array')
        const answers: HttpQuestionAnswer[] = args.answers.map((entry, index) => {
          const answer = isJsonObject(entry) ? entry : {}
          const questionId = requireString(answer.id, `answers[${index}].id`)
          if (!Array.isArray(answer.selected)) throw new Error(`answers[${index}].selected must be an array`)
          return {
            id: questionId,
            selected: answer.selected.map((label, at) => requireString(label, `answers[${index}].selected[${at}]`)),
            ...(typeof answer.custom === 'string' && answer.custom !== '' ? { custom: answer.custom } : {}),
          }
        })
        return ok(id, text(await api.answer({ worker, answers })))
      }
      case 'dsh_list_workers':
        return ok(id, text(await api.listWorkers({ ...args, ...(permission === undefined ? {} : { permission }), signal })))
      case 'dsh_wait': {
        if (!Array.isArray(args.targets) || args.targets.length === 0) throw new Error('targets must be a non-empty array')
        const targets = args.targets.map((target, index) => requireString(target, `targets[${index}]`))
        const timeoutMs = args.timeoutMs === undefined ? undefined : Number(args.timeoutMs)
        if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
          throw new Error('timeoutMs must be a positive number')
        }
        return ok(id, text(await api.wait({ targets, timeoutMs, signal })))
      }
      case 'dsh_task': {
        const prompt = requireString(args.prompt, 'prompt')
        const sessionId = args.sessionId === undefined ? undefined : requireString(args.sessionId, 'sessionId')
        const timeoutSeconds = args.timeoutSeconds === undefined ? undefined : Number(args.timeoutSeconds)
        if (timeoutSeconds !== undefined && (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)) {
          throw new Error('timeoutSeconds must be a positive number')
        }
        return ok(
          id,
          text(
            await api.task({
              ...routing,
              prompt,
              cwd: typeof args.cwd === 'string' && args.cwd !== '' ? args.cwd : undefined,
              sessionId,
              agentPreset: typeof args.agentPreset === 'string' && args.agentPreset !== '' ? args.agentPreset : undefined,
              team: args.team === true ? true : undefined,
              workspace:
                args.workspace === true || (typeof args.workspace === 'string' && args.workspace !== '') ? args.workspace : undefined,
              mode: args.mode === 'steer' ? 'steer' : undefined,
              model: typeof args.model === 'string' && args.model !== '' ? args.model : undefined,
              reasoningEffort:
                typeof args.reasoningEffort === 'string' && args.reasoningEffort !== '' ? args.reasoningEffort : undefined,
              timeoutSeconds,
              signal,
            }),
          ),
        )
      }
      case 'dsh_dispatch': {
        const sessionId = requireString(args.sessionId, 'sessionId')
        const message = requireString(args.text, 'text')
        const mode: 'queue' | 'steer' = args.mode === 'steer' ? 'steer' : 'queue'
        return ok(id, text(await api.dispatch({ sessionId, text: message, mode })))
      }
      case 'dsh_read_result': {
        const sessionId = requireString(args.sessionId, 'sessionId')
        const sinceSeq = Number(args.sinceSeq)
        if (!Number.isFinite(sinceSeq) || sinceSeq < 0) throw new Error('sinceSeq must be a non-negative number')
        const waitSeconds = args.waitSeconds === undefined ? undefined : Number(args.waitSeconds)
        if (waitSeconds !== undefined && (!Number.isFinite(waitSeconds) || waitSeconds < 0)) {
          throw new Error('waitSeconds must be a non-negative number')
        }
        return ok(id, text(await api.readResult({ sessionId, sinceSeq, waitSeconds, signal })))
      }
      default:
        return errorResponse(id, -32602, `unknown tool ${JSON.stringify(toolName)}`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return ok(id, { content: [{ type: 'text', text: message }], isError: true })
  }
}

/** True when the request carries the capability token in the path or bearer header. */
export function authorized(request: IncomingMessage, url: URL, token: string): boolean {
  const expected = Buffer.from(token)
  const fromPath = url.pathname.startsWith('/mcp/') ? url.pathname.slice('/mcp/'.length) : ''
  if (fromPath !== '' && safeEqual(fromPath, expected)) return true
  const header = request.headers.authorization
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    return safeEqual(header.slice(7).trim(), expected)
  }
  return false
}

/**
 * Compare two secrets without early exit.
 * @param candidate - presented value.
 * @param expected - expected value as raw bytes.
 * @returns whether they match.
 */
export function safeEqual(candidate: string, expected: Buffer): boolean {
  const left = Buffer.from(String(candidate))
  if (left.length !== expected.length) return false
  return timingSafeEqual(left, expected)
}

/**
 * Read a request body with a size cap.
 * @param request - node request.
 * @returns the body text.
 */
export async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer: Buffer = Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk)
        : Buffer.from(String(chunk))
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Read the persisted token, minting one on first use.
 * @param endpointFile - endpoint file path.
 * @returns the token.
 */
export async function loadOrCreateToken(endpointFile: string): Promise<string> {
  try {
    const parsed: JsonValue = JSON.parse(await readFile(endpointFile, 'utf8'))
    if (isJsonObject(parsed) && typeof parsed.token === 'string' && TOKEN_PATTERN.test(parsed.token)) return parsed.token
  } catch {
    /* First run, or an unreadable file: mint a new token. */
  }
  return randomBytes(24).toString('base64url')
}

/** Endpoint description persisted for humans and client setup. */
export interface EndpointDescription {
  url: string
  port: number | undefined
  token: string
  pid: number
  startedAt: string
}

/**
 * Persist the endpoint description for humans and client setup.
 * @param endpointFile - endpoint file path.
 * @param value - endpoint description.
 */
export async function writeEndpointFile(endpointFile: string, value: EndpointDescription): Promise<void> {
  await mkdir(dirname(endpointFile), { recursive: true, mode: 0o700 })
  const tmp = endpointFile + '.tmp-' + randomBytes(8).toString('hex')
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    await rename(tmp, endpointFile)
  } finally {
    await rm(tmp, { force: true })
  }
}
