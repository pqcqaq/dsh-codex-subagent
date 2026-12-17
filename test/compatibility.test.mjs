import test from 'node:test'
import assert from 'node:assert/strict'
import { handleJsonRpc } from '../dist/index.js'
import { applyModelSpec } from '../dist/src/sessions.js'
import { PACKAGE_VERSION } from '../dist/src/constants.js'

// Required fields carry a bang. Keep the baseline independent of TOOLS.
const contract = {
  dsh_task:
    'agentPreset budget cwd isolation mode model permission prompt! reasoningEffort sessionId team timeoutSeconds type workspace',
  dsh_spawn:
    'agentPreset budget cwd fork_turns from isolation message! mode model permission reasoningEffort task_name! team type workspace',
  dsh_followup: 'budget message! mode model permission reasoningEffort type worker!',
  dsh_close: 'worker!',
  dsh_answer: 'answers! worker!',
  dsh_list_workers: 'includeResults limit offset root status',
  dsh_dispatch: 'mode sessionId! text!',
  dsh_wait: 'targets! timeoutMs',
  dsh_read_result: 'sessionId! sinceSeq! waitSeconds',
  dsh_list_sessions: '',
  dsh_status: 'operationId worker',
  dsh_result: 'operationId worker',
  dsh_logs: 'limit operationId worker',
  dsh_cancel: 'operationId timeoutMs worker',
  dsh_usage: 'day model root type',
  dsh_worktree: 'action confirm files operationId worker',
  dsh_batch: 'autoClose budget concurrency cwd goal isolation permission retries tasks! timeoutMs waitFor workspace',
  dsh_policy: 'cwd hook',
  dsh_orchestrate:
    'autoClose budget compactTools concurrency cwd! goal! independentReview isolation maxRevisions permission planner retries tasks timeoutMs waitFor workspace',
  dsh_workflow: 'action feedback task timeoutMs waitFor workflowId',
  dsh_permissions: '',
  dsh_approvals: 'worker',
  dsh_decide_approval: 'decision! id! reason',
}
const rpc = (method, params) => handleJsonRpc({ jsonrpc: '2.0', id: 1, method, params }, {})
test('the public bridge tool inputs and supported MCP revisions remain compatible', async () => {
  for (const protocolVersion of ['2025-06-18', '2025-03-26', '2024-11-05']) {
    const { result } = await rpc('initialize', { protocolVersion })
    assert.equal(result.protocolVersion, protocolVersion)
    assert.equal(result.serverInfo.version, PACKAGE_VERSION)
    assert.equal(result.serverInfo.name, 'dsh-codex-subagent')
  }
  const {
    result: { tools },
  } = await rpc('tools/list')
  assert.equal(tools.length, Object.keys(contract).length)
  assert.equal(new Set(tools.map((t) => t.name)).size, tools.length)
  for (const { name, inputSchema: schema } of tools) {
    assert.equal(schema.type, 'object')
    assert.equal(schema.additionalProperties, false)
    assert.equal(
      Object.keys(schema.properties)
        .sort()
        .map((k) => k + (schema.required?.includes(k) ? '!' : ''))
        .join(' '),
      contract[name],
      name,
    )
  }
  const props = (name) => tools.find((t) => t.name === name).inputSchema.properties
  assert.deepEqual(props('dsh_batch').waitFor.enum, ['all', 'any', 'first_success'])
  assert.deepEqual(props('dsh_workflow').action.enum, ['status', 'accept', 'revise', 'resume', 'cancel'])
  assert.deepEqual(props('dsh_batch').tasks.items.required, ['name', 'message'])
  assert.equal((await rpc('prompts/list')).result.prompts[0].name, 'orchestrate')
})
test('model selection is scoped to an agent on both host families and never updates defaults', async () => {
  for (const legacy of [true, false]) {
    const calls = []
    const target = legacy ? {} : { model: { select: (s) => calls.push(s) } }
    const service = {
      agents: {
        serializeImageAdmission: (agent, fn) => fn(),
        selectForNextRequest: (a, s) => {
          assert.equal(a, target)
          calls.push(s)
        },
      },
      selectModel: () => assert.fail('controller changes the global default'),
      resolveAgent: async () => ({ agent: target }),
    }
    const ctx = {
      get: (n) =>
        ({
          sessionController: service,
          agentDefaultModel: { saveSelection: () => assert.fail('global write') },
          llm: { isModelInCatalog: async (_, m) => m !== 'bad', resolveCallConfig: (s) => s },
        })[n],
    }
    await assert.rejects(applyModelSpec(ctx, 's', 'p/bad'), /unavailable/)
    const selected = await applyModelSpec(ctx, 's', 'p/good', 'high')
    assert.deepEqual(calls, [{ provider: 'p', model: 'good', reasoningEffort: 'high' }])
    assert.deepEqual(selected, calls[0])
    delete service.agents
    delete target.model
    await assert.rejects(applyModelSpec(ctx, 's', 'p/good'), /session-local/)
  }
})
