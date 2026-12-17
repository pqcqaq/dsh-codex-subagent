// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).
// DSH sends tool schemas to the model at every step. Scope the reduction to the
// bridge's own development turn, never a preset, shared session or global root.
import type { BridgeState, HostContext, OperationRecord } from './types.js'

const local = new Set([
  'read', 'glob', 'grep', 'read_image', 'bash', 'pwsh', 'ask_user_question',
  'job_output', 'job_list', 'job_kill', 'skill', 'todo_write', 'todowrite',
])
const edits = new Set(['apply_patch', 'edit', 'write', 'str_replace_editor'])

/** One tool descriptor as exposed by the host's tool registry. */
export interface ScopedToolDescriptor {
  name: string
}

/** Restricts the tools visible to one in-flight bridge turn and returns its disposer. */
export interface ScopedToolRegistry {
  getAll(agent: AgentView): ScopedToolDescriptor[]
  restrict(options: { allow: string[] }): () => void
}

/** The agent's own context, which may carry a tool registry as a property. */
export interface AgentContext extends HostContext {
  tools?: ScopedToolRegistry
}

/** The subset of a DSH agent record this module reads. */
export interface AgentView {
  ctx?: AgentContext
  tools?: ScopedToolRegistry
}

/** The subset of the host's agent service this module reads. */
export interface AgentServiceView {
  get?(sessionId: string): AgentView | undefined
}

/**
 * Read a dynamic host service by name. The second `HostContext.get` overload
 * accepts any object shape, so this stays valid whether or not modules augment
 * `BridgeServices`.
 */
function serviceOf<T extends object>(ctx: HostContext, name: string): T | undefined {
  // Older hosts and test doubles may omit `get` entirely.
  return ctx.get?.<T>(name)
}

export function scopeTools(ctx: HostContext, state: BridgeState, op: OperationRecord): void {
  const flow = op.workflowId === undefined ? undefined : state.workflows.get(op.workflowId)
  if (state.disposed || !flow?.compactTools || op.busyAtDispatch || (op.type !== 'coding' && op.type !== 'review')) return
  try {
    const agents = serviceOf<AgentServiceView>(ctx, 'agents')
    const agent = agents?.get?.(op.sessionId)
    if (!agent?.ctx || agent.ctx === ctx) return
    const tools = serviceOf<ScopedToolRegistry>(agent.ctx, 'tools') ?? agent.ctx.tools
    if (typeof tools?.restrict !== 'function' || typeof tools.getAll !== 'function') return
    const names = tools.getAll(agent).map((tool) => tool.name)
    // A custom registry may not use the built-in names. Keep it intact.
    if (!names.includes('read') || !names.some((name) => name === 'bash' || name === 'pwsh')) return
    const allow = names.filter((name) => local.has(name) || (op.type === 'coding' && edits.has(name)))
    if (names.length === allow.length) return
    const off = tools.restrict({ allow })
    state.scopedTools ??= new Map<string, () => void>()
    state.scopedTools.set(op.operationId, () => {
      try { off() } catch { /* Scope already disposed by the Host. */ }
    })
    op.toolScope = { available: names.length, selected: allow.length }
  } catch {
    // Old hosts and some agent presets do not expose scoped tool filtering.
    op.toolScope = { unsupported: true }
  }
}

export function releaseTools(state: BridgeState, op: OperationRecord): void {
  state.scopedTools?.get(op.operationId)?.()
  state.scopedTools?.delete(op.operationId)
}
