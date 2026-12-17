// Migrated from upstream dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); owner panel route typed for strict builds.
import { readFile } from 'node:fs/promises'
import { readModelCatalog } from './native-settings.js'
import type { NativeSettingsContext } from './native-settings.js'
import type { CodexHooks } from './codex-hooks.js'
import type { ListWorkersRequest, LogsRequest, ManagementReport, WorkerLocator } from './management.js'
import type { WorkflowTools } from './workflows.js'
import type {
  AbortSignalLike,
  CancelArguments,
  CancelResult,
  OperationLogEntry,
  PreferencesInput,
  UsageReport,
  WorkerListRow,
  WorkflowArgs,
  WorkflowWaitFor,
} from './types.js'

/** Only these workflow actions are exposed by the owner panel. */
export type DashboardWorkflowAction = 'status' | 'cancel' | 'resume'

/**
 * Arguments accepted from the panel's JSON body. All fields are optional because
 * every action reads a different subset; untrusted values reach the API as-is.
 */
export interface DashboardActionArgs {
  action?: string
  confirm?: boolean
  cwd?: string
  profile?: PreferencesInput
  hook?: string
  worker?: string
  operationId?: string
  workflowId?: string
  feedback?: string
  task?: string
  timeoutMs?: number
  waitFor?: WorkflowWaitFor
  signal?: AbortSignalLike
  status?: string
  root?: string
  offset?: number
  limit?: number
  includeResults?: boolean
  home?: string
  command?: string
}

/** The management/workflow API surface the owner panel is allowed to call. */
export interface DashboardApi extends Pick<WorkflowTools, 'policy' | 'configure' | 'workflow'> {
  codexHooks: CodexHooks
  listWorkers(args: ListWorkersRequest): Promise<WorkerListRow[]>
  usage(): Promise<UsageReport>
  result(args: WorkerLocator): Promise<ManagementReport & { text: string; truncated: boolean }>
  logs(args: LogsRequest): Promise<{ operationId: string; events: OperationLogEntry[] }>
  cancel(args: CancelArguments): Promise<CancelResult>
  status(args: WorkerLocator): Promise<ManagementReport>
}

/** JSON body posted by the panel. */
interface PanelRequestBody {
  action?: string
  args?: DashboardActionArgs
}

const isWorkflowAction = (value: string | undefined): value is DashboardWorkflowAction =>
  value === 'status' || value === 'cancel' || value === 'resume'

// The Host's authenticated owner-only fetch channel serves both the page and
// its small allowlist of actions. Do not expose the MCP endpoint or token here.
export function dashboardRoute(ctx: NativeSettingsContext, api: DashboardApi, ready?: PromiseLike<void>) {
  const headers = {
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy':
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  }
  const json = (value: object, status = 200): Response => Response.json(value, { headers, status })
  return {
    path: '/api/codex-subagent',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async fetch(request: Request): Promise<Response> {
      await ready
      const url = new URL(request.url)
      if (request.method === 'GET') {
        const key = url.searchParams.get('asset') ?? 'index.html'
        if (key === 'probe') return json({ enabled: true })
        const assets: Record<string, string> = {
          'index.html': 'text/html',
          'app.js': 'text/javascript',
          'style.css': 'text/css',
        }
        if (!Object.hasOwn(assets, key)) return json({ error: 'Unknown resource' }, 404)
        const body = await readFile(new URL('../panel/' + key, import.meta.url))
        return new Response(body, { headers: { ...headers, 'content-type': assets[key] + '; charset=utf-8' } })
      }
      if (
        request.method !== 'POST' ||
        request.headers.get('x-bridge-panel') !== '1' ||
        request.headers.get('sec-fetch-site') === 'cross-site'
      )
        return json({ error: 'Forbidden' }, 403)
      try {
        const body: PanelRequestBody = await request.json()
        const { action, args = {} } = body
        if (action === 'codexHooks') {
          // DSH adapts the request URL to dsh.internal. Compare the original Host and Origin.
          const origin = request.headers.get('origin')
          const host = request.headers.get('host')
          if (
            !host ||
            !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) ||
            !['http://' + host, 'https://' + host].includes(origin ?? '') ||
            (request.headers.get('sec-fetch-site') ?? 'same-origin') !== 'same-origin'
          ) {
            return json({ error: '请从本机 DSH 打开面板配置 Codex Hook。' }, 403)
          }
          if (args.action !== 'status' && args.confirm !== true) return json({ error: '请确认 Hook 操作。' }, 400)
          return json(await api.codexHooks(args.action ?? ''))
        }
        if (action === 'snapshot')
          return json({
            workers: await api.listWorkers({ limit: 200 }),
            workflows: await api.workflow({}),
            usage: await api.usage(),
          })
        if (action === 'models') {
          // Rich catalog: provider labels, model names and reasoning efforts.
          // The legacy text inputs are upgraded to selects using these values.
          return json(await readModelCatalog(ctx))
        }
        if (action === 'policy') {
          return json(await api.policy({ cwd: args.cwd, hook: args.hook }))
        }
        if (action === 'configure') {
          return json(await api.configure({ cwd: args.cwd, profile: args.profile }))
        }
        if (action === 'result') {
          return json(await api.result({ worker: args.worker, operationId: args.operationId }))
        }
        if (action === 'logs') {
          return json(
            await api.logs({
              worker: args.worker,
              operationId: args.operationId,
              limit: args.limit,
            }),
          )
        }
        if (action === 'cancel') {
          return json(
            await api.cancel({
              worker: args.worker,
              operationId: args.operationId,
              timeoutMs: args.timeoutMs,
              signal: args.signal,
            }),
          )
        }
        if (action === 'status') {
          return json(await api.status({ worker: args.worker, operationId: args.operationId }))
        }
        if (action === 'workflow') {
          const workflowAction = args.action ?? 'status'
          if (!isWorkflowAction(workflowAction)) return json({ error: 'Unsupported action' }, 400)
          const workflowArgs: WorkflowArgs = {
            workflowId: args.workflowId,
            action: workflowAction,
            feedback: args.feedback,
            task: args.task,
            timeoutMs: args.timeoutMs,
            waitFor: args.waitFor,
            signal: args.signal,
          }
          return json(await api.workflow(workflowArgs))
        }
        return json({ error: 'Unknown action' }, 400)
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 400)
      }
    },
  }
}
