// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { MAX_WAIT_SECONDS } from './constants.js'
import { BRIDGE_PERMISSIONS, PERMISSION_HINT } from './permissions.js'

export type JsonSchemaType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null'

/** The JSON Schema subset used by the MCP tool catalog. */
export interface JsonSchema {
  type?: JsonSchemaType | readonly JsonSchemaType[]
  description?: string
  enum?: readonly (string | number | boolean)[]
  items?: JsonSchema
  properties?: Record<string, JsonSchema>
  required?: readonly string[]
  additionalProperties?: boolean | JsonSchema
  minItems?: number
  maxItems?: number
  exclusiveMinimum?: number
}

/** Input schema of an MCP tool: always an object. */
export interface ToolSchema {
  type: 'object'
  properties: Record<string, JsonSchema>
  required?: readonly string[]
  additionalProperties?: boolean
}

/** One entry of the `tools/list` MCP response. */
export interface ToolDefinition {
  name: string
  description: string
  inputSchema: ToolSchema
}

export const TOOLS: ToolDefinition[] = [
  {
    name: 'dsh_task',
    description:
      'Delegate one self-contained task to DeepSeek Harness and wait for the finished answer, exactly like spawning a subagent: the bridge opens a fresh DSH session in `cwd`, delivers the task, blocks up to 240 seconds, and returns the answer. A result with status "timeout" and running:true means the worker is STILL WORKING: keep the turn open and call only dsh_wait with the original session id (never redispatch) until it is no longer running. Never pass a timeout above 240 seconds — the MCP client aborts tool calls after 300. The prompt is delivered verbatim as an ordinary user message in that session, so write it as a work order for a colleague: do not mention your own tools, skills, or role framing — the worker has no such skill and will only waste a turn looking for it.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Self-contained task for the DSH worker, including acceptance criteria.' },
        cwd: { type: 'string', description: 'Working directory the worker runs in. Defaults to the DSH default directory.' },
        sessionId: {
          type: 'string',
          description: 'Continue an idle worker created by this Bridge.',
        },
        agentPreset: { type: 'string', description: 'Agent preset for a new session.' },
        model: {
          type: 'string',
          description:
            'Model to run this worker on, as "provider/model" (for example "zai-coding-cn/glm-5.3"). A bare model id keeps the current default provider. Omit to use whatever the session already uses.',
        },
        workspace: {
          type: ['boolean', 'string'],
          description:
            'Grouping for the new session. true creates a DSH project (workspace) for `cwd`, titled after its last path segment, when none owns that directory yet; a string uses that title instead. Omit (or false) to only reuse an existing project, leaving the session ungrouped when the directory has none.',
        },
        mode: {
          type: 'string',
          enum: ['queue', 'steer'],
          description:
            'An existing busy session requires "steer". For queued delivery use dsh_followup.',
        },

        reasoningEffort: {
          type: 'string',
          description: 'Reasoning level for `model`, if that model offers levels (low, medium, high, max...).',
        },
        team: {
          type: 'boolean',
          description:
            'Enable DSH Team mode for this worker before its first message, so it gets the shared task board and teammate tools. Requires a Host that composes @deepseek-ai/dsh-agent-team. Omit for the Host default (Team off).',
        },
        timeoutSeconds: { type: 'number', description: 'How long to wait for the turn to finish. Default and maximum 240.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_spawn',
    description:
      'Start a worker and return immediately with its task_name, so several workers can run in parallel. This tool does NOT wait and the result is never pushed back, so you must collect it in this same turn with dsh_wait (each call blocks up to 240 seconds; repeat until every target is no longer "running") before you end the turn. Use fork_turns "all" with `from` to start the worker from a copy of a session created by this Bridge.',
    inputSchema: {
      type: 'object',
      properties: {
        task_name: { type: 'string', description: 'Lowercase letters, digits, and underscores.' },
        message: { type: 'string', description: 'Self-contained work order for the worker.' },
        fork_turns: {
          type: 'string',
          enum: ['none', 'all'],
          description: 'none starts empty (default); all forks the session named by `from`.',
        },
        from: { type: 'string', description: 'Session id to fork when fork_turns is "all".' },
        cwd: { type: 'string', description: 'Working directory for a fresh worker.' },
        agentPreset: { type: 'string', description: 'Agent preset for a fresh worker.' },
        team: {
          type: 'boolean',
          description:
            'Enable DSH Team mode for this worker before its first message, so it gets the shared task board and teammate tools. Requires a Host that composes @deepseek-ai/dsh-agent-team. Omit for the Host default (Team off).',
        },
        model: {
          type: 'string',
          description:
            'Model for this worker, as "provider/model" (for example "opencode-go/deepseek-v4.1-flash"). A bare model id keeps the current default provider.',
        },
        workspace: {
          type: ['boolean', 'string'],
          description:
            'Grouping for the new worker. true creates a DSH project (workspace) for `cwd` when none owns it; a string uses that title. Omit to only reuse an existing project.',
        },
        mode: {
          type: 'string',
          enum: ['queue', 'steer'],
          description:
            'How a busy session receives this: "queue" (default) waits for the running turn to finish, "steer" inserts the message into that turn so the model sees it at the next step.',
        },

        reasoningEffort: { type: 'string', description: 'Reasoning level for `model`, when that model offers levels.' },
      },
      required: ['task_name', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_followup',
    description:
      'Give an existing worker another task and trigger a turn. The worker keeps its own conversation, so this is cheaper than spawning a new one.',
    inputSchema: {
      type: 'object',
      properties: {
        worker: { type: 'string', description: 'task_name from dsh_spawn, or a session id.' },
        message: { type: 'string', description: 'Follow-up work order.' },
        model: {
          type: 'string',
          description: 'Switch this worker to another model before the turn, as "provider/model". Omit to keep its current one.',
        },
        reasoningEffort: { type: 'string', description: 'Reasoning level for `model`, when that model offers levels.' },
        mode: {
          type: 'string',
          enum: ['queue', 'steer'],
          description:
            'How a busy session receives this: "queue" (default) waits for the running turn to finish, "steer" inserts the message into that turn so the model sees it at the next step.',
        },
      },
      required: ['worker', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_close',
    description:
      'Close a worker and free its concurrency slot. Finished workers still count against the limit until closed. Closing does not delete the session.',
    inputSchema: {
      type: 'object',
      properties: { worker: { type: 'string', description: 'task_name or session id.' } },
      required: ['worker'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_answer',
    description:
      'Answer a question a worker is blocked on (ask_user_question) on the user behalf. dsh_wait reports such a question as pendingQuestion; every question id in it must appear exactly once in answers.',
    inputSchema: {
      type: 'object',
      properties: {
        worker: { type: 'string', description: 'task_name or session id of the blocked worker.' },
        answers: {
          type: 'array',
          description: 'One entry per pending question.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Question id, copied from pendingQuestion.' },
              selected: {
                type: 'array',
                items: { type: 'string' },
                description: 'Chosen option labels; empty when the question is being skipped.',
              },
              custom: { type: 'string', description: 'Free-form answer when no option fits.' },
            },
            required: ['id', 'selected'],
            additionalProperties: false,
          },
        },
      },
      required: ['worker', 'answers'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_list_workers',
    description: 'List the workers this bridge started, with their task_name, session id, and live status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'dsh_dispatch',
    description:
      'Deliver one message into a session created by this Bridge and start a turn. Returns the request id and the session event sequence at dispatch time; pass that sequence to dsh_read_result to collect the answer.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target DSH session id, from dsh_list_sessions.' },
        text: { type: 'string', description: 'Message text to deliver.' },
        mode: {
          type: 'string',
          enum: ['queue', 'steer'],
          description: 'queue delivers as the next user turn; steer adds it to a running turn. Defaults to queue.',
        },
      },
      required: ['sessionId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_wait',
    description:
      'Wait until any of the given workers reaches a final state, then return per-worker status. A finished worker carries its final answer only. Long waits beat polling: pass timeoutMs: 240000, and when the reply still lists "running" workers, call this again instead of ending the turn.',
    inputSchema: {
      type: 'object',
      properties: {
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Worker names or session ids.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Wait timeout in milliseconds. Default 240000, min 1000, max 240000.',
        },
      },
      required: ['targets'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_read_result',
    description:
      'Long-poll one session for assistant text produced after the given event sequence. Returns as soon as text appears, when the turn ends, or when the wait expires. Only sessions this bridge dispatched to are readable.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session id returned by dsh_dispatch.' },
        sinceSeq: { type: 'number', description: 'The seqAtDispatch value returned by dsh_dispatch.' },
        waitSeconds: {
          type: 'number',
          description: `How long to wait for the answer, at most ${MAX_WAIT_SECONDS}. Defaults to the plugin config.`,
        },
      },
      required: ['sessionId', 'sinceSeq'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_list_sessions',
    description:
      'List sessions created by this Bridge with metadata only: id, title, working directory, running state, and last activity. Never returns message content.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

const string: JsonSchema = { type: 'string' }
const number: JsonSchema = { type: 'number' }
const bool: JsonSchema = { type: 'boolean' }
const strings: JsonSchema = { type: 'array', items: string }
const target: Record<string, JsonSchema> = { worker: string, operationId: string }
const route: Record<string, JsonSchema> = {
  type: { ...string, description: 'Configured task category. Explicit model takes priority.' },
  budget: number,
}
const isolation: JsonSchema = { type: 'string', enum: ['worktree'] }
const permission: JsonSchema = { type: 'string', enum: BRIDGE_PERMISSIONS, description: PERMISSION_HINT }
const schema = (properties: Record<string, JsonSchema>, required: readonly string[] = []): ToolSchema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
for (const tool of TOOLS) {
  if (['dsh_spawn', 'dsh_task', 'dsh_followup'].includes(tool.name)) {
    Object.assign(tool.inputSchema.properties, route)
    tool.inputSchema.properties.permission = permission
  }
  if (['dsh_spawn', 'dsh_task'].includes(tool.name)) tool.inputSchema.properties.isolation = isolation
  if (tool.name === 'dsh_list_workers') tool.inputSchema = schema({ root: string, status: string, offset: number, limit: number, includeResults: bool })
}
const tasks: JsonSchema = { type: 'array', minItems: 1, maxItems: 24, items: schema({
  name: string, type: string, message: string, model: string, reasoningEffort: string, dependsOn: strings,
  files: { ...strings, description: 'Owned project-relative paths, [] for read-only. Required in orchestration.' },
  acceptance: string, isolation, permission,
}, ['name', 'message']) }
const batch: Record<string, JsonSchema> = { tasks, cwd: string, goal: string, concurrency: number, retries: number, budget: { type: 'number', exclusiveMinimum: 0,
    description: 'Total workflow spending limit, including planning, retries and review. Requires configured prices and serializes execution. The final model call may overrun.' },
  timeoutMs: number, workspace: bool, isolation, permission, autoClose: bool, waitFor: { enum: ['all', 'any', 'first_success'], type: 'string' } }

function add(name: string, description: string, properties: Record<string, JsonSchema>, required?: readonly string[]): void {
  TOOLS.push({ name, description, inputSchema: schema(properties, required) })
}
add('dsh_status', 'Inspect activity, usage and changes by worker or operationId.', target)
add('dsh_result', 'Read a retained result, observed checks and current worktree changes. Use nextOperationId for a routed retry, or worker for its latest attempt.', target)
add('dsh_logs', 'Read up to 50 scoped activity events by worker or operationId.', { ...target, limit: number })
add('dsh_cancel', 'Cancel the current active turn only. Check confirmed before retrying.', { ...target, timeoutMs: number })
add('dsh_usage', 'Aggregate retained usage by project, type and model. Day is UTC YYYY-MM-DD.', { root: string, day: string, model: string, type: string })
add('dsh_worktree', 'Inspect isolated changes. Applying selected files or removing a clean tree requires explicit user authorization and confirm:true. No commit.', {
  ...target, action: { type: 'string', enum: ['summary', 'diff', 'apply', 'cleanup'] }, files: strings, confirm: bool,
})
add('dsh_batch', 'Run a dependency graph on DSH only. Use returned workflowId to continue waiting, never resubmit. Default autoClose true.', batch, ['tasks'])
add('dsh_policy', 'Read the project mode, planning, routing and acceptance rules before orchestration (编排模式). No native subagents.', { cwd: string, hook: { type: 'string', enum: ['UserPromptSubmit', 'PreToolUse'], description: 'Reserved for the local Codex hook. Returns only activation metadata.' } })
add('dsh_orchestrate', 'Use when the project policy or user requests orchestration. Pass a goal and absolute cwd. Caller planner supplies tasks with files and acceptance. DSH executors only. Track via dsh_workflow.', {
  ...batch, compactTools: { type: 'boolean', description: 'Limit coding and review turns to local development tools on supported hosts. Pass false for external integrations.' }, planner: { ...string, description: 'caller or a DSH provider/model' }, maxRevisions: number, independentReview: bool,
}, ['goal', 'cwd'])
add('dsh_workflow', 'List runs or inspect one. Use feedback for verification evidence or revision instructions. Resume only after checking paused work.', {
  workflowId: string, task: string, feedback: string, timeoutMs: number, waitFor: batch.waitFor,
  action: { type: 'string', enum: ['status', 'accept', 'revise', 'resume', 'cancel'] },
})
add('dsh_permissions', 'Check which DSH permission presets this Host offers and whether bridge approval routing is active. Read-only; call it before setting permission on a worker.', {})
add('dsh_approvals', 'List pending tool-approval requests owned by this Bridge and recent decisions. A pending approval blocks the worker turn. Inspect its toolArguments plus toolDescription/toolParameters when present before deciding; if resolution failed, toolInputUnavailable explains why. Resolve each with dsh_decide_approval.', { worker: string })
add('dsh_decide_approval', 'Resolve one pending Bridge-owned approval. "allow-once" permits only that tool call; "reject" denies it. Repeating a decision is idempotent. Call dsh_wait afterwards to continue the worker.', {
  id: { type: 'string', description: 'Pending approval id from dsh_approvals or pendingApproval.id.' },
  decision: { type: 'string', enum: ['allow-once', 'reject'], description: 'allow-once permits exactly this tool call; reject denies it.' },
  reason: { type: 'string', description: 'Optional short reason recorded in the audit trail.' },
}, ['id', 'decision'])
