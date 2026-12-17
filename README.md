# dsh-subagent-bridge

> Delegate tasks to DeepSeek Harness from Codex, Claude Code or another MCP client. Track progress and review the results.

[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![dsh](https://img.shields.io/badge/DSH-%5E0.2.1--0%20%7C%7C%20%5E0.3.0--rc.1-2f6fed)](https://github.com/deepseek-ai/deepseek-harness)

[中文说明](README.zh-CN.md)

**[Version 1.0.0](https://www.npmjs.com/package/dsh-subagent-bridge/v/1.0.0)** includes the task panel, model routing and optional Codex hooks. Existing users should read the [upgrade notes](#upgrade-notes).

The plugin runs inside the Harness host and exposes a loopback MCP endpoint. It uses the host’s session, model and workspace services without reading DSH credentials.

## Orchestration mode

Choose **Tasks → 模型分工** in the DSH composer. Keep planning and acceptance in your current Codex conversation and choose DSH execution models once. After connecting the MCP server below, select **Codex Hook → 一键配置** in the local panel and review both hooks in **Codex Settings → Hooks** or CLI `/hooks`. The default mode is **auto**. Ask for development work in plain language. Without the hook, request orchestration explicitly or select the MCP prompt `orchestrate`. No personal skill is required.

[Routing, workflows, task panel, budgets and Git isolation](ORCHESTRATION.md#english)

## Highlights

- **One tool call, one answer.** `dsh_task` opens a session, delivers the message, blocks until the turn ends, and returns only the final assistant text.
- **Parallel workers.** `dsh_spawn` returns immediately; `dsh_wait` blocks until any of them settles.
- **Per-call model and project.** Pin a worker to `provider/model` and file it under a named workspace without touching profile defaults.
- **Queue or steer.** Choose whether a follow-up waits for the running turn or is inserted into it.
- **Unattended by default.** Workers are told to assume a reasonable default instead of stopping to ask.
- **Session isolation.** Dispatch, questions and results stay within Bridge-managed worker sessions.

## Requirements

- DeepSeek Harness `^0.2.1-0 || ^0.3.0-rc.1`.

## Install

```bash
git clone https://github.com/Dogtiti/dsh-subagent-bridge
```

Open **Plugins → Add** in DSH and pick that directory. On start the plugin listens on `127.0.0.1:47821` and writes the endpoint file:

```json
{
  "url": "http://127.0.0.1:47821/mcp/<token>",
  "port": 47821,
  "token": "<token>",
  "pid": 12345,
  "startedAt": "2026-10-22T12:30:00.000Z"
}
```

`~/.dsh/bridge/endpoint.json`, directory `0700`, file `0600`.

## Connect

### Codex

```bash
codex mcp add dsh-bridge --url "$(node -p "require(process.env.HOME+'/.dsh/bridge/endpoint.json').url")"
codex mcp list                # verify
```

To disconnect later, run `codex mcp remove dsh-bridge`.

The desktop app and the CLI share `~/.codex/config.toml`, so both see it. The token lives in the URL path, so no environment variable is needed — the desktop app cannot receive custom ones when launched from Finder. `Authorization: Bearer <token>` works too.

### Claude Code

```bash
claude mcp add --transport http dsh-bridge "$(node -p "require(process.env.HOME+'/.dsh/bridge/endpoint.json').url")" --scope user
```

## Usage

```js
// Synchronous: wait for the turn, get the answer
dsh_task({ prompt: "Review the error handling in src/bridge.ts", cwd: "/repo" })

// Dispatch in parallel. Handle the first result or question, then wait for remaining workers.
dsh_spawn({ task_name: "audit_api", message: "…", cwd: "/repo" })
dsh_spawn({ task_name: "audit_ui",  message: "…", cwd: "/repo" })
dsh_wait({ targets: ["audit_api", "audit_ui"], timeoutMs: 240000 })

// Continue an existing worker
dsh_followup({ worker: "audit_api", message: "Expand item 3 and attach a patch" })
```

## Tools

| Tool | Purpose |
| --- | --- |
| `dsh_policy` / `dsh_orchestrate` / `dsh_workflow` | Read policy, start orchestration and verify outcomes |
| `dsh_batch` | Schedule independent or dependent tasks |
| `dsh_status` / `dsh_result` / `dsh_logs` | Check progress, results and activity |
| `dsh_cancel` / `dsh_worktree` / `dsh_usage` | Cancel work, inspect isolated changes and estimate spending |
| `dsh_task` | Synchronous dispatch: create session, deliver, block to end of turn, return the final answer, plus `operationId`, `requestId`, `usage` and the model the worker actually used |
| `dsh_spawn` | Asynchronous dispatch: returns `task_name` + `sessionId` immediately |
| `dsh_followup` | Another round on an existing worker, reusing its context |
| `dsh_wait` | Wait on several workers at once; returns when any reaches a terminal state |
| `dsh_close` | Close a worker and free its slot (the session stays) |
| `dsh_answer` | Answer a worker's question (limited — see below) |
| `dsh_list_workers` | List workers started by this bridge and their live status |
| `dsh_dispatch` | Deliver one message to a Bridge-created session and return `requestId` and `seqAtDispatch` |
| `dsh_read_result` | Long-poll the assistant text produced after `seqAtDispatch` |
| `dsh_list_sessions` | List session metadata only (id, title, cwd, running, last activity) |

Starting in RC6, MCP lists, continues, targets and forks only sessions created by this Bridge. Earlier records without proof of creation retain their saved receipts. Start a new worker if the session is offline or a user has continued it in DSH. Answer a pending question before closing a worker or dispatching another task to it. `dsh_read_result` returns text within retained dispatch windows. Workflows reuse matching DSH projects by default. Pass `workspace: true` to create one.

Startup claims exclusive access to the endpoint and worker files and binds the port before restoring jobs. Conflicts leave the running endpoint intact. Back up and inspect the worker file if the plugin reports an unreadable or unsupported format.

### Model

```js
dsh_task({ prompt: "…", model: "zai-coding-cn/glm-5.3", reasoningEffort: "max" })
dsh_spawn({ task_name: "review", message: "…", model: "opencode-go/deepseek-v4.1-flash" })
```

- `provider/model`; a bare model id keeps the current default provider.
- `reasoningEffort` is optional and model-dependent.
- Omitted means the session is untouched.
- The switch happens before the first prompt, so the worker's first turn already runs on it, and the profile default model is not modified.

### Team mode

`dsh_task` and `dsh_spawn` accept `team: true` to enable DSH Team mode on the worker's root session before its first message, so the worker starts with the shared task board and teammate tools. It requires a Host that composes `@deepseek-ai/dsh-agent-team`; without it the call fails with an explicit error instead of silently degrading. `dsh_followup` keeps the worker's existing mode.

### Workspace

DSH groups sessions into projects; a new session lands under "Ungrouped" unless its directory is already a project.

```js
dsh_task({ prompt: "…", cwd: "/repo/clawer", workspace: true })    // create, titled after the directory
dsh_spawn({ task_name: "w1", message: "…", cwd: "/repo/clawer", workspace: "Clawer" })
dsh_task({ prompt: "…", cwd: "/repo/clawer" })                     // reuse only
```

Missing directories are created first (registration requires an existing directory). An existing project is reused without retitling. The result carries `workspace: { id, title, path }`. A failure here never fails the dispatch.

### Queue or steer

DSH's "sending while busy" has exactly two behaviours:

| `mode` | Behaviour |
| --- | --- |
| `queue` (default) | Wait for the current turn, then deliver as a new turn |
| `steer` | Insert into the current turn; the model sees it at the next step |

```js
dsh_followup({ worker: "w1", message: "Only touch files under src from here", mode: "steer" })
```

Two measured facts:

1. **`steer` does not interrupt a running tool call.** A worker inside `sleep 90` only sees the message when that call returns (70s in our test). Stopping it is the UI's cancel action, not a delivery mode.
2. **`steer` does not open a new turn** — the turn number stays the same, so the bridge waits for the *current* turn to end. Waiting for the next one blocks until the timeout.

`dsh_task` refuses a running session unless `mode: "steer"` is given, and the error message says so. A steered reply shares the turn with the original task, so the bridge anchors the answer on its own user message rather than the turn's last assistant text.

### Unattended workers

A worker that calls `ask_user_question` waits for a human. When the caller is another agent, nobody is there. So the bridge appends a standing instruction to every delegated task:

```
(If information is missing, or a choice between options is required, pick the most
 reasonable default, finish the task, and state the assumption in one line. Do not
 hand the decision back to the user and do not call ask_user_question.)
```

On by default (`assumeDefaults: false` disables it). Batch and orchestration workflows skip this instruction, as do prompts that already mention `ask_user_question`.

Replace the wording with `assumptionPolicy` — Chinese, for instance:

```yaml
config:
  assumptionPolicy: "如果缺少必要信息，直接采用最合理的默认做法做完，并在结果里用一行说明你的假设。"
```

### Questions (`pendingQuestion`)

If a worker does ask, `dsh_wait` reports it:

```jsonc
{
  "status": { "w1": "running" },
  "pendingQuestion": {
    "callId": "call_abc",
    "questions": [{ "id": "mode", "question": "Which mode?", "options": [{ "label": "Fast" }] }]
  },
  "next": "blocked on a question: answer it with dsh_answer, or call dsh_wait again"
}
```

`dsh_answer({ worker, answers: [{ id: "mode", selected: ["Fast"] }] })` submits a batch.

**Host compatibility**  The bridge can answer an open question when the host sends it to the bridge listener. Otherwise it tries the continued-question API. Use DSH if it returns `answered: false`.

## Upgrade notes

When upgrading from `0.24.x` or an earlier release candidate, let active tasks finish and back up `workers.json`. Back it up again before a rollback because older versions can overwrite workflow history.

RC6 and RC7 could report `interrupted` when DSH added workspace instructions, runtime context, a skill catalog or time information. This was fixed in RC8. Check the DSH session and file changes before retrying an affected task. The worker may have continued.

- **Dispatch direction.** Codex and Claude Code can still send work to DSH over MCP with `dsh_dispatch`. RC7 removes the reverse tools `codex_dispatch` and `claude_dispatch` that launched local CLIs. The plugin ignores their settings. You can remove any manually copied `delegate-to-external-agent` skill.
- **Connections and history.** Keep the port and endpoint file to reuse your existing MCP connection. Use `dsh_wait` to read saved results. Start a new worker if the bridge cannot verify that it created an older session.
- **Task panel.** New installations enable the panel by default. If the Tasks button is missing in the DSH composer after upgrading, add `dashboard: true` to the plugin's `config` and reload the plugin.
- **Automatic orchestration.** Install or update the optional Codex hooks in the task panel, then review and trust the commands in Codex. Upgrading the plugin alone leaves Codex settings unchanged.

## Configuration

```yaml
- insert:
    - id: subagent-bridge
      name: 'dsh-subagent-bridge'
      config:
        port: 47821
        dashboard: true
```

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Master switch; when off, no listener and no endpoint file |
| `port` | `47821` | Loopback port; fixed so the client URL survives restarts |
| `orchestrator.mode` | `auto` | Codex policy. Choose `auto`, `manual`, `strict` or `off`. Automatic activation requires trusted hooks. |
| `dashboard` | `false`, enabled by the bundled patch | Show an owner-only task panel in the DSH composer |
| `endpointFile` | `~/.dsh/bridge/endpoint.json` | Where the endpoint and token are written |
| `maxResultChars` | `20000` | Cap on a single result payload (the head is kept) |
| `taskTimeoutSeconds` | `240` | `dsh_task` wait cap (client may override, max 240) |
| `assumeDefaults` | `true` | Append the decide-and-continue instruction |
| `assumptionPolicy` | *(empty)* | Replacement text for the instruction; empty uses the built-in English default |
| `workersFile` | `~/.dsh/bridge/workers.json` | Worker registry (`0600`), written to a temp file and renamed so a crash cannot truncate it |
| `maxHops` | `1` | Legacy compatibility. Zero disables dispatch. Positive values allow dispatch to DSH. |
| `dispatchPerMinute` | `10` | Dispatches allowed per window |
| `dispatchWindowMs` | `60000` | Window length |
| `maxWorkers` | `12` | Global worker cap |
| `workerTtlMs` | `86400000` | Records stop counting once stale |
| `waitTimeoutMs` | `240000` | Default `dsh_wait` timeout |
| `readWaitSeconds` | `45` | Default `dsh_read_result` long-poll |

If the port is busy, the host logs a startup warning and preserves the existing endpoint file.

## Guardrails

**Rate.** `dispatchPerMinute` (default 10) catches bursts and tight retry loops:

```
rate limit: 10 dispatches per 60s reached; retry in 23s
```

**Slots.** 12 workers in one global pool, shared by every working directory. A finished worker keeps its slot until `dsh_close`; records older than 24h stop counting. Blocking `dsh_task` calls are registered but do not consume a slot.

**Workspaces.** `workspaceRegistry.create` dedupes by canonical path only, so several projects may share one title. A create whose title already names a different directory is refused instead: the worker stays ungrouped and the result carries `workspace: { skipped: true, reason: 'duplicate-title', title, existingPath, path }`. Reusing the project that owns the directory is unaffected.

**Persistence.** `workers.json` keeps the registry and each turn's baseline: workers survive a restart, finished ones replay their cached answer, cold sessions report `offline`, and the retention target is 200 records. Active work and unresolved worktrees can exceed that target.

**Security.** Loopback only; every request needs the token in the path or a bearer header, compared in constant time; the token is generated once and persisted. Holding the endpoint file is equivalent to being able to send messages to sessions — keep its `0600`/`0700` permissions. DSH's own sandbox and approval rules still apply to anything delivered.

## How it works

```
Codex / any MCP client
  │  POST /mcp/<token>   JSON-RPC (stateless, single JSON response)
  ▼
dsh-subagent-bridge (inside the host process)
  · node:http on 127.0.0.1:47821
  · initialize / tools/list / tools/call / ping
  · sessionController.prompt({ sessionId, requestId, mode, content })
  · sessions.get(id).snapshotEvents() to read text back
```

The protocol is a stateless subset of streamable HTTP: each POST returns one `application/json` body and nothing is pushed, so results are collected by long polling. The server stops waiting the moment the client disconnects.

## Optional skill

Automatic orchestration uses MCP and Codex hooks without requiring a personal skill. For skill-based delegation, the repository includes `deepseek-worker`.

```bash
mkdir -p ~/.codex/skills && cp -R skills/deepseek-worker ~/.codex/skills/
```

## Compatibility

- DSH `^0.2.1-0 || ^0.3.0-rc.1` (`engines.dsh`).
- MCP protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`; unknown versions fall back to the newest.
- Model selection is scoped to a worker. The 0.2 adapter depends on the host’s `selectForNextRequest` method. The 0.3 adapter uses `agent.model.select`. If the only available selector saves profile defaults, routing stops.

## Reliability and recovery

- Every prompt records its session and request ID before dispatch. A lost response is reported as an unknown outcome; inspect `dsh_list_workers` and the existing session before retrying. Explicit refusals restore the previous worker state and do not consume a new slot.
- Closing releases a slot. A follow-up can reopen the worker after capacity checks; a close during preparation prevents that pending prompt from being sent.
- Cancelling `dsh_task` cancels its wait, not necessarily the Host's ongoing turn. Use `dsh_wait` to inspect the existing task rather than dispatching it again.
- Result cursors cannot read assistant text before this bridge's first dispatch to the session. Later cursors can still revisit earlier bridge-dispatched results.

## Development

Run `npm run pack:release` to create the installable archive in `output/`. Release builds version their internal module paths to avoid stale imports when the host reloads the entry. If the host keeps the old entry, restart DSH and check the MCP handshake or `dsh_policy` version. After `npm run test:compat`, keep both archives in `output/` and run `node integration/upgrade.mjs 0.24.0` to exercise in-process upgrade, reload, rollback and uninstall in a temporary repository directory.

```bash
npm test
npm run test:compat
npm run test:codex
```

`npm test` exercises the bridge and the MCP tool contract. `npm run test:compat` installs isolated DSH test packages under `node_modules`. It runs a Hook, loopback MCP, fallback, independent review and revision with session and model components from 0.2.1-rc.5, 0.3.0-rc.1 and 0.3.0-rc.2. Desktop transport and provider replies are simulated. No model account is required. The optional `npm run test:codex` requires the local Codex CLI. It checks installation, trust status and removal in an isolated user directory.

```
index.js              wiring: apply() + re-exports
src/constants.js      versions, limits, policy text
src/utils.js          JSON-RPC helpers, argument validation, sleep
src/settings.js       defaults and config resolution
src/tools.js          tool schemas
src/policy.js         the standing instruction
src/questions.js      ask_user_question takeover and reporting
src/sessions.js       session reads, waits, model and workspace placement
src/guards.js         dispatch rate limits
src/registry.js       worker registry persistence and capacity
src/workflows.js      dependencies, ownership, revisions and review
src/routing.js        project settings, model candidates and costs
src/tracking.js       operation boundaries and usage
src/worktrees.js      isolated Git changes
src/checks.js         observed test and build outcomes
src/codex-hooks.js    Codex hook configuration
panel/                local task dashboard
src/http.js           loopback server, JSON-RPC, tool dispatch
src/api.js            the bridge API the tools call
```

Tests cover the MCP contract, concurrent dispatch, questions, manual takeover, routing, cancellation, recovery, upgrades and port conflicts.

## Related

| Plugin | Description |
| --- | --- |
| **dsh-subagent-bridge** (this repo) | Send tasks to DSH workers over MCP and review the results in the calling agent |
| [dsh-predict](https://github.com/Dogtiti/dsh-predict) | Predicts the next instruction as placeholder text; `Tab` accepts |
| [dsh-input-history](https://github.com/Dogtiti/dsh-input-history) | `↑` / `↓` in the composer to recall previous messages |
| [dsh-quota-meter](https://github.com/Dogtiti/dsh-quota-meter) | Provider quota next to the model picker |
| [dsh-provider-icons](https://github.com/Dogtiti/dsh-provider-icons) | Provider logos next to model names |

## License

MIT © [Dogtiti](https://github.com/Dogtiti)
