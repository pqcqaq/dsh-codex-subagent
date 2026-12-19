# dsh-codex-subagent

[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![dsh](https://img.shields.io/badge/DSH-%5E0.2.1--0%20%7C%7C%20%5E0.3.0--rc.1-2f6fed)](https://github.com/deepseek-ai/deepseek-harness)
[![npm](https://img.shields.io/npm/v/@pqcqcqc/dsh-codex-subagent)](https://www.npmjs.com/package/@pqcqcqc/dsh-codex-subagent)

A DeepSeek Harness subagent bridge for Codex, developed independently from `dsh-subagent-bridge`.

**[English](README.md) · [中文](README.zh-CN.md)**

**Install:** [quick start from npm](INSTALL.md) · [中文安装教程](INSTALL.zh-CN.md) · **Changelog:** [CHANGELOG.md](CHANGELOG.md)

![dsh-codex-subagent architecture: Codex delegates work over loopback MCP to a DSH plugin, which runs parallel workers inside DeepSeek Harness](docs/assets/architecture-en.svg)

## Origin and project identity

This project is based on and is a secondary development of **[Dogtiti/dsh-subagent-bridge](https://github.com/Dogtiti/dsh-subagent-bridge)**, using its v1.0.0 implementation as the starting point. The original project was created by [Dogtiti](https://github.com/Dogtiti) and is licensed under the MIT License. We thank the original author for the design and implementation that made this derivative possible.

**[pqcqaq/dsh-codex-subagent](https://github.com/pqcqaq/dsh-codex-subagent)** is a separate, independently maintained project. It is **not** the upstream `dsh-subagent-bridge` project and is **not** an official release by Dogtiti. Since 2.0 it has been rewritten in strict TypeScript and substantially extended with its own package and plugin identity, native DSH settings page, CLI installer and management commands, permission presets, Codex-routed approvals, and state/config formats. The two projects are not drop-in compatible; see the [upgrade notes from 1.x](#upgrade-notes-from-1x) when moving from the old package.

This repository retains the original copyright and MIT license notice in [LICENSE](LICENSE). Issues and contributions for this derivative should be directed to [pqcqaq/dsh-codex-subagent](https://github.com/pqcqaq/dsh-codex-subagent/issues), not to the upstream project.

A local MCP server hosted by a DSH plugin. Codex (or Claude Code) hands a self-contained task to DeepSeek Harness and gets the finished answer back in one tool call; several workers can run in parallel, each on its own model and project. The plugin also ships a task panel, model routing, optional Codex hooks, a CLI installer, and — new in 2.0 — DSH permission presets with Codex-routed tool approvals.

**Version 2.0** is the TypeScript rewrite. It keeps the 1.0 behaviour and adds the CLI installer, permission presets and approval routing. Names, state locations and the default port changed; existing users should read the [upgrade notes](#upgrade-notes-from-1x).

## Highlights

- **One call, one answer.** `dsh_task` opens a DSH session in `cwd`, delivers the prompt verbatim as a user message, waits for the turn to finish and returns the answer, usage and the files it touched.
- **Parallel workers.** `dsh_spawn` returns immediately; `dsh_wait` blocks until any worker finishes; `dsh_followup` reuses an existing conversation.
- **Model and project per call.** `model` overrides the project routing for one worker; `cwd`, `workspace`, `agent_preset` and `type` pick where and how it runs.
- **Queue or steer.** `dsh_followup` queues another turn; `mode: "steer"` delivers into the running turn.
- **Unattended by default.** A worker only asks when it cannot safely proceed and reports the assumptions it made.
- **Permissions and approvals.** Choose a DSH permission preset per worker, and let the bridge pause a worker for tool approval so the caller can allow or reject it.
- **Team mode and orchestration.** Optional DSH Team tools, a project policy, a local task panel, and `dsh_batch` / `dsh_orchestrate` / `dsh_workflow` for dependency graphs with verification.
- **Session isolation.** Workers only see sessions created by this bridge; ownership checks run before every read, dispatch or cancel.
- **Native DSH settings page.** Configure routing, budgets and advanced options directly in DSH Settings. Providers, models, reasoning efforts, projects, currencies and modes come from live catalogs or fixed choices, so there is no hand-typed model id.

## Requirements

- DeepSeek Harness `^0.2.1-0 || ^0.3.0-rc.1` (both the 0.2 and 0.3 model-selection APIs are supported).
- A standalone Node.js 20 or newer. Node 22+ is recommended, and the Codex hook runtime prefers a standalone Node 22+ install over the DSH Electron runtime.
- Codex CLI/desktop for the MCP registration and the optional hooks. Claude Code works as an MCP client too.

## Install

### Install from npm (recommended)

The published package is self-contained: no clone or local build is required.

```bash
npm install -g @pqcqcqc/dsh-codex-subagent
dsh-codex-subagent install
```

Restart DSH Desktop and Codex after `install`, trust the hooks when Codex asks, then run `dsh-codex-subagent doctor`. See the **[installation guide](INSTALL.md)** for prerequisites, `npx` usage, updates, uninstall, and troubleshooting.

### Option A — CLI installer from a source checkout

The installer does the DSH plugin registration, the MCP registration, the hook installation and the health checks that used to be manual steps. Build from a checkout, then run `install`:

```bash
git clone https://github.com/pqcqaq/dsh-codex-subagent.git
cd dsh-codex-subagent
npm install
npm run build
node dist/src/cli.js install
```

`install` uses these defaults:

- DSH home: `$DSH_HOME`, else `~/.dsh`; profile: `desktop`; Codex home: `$CODEX_HOME`, else `~/.codex`.
- Bridge state directory: `~/.dsh/codex-subagent/` (`endpoint.json`, `workers.json`, `install.json`).
- A loopback port that starts at **47831**, keeps the port of a live endpoint if there is one, and otherwise picks the first free port in the next 200 ports (then an ephemeral port). The selected port is persisted in the profile's `cordis.patch.yml` row.
- The MCP server name **`dsh-codex-subagent`** in `$CODEX_HOME/config.toml`.
- Two Codex command hooks (`UserPromptSubmit`, `PreToolUse`) in `$CODEX_HOME/hooks.json`, backed by a generated runtime under `$CODEX_HOME/dsh-codex-subagent/`.

What the command changes:

1. Copies the self-contained build into `<dsh-home>/profiles/<profile>/node_modules/dsh-codex-subagent`.
2. Adds the package to the profile `package.json` (`dependencies` and `dsh.profile.bundles`) and upserts the `cordis.patch.yml` row `id: codex-subagent`, `name: dsh-codex-subagent` with `port`, `dashboard: true`, `endpointFile` and `workersFile`.
3. Generates (or reuses) the loopback token, creates the state directory with mode `0700`, seeds `endpoint.json` (mode `0600`) and an empty `workers.json` when missing.
4. Registers the Codex MCP server and, unless skipped, merges the two hooks into `hooks.json` — other entries are preserved.
5. Writes a backup of every file it touches first and rolls back if any step fails. Backups and legacy bridge data are kept.

Then:

1. Restart DSH Desktop (or reload the desktop profile) so the plugin row loads.
2. Restart Codex so it picks up the MCP server and hooks, and trust the hooks when prompted (Codex Settings → Hooks, or `/hooks`).
3. Run `dsh-codex-subagent doctor` (or `node dist/src/cli.js doctor`). To put the command on `PATH`, run `npm link` from the checkout once; the package exposes both `dsh-codex-subagent` and `dsh-subagent`.

Common `install` options:

| Option | Effect |
|---|---|
| `--port <port>` | Loopback port (1–65535). Default: keep a live endpoint, else 47831. |
| `--no-hooks` | Do not install or modify Codex hooks. |
| `--no-mcp` | Do not register the MCP server in Codex `config.toml`. |
| `--replace` | Replace an existing install/payload and retire a legacy `dsh-subagent-bridge` registration (profile entries, cordis row, legacy MCP server and hooks). |
| `--force` | Overwrite the payload and regenerate the endpoint even when the install looks healthy. |

### Option B — add the plugin in DSH

```bash
npm install
npm run build
```

In DSH open **Plugins → Add** and pick the checkout root (or the self-contained `dist/` directory). The bundled `cordis.patch.yml` inserts the row `id: codex-subagent`, `name: dsh-codex-subagent` with `port: 47821` and `dashboard: true`.

A manual plugin install listens on **47821** by default; the CLI installer deliberately probes from **47831** so it does not collide with the bridge it replaces, and persists whichever port it selected in the profile config. Either way the endpoint file is `~/.dsh/codex-subagent/endpoint.json`. Dashboard access is limited to the host's owner; restart DSH after adding the plugin. For a DSH profile other than `desktop`, pass `--profile <name>` to the CLI commands.

### CLI reference

`dist/src/cli.js` is the entry point behind both bin names. Global options (accepted before or after a subcommand):

| Option | Meaning |
|---|---|
| `--json` | Print machine-readable JSON. Errors are written to stderr as one JSON line (`{ "ok": false, "error": "…" }`). |
| `--dsh-home <dir>` | DSH home directory (default `$DSH_HOME` or `~/.dsh`). |
| `--profile <name>` | DSH profile to manage (default `desktop`). |
| `--codex-home <dir>` | Codex home directory (default `$CODEX_HOME` or `~/.codex`). |
| `--state-dir <dir>` | Bridge state directory (default `<dsh-home>/codex-subagent`). |
| `--endpoint-file <file>` | Bridge endpoint file (default `<state-dir>/endpoint.json`). |
| `--mcp-name <name>` | MCP server name in Codex `config.toml` (default `dsh-codex-subagent`). |
| `--package-root <dir>` | Package root containing `dist/` (default: this build). |
| `--timeout <seconds>` | Seconds to wait for an MCP tool call (default 300; must be in (0, 3600]). |
| `-V, --version` | Print the CLI version. |

| Command | What it does |
|---|---|
| `install` | Install or update the plugin and register the Codex MCP server + hooks. Options above. |
| `status` | Show install, endpoint, Codex MCP/hook and legacy registration status. Exit code 1 unless installed. Never prints the token. |
| `doctor` | End-to-end checks: Node version, payload, profile dependency/bundle, cordis row and its config, endpoint file/liveness, MCP registration, hooks, legacy row. Exit code 1 if any check fails. |
| `uninstall [--force]` | Back up and remove the hook handlers and runtime, MCP registration, cordis row, profile dependency/bundle, payload, `endpoint.json` and `install.json`. Keeps `workers.json` (workers, preferences, history, approval audit), backups and legacy bridge data. Refuses while a live endpoint answers unless `--force` is passed. |
| `tools [name]`, alias `tool` | List the 23 MCP tools, or show one tool's description, aliases, schema flags and input schema. |
| `call <tool> --args '<json>' [--raw]` | Call any bridge tool with a JSON arguments object. `--raw` adds the raw JSON-RPC result to `--json` output. |
| `mcp-call <method> [--params '<json>']` | Send a raw JSON-RPC method (for example `ping` or `tools/list`) to the running bridge. |
| `dsh_<tool>` | Shortcut command for each MCP tool (for example `dsh_task`), with schema flags generated from its input schema. See below. |

Every `dsh_*` tool has a shortcut command with an optional lowercase alias — `dsh_task`/`task`, `dsh_spawn`/`spawn`, `dsh_followup`/`followup`, `dsh_close`/`close`, `dsh_answer`/`answer`, `dsh_list_workers`/`list-workers`, `dsh_dispatch`/`dispatch`, `dsh_wait`/`wait`, `dsh_read_result`/`read-result`, `dsh_list_sessions`/`list-sessions`, `dsh_result`/`result`, `dsh_logs`/`logs`, `dsh_cancel`/`cancel`, `dsh_usage`/`usage`, `dsh_worktree`/`worktree`, `dsh_batch`/`batch`, `dsh_policy`/`policy`, `dsh_orchestrate`/`orchestrate`, `dsh_workflow`/`workflow`, `dsh_permissions`/`permissions`, `dsh_approvals`/`approvals`, `dsh_decide_approval`/`decide-approval`. `dsh_status` has no alias because `status` is the installer's command. Each shortcut accepts `--args '<json>'`, `--raw` plus per-schema flags: boolean properties become `--flag`, numbers `--n <n>`, strings and enums `--name <value>` (enums validated), arrays are repeatable and accept comma-separated values or a JSON array, objects take JSON. Per-schema flags override keys from `--args`. For example:

```bash
dsh-codex-subagent status --json
dsh-codex-subagent doctor
dsh-codex-subagent tools dsh_task
dsh-codex-subagent dsh_status --worker api
dsh-codex-subagent task --prompt "Summarize README.md" --cwd D:\\repo
dsh-codex-subagent call dsh_task --args '{"prompt":"Summarize README.md","cwd":"D:\\\\repo"}'
dsh-codex-subagent mcp-call ping --json
```

Exit codes: `0` success; `1` failure, tool error, `status` for a not-installed profile, or `doctor` with a failed check. Tool calls go to the already running bridge over its authenticated loopback JSON-RPC endpoint; the CLI reads the token from the endpoint file and never prints it or accepts it in argv. With `--json`, a tool call prints `{ ok, tool, isError, text, result? }`.

## DSH settings page

After restarting DSH and loading the plugin, open **Settings → Codex Subagent**. The page is registered through DSH's `settings.section` slot. It stays available when the bridge is switched off, so you can enable it again from here.

![The native Codex Subagent settings page in DSH: catalog-backed model selectors, bridge and approval switches, and budget controls](docs/assets/settings-en.svg)

- **Bridge & approvals**: enable the bridge, show the task link beside the composer, and route DSH approval requests to Codex.
- **Model routing**: choose Auto, Manual, Strict or Off with radio cards. Planner and main executor models come from the providers and models registered in DSH; reasoning-effort choices are limited to the efforts each model actually supports. Per-task-type routes, concurrency, revision rounds, tool set, independent review and escalation are all edited here.
- **Budget**: currency comes from the standard currency list; leave daily or per-task budget empty for no limit.
- **Advanced**: port, timeouts, concurrency limits, rate limits, retention and the default-assumptions policy. The worktree root is resolved from the environment and installation and shown read-only.

The page saves through `configEditor` to the current profile's `codex-subagent` entry and hot-reloads the plugin; there is no YAML to edit by hand. Writes use an optimistic revision check, so an edit made elsewhere produces a refresh prompt instead of being overwritten. The legacy local dashboard settings use the same catalog-backed model and reasoning-effort selects.

Hot reload happens inside the same DSH Host process; the Host is not restarted. The plugin hands its running workers, session references, unanswered questions and pending approvals to the replacement instance, so after saving settings you can keep using the same worker names with `dsh_answer`, `dsh_decide_approval`, `dsh_wait` and result tools. Those waiters are terminated only when the Host process really exits or the plugin is disabled or removed. A brief MCP reconnect while the new instance starts listening is expected.

## Connect Codex

`dsh-codex-subagent install` registers the server automatically:

```toml
# $CODEX_HOME/config.toml (normally ~/.codex/config.toml)
[mcp_servers.dsh-codex-subagent]
url = "http://127.0.0.1:47831/mcp/<token>"
```

For a manual plugin install, add the server yourself with the `url` from `~/.dsh/codex-subagent/endpoint.json`:

```bash
codex mcp add dsh-codex-subagent --url "http://127.0.0.1:<port>/mcp/<token>"
```

For Claude Code:

```bash
claude mcp add --transport http dsh-codex-subagent "http://127.0.0.1:<port>/mcp/<token>" --scope user
```

The endpoint file is written by the plugin when it starts and looks like this:

```json
{
  "url": "http://127.0.0.1:47831/mcp/<token>",
  "port": 47831,
  "token": "<token>",
  "pid": 1234,
  "startedAt": "2026-01-01T00:00:00.000Z"
}
```

The directory is `0700` and the file `0600`. After installing, run `dsh-codex-subagent status` to confirm that the endpoint is reachable and the MCP URL matches. If you add the plugin by hand, use the URL from this file; do not reuse an old bridge's URL.

## Codex hooks

The hook helpers are optional: without them the MCP tools still work; they only add the policy lookup that Codex performs before a turn and before a tool call.

- `dsh-codex-subagent install` writes two command hooks to `$CODEX_HOME/hooks.json`: `UserPromptSubmit` (policy lookup, title “DSH · 读取编排策略”) and `PreToolUse` (title “DSH · 检查执行方式”; matches `Bash`, `apply_patch`, `Edit`, `Write`, `spawn_agent`, `Agent` and `mcp__.+__dsh_(spawn|task|dispatch|batch|followup)`). It keeps every other entry and backs up the previous file.
- The generated runtime lives in `$CODEX_HOME/dsh-codex-subagent/`; on Windows a `dsh-codex-hook.cmd` wrapper is used so the hook does not depend on the DSH Electron runtime.
- The hook handlers carry the `--dsh-bridge-hook-v1` argv marker, kept from 1.0 on purpose: both the old and new bridge folders are inspected so a first install replaces stale legacy hooks instead of leaving duplicates behind.
- Review and trust both hooks in Codex Settings → Hooks or with `/hooks` after installing. Wait for a plugin update: `status` and `doctor` report hooks as `stale`/failed when the runtime no longer matches; re-run `install` to refresh them.
- `dsh-codex-subagent uninstall` removes only bridge-owned hooks and their runtime. `--no-hooks` skips hook installation entirely.
- Tool approvals from DSH are bridged over the MCP connection, not through hooks; see [Permissions and approvals](#permissions-and-approvals).

## Use

A task is a self-contained work order: the prompt is delivered verbatim as a normal user message, so include the goal, the scope and the acceptance criteria. Do not mention your own tools or role framing — the worker has none of them.

```js
// One call, one answer.
dsh_task({
  prompt: "Fix the failing login test in src/login.ts. Acceptance: `npm test -- login` passes; report the files changed and the command output.",
  cwd: "/work/shop",
})

// Two workers in parallel; collect both before ending the turn.
dsh_spawn({ task_name: "api",  message: "Add the /orders/:id/refund endpoint and tests…", cwd: "/work/shop" })
dsh_spawn({ task_name: "web",  message: "Add the refund button to OrderDetail…",        cwd: "/work/shop" })
dsh_wait({ targets: ["api", "web"], timeoutMs: 240000 })

// Continue the same conversation.
dsh_followup({ worker: "api", message: "Address the review comment on error codes." })
```

`dsh_task` blocks up to `timeoutSeconds` (default and maximum 240) and returns the final answer, the report and any worktree changes. A result with `status: "timeout"` and `running: true` means the worker is still working: keep the turn open and call `dsh_wait` with the original session id; never redispatch the same task. The MCP client aborts tool calls after 300 seconds, which is why no timeout may exceed 240.

Before the first call, `dsh_policy` returns the project's orchestration mode, planning and routing rules. For multi-task work with dependencies and verification, use the orchestration flow: `dsh_orchestrate` (or `dsh_batch`) returns a `workflowId`; `dsh_workflow` inspects it and accepts feedback; do not resubmit a batch to wait on it. See [ORCHESTRATION.md](ORCHESTRATION.md) for the project policy format, task-panel behaviour, acceptance rules and recovery flow.

### Streamed results and control

- `dsh_dispatch` delivers one message into a session this bridge created and returns `seqAtDispatch`; `dsh_read_result` long-polls that session from `sinceSeq` and returns as soon as assistant text appears, the turn ends, or `waitSeconds` expires (at most 55; default `readWaitSeconds`). Only sessions this bridge dispatched to are readable.
- `dsh_result` re-reads a retained answer, its observed checks and current worktree changes, even after another call consumed it; `dsh_status` reports live activity and usage, `dsh_logs` returns up to 50 scoped events, `dsh_usage` aggregates retained usage by project, type and model (day is UTC `YYYY-MM-DD`).
- `dsh_list_workers` lists the workers this bridge started; `dsh_list_sessions` lists bridge-created sessions with metadata only (id, title, working directory, running state, last activity — never message content).
- `dsh_cancel` cancels the active turn only and reports whether the cancel was confirmed; check `confirmed` before retrying. `dsh_worktree` inspects isolated changes; `action: "apply"` or `"cleanup"` needs `confirm: true` and explicit user authorization.

## Permissions and approvals

**Permission presets.** `dsh_spawn`, `dsh_task`, `dsh_followup`, `dsh_batch` (batch default or per task) and `dsh_orchestrate` (workflow default or per task) accept `permission`:

| Value | Effect |
|---|---|
| `read-only` | The worker may inspect files but not change the workspace. |
| `workspace-write` | The worker may edit inside its workspace. |
| `danger-full-access` | The worker may edit and run without workspace confinement. |
| `auto` | Use the host's automatic approval review preset. Available only when `dsh-experimental-auto-review` is loaded and registered its auto preset on the host. |

Omitting `permission` inherits the DSH default and never changes the user's default preset. A per-task value wins over the batch/workflow default. The preset is applied before the worker's first prompt; later calls keep the worker's current preset unless they pass `permission` again. If a preset is unavailable or the switch fails, the dispatch returns an explicit error — it never silently falls back. Call `dsh_permissions` (read-only) to see which presets this Host offers and whether bridge approval routing is active.

**Approval routing.** With the default `approvals: true`, when DSH raises an `approval/request` for a Bridge-managed worker, the bridge intercepts it and pauses the turn. `dsh_wait`, `dsh_task`, `dsh_status`, `dsh_batch` and `dsh_workflow` then report `status: "waiting_approval"` with a `pendingApproval` (`id`, `worker`, `taskName`, `sessionId`, `toolName`, `reason`, `requestedAt`, `expiresAt`) and its `next` hint.

The approval payload is self-contained for an MCP caller: `pendingApproval.toolArguments` carries the decoded arguments of that exact pending tool call, and `toolDescription` plus `toolParameters` carry the tool's description and JSON parameter schema when DSH's active request header provides them. The bridge recovers these from the live DSH session log for both native `tool/call` events and inner dispatches of PTC tools. If the call or its arguments cannot be matched, `pendingApproval.toolInputUnavailable` explains why and `toolArguments` is omitted — the bridge never fabricates empty input. `dsh_approvals` exposes the same fields on pending and recent entries. Resolve the request in the same turn:

```js
dsh_approvals({ worker: "api" })
dsh_decide_approval({ id: "apr_…", decision: "allow-once", reason: "run the repository tests" })
dsh_wait({ targets: ["api"], timeoutMs: 240000 })
```

`allow-once` permits only that single tool call; `reject` denies it. Repeating the same decision is idempotent and returns `alreadyResolved: true`. Requests expire after `approvalTimeoutSeconds` (default 600, range 1–86400). A timeout, aborted tool call, closed/pruned worker or bridge restart marks the request `cancelled` and never allows it. Decisions are appended to the approval audit in `workers.json` (last 200 entries); unresolved requests from a previous process come back as `cancelled` when the registry is loaded. With `approvals: false` — or on a host that lacks `approval/request` — the bridge does not intercept and DSH's native approval flow applies. Only Bridge-managed worker sessions are affected.

## Choose a model

`model` takes `provider/model` (for example `zai-coding-cn/glm-5.3`); a bare model id keeps the current default provider. `reasoningEffort` selects the level when the model offers one. `type` picks a configured task category. An explicit `model` beats `type`, which beats project routing, which beats the DSH default. The operation report records the model that actually ran. On DSH 0.2 the bridge uses `selectForNextRequest`; on 0.3 it uses `agent.model.select` — you do not need to choose.

## Team mode

Pass `team: true` on spawn/task/followup to enable DSH Team mode for that worker before its first message, so it gets the shared task board and teammate tools. The host must compose the DSH Team modules; without them the call returns a clear error. Team members are DSH features, not nested bridge workers. Requires DSH 0.3.

## Workspace

`workspace: true` creates a DSH project (workspace) for `cwd` when none owns that directory, titled after its last path segment; `workspace: "<name>"` chooses the title. Without it the worker joins the project that owns `cwd` or the default project. `dsh_status` returns the project. Use `isolation: "worktree"` (on spawn/task/followup) to run the worker in a separate git worktree under `worktreeRoot`; only a clean tree can be removed, and applying selected files requires explicit user authorization and `confirm: true`. Nothing is committed.

## Queue or steer

By default `dsh_followup` queues a message and starts a new turn when the current one ends. `mode: "steer"` delivers into the running turn (it does not interrupt a running tool call) and returns the sequence at which to read the answer with `dsh_read_result`. `dsh_task` refuses a session that is already running unless you pass `mode: "steer"`.

## Unattended workers

With `assumeDefaults: true`, a worker resolves reversible ambiguities itself using the smallest reasonable default and lists them in an assumptions section; it only asks when the choice can change the result, the scope or the contract. Interactive `ask_user_question` turns are still reported as `pendingQuestion` by `dsh_wait` / `dsh_status` / `dsh_task`, with the question id, header, options and whether multiple answers are allowed. Answer every id exactly once:

```js
dsh_answer({ worker: "api", answers: { "q-1": { selected: ["PostgreSQL"], custom: "Use the existing cluster" } } })
dsh_wait({ targets: ["api"], timeoutMs: 240000 })
```

The bridge registers its answerer on the worker's scoped DSH session ahead of DSH's own Web UI question handler, so the question is reported to Codex instead of being claimed by the browser UI and left waiting there. Questions in other DSH sessions still go to the host UI.

`assumptionPolicy` adds project-specific rules ("when in doubt …"). On older hosts that do not emit interactive questions, workers cannot ask; `dsh_wait` returns `timeout` or `running` and the worker may still be waiting. DSH 0.3 exposes the question tool; DSH 0.2 does not.

## Configuration

Settings are the `config` object of the plugin row in the profile's `cordis.patch.yml` (or the DSH plugin configuration UI). The bundled patch is:

```yaml
- insert:
    - id: codex-subagent
      name: 'dsh-codex-subagent'
      config:
        port: 47831          # 47821 for the bundled patch; the CLI installer persists its choice here
        dashboard: true
        approvals: true
        endpointFile: ~/.dsh/codex-subagent/endpoint.json
        workersFile: ~/.dsh/codex-subagent/workers.json
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Set `false` to load nothing. |
| `port` | `47821` | Loopback port. `install --port` rewrites it. |
| `dashboard` | `false` | Enable the local dashboard route (the patch sets `true`). |
| `orchestrator` | `{}` | Orchestration policy overrides (`mode: auto | manual | strict | off`, etc.). See ORCHESTRATION.md. |
| `routes`, `projectRoutes` | `{}` | Model routing per task `type` and per project. |
| `prices`, `currency` | `{}`, `USD` | Usage pricing table and display currency. |
| `dailyBudget`, `taskBudget` | `null` | Optional spend caps. |
| `worktreeRoot` | `~/.codex/worktrees` | Where isolated worktrees live. |
| `endpointFile` | `~/.dsh/codex-subagent/endpoint.json` | Endpoint discovery file; the token lives here. |
| `workersFile` | `~/.dsh/codex-subagent/workers.json` | Registry, history, usage, preferences, approval audit. `0600`, atomic rename. |
| `maxResultChars` | `20000` | Cap on retained result text returned to the caller. |
| `readWaitSeconds` | `45` | Default long-poll window for `dsh_read_result`. |
| `assumeDefaults` | `true` | Let workers make and report reversible assumptions. |
| `assumptionPolicy` | `""` | Extra project-specific assumption rules. |
| `taskTimeoutSeconds` | `240` | Default/maximum blocking time for `dsh_task` and `dsh_wait` (1–240). |
| `waitTimeoutMs` | `240000` | Default `dsh_wait` budget (1000–240000 ms). |
| `maxWorkers` | `12` | Global worker/concurrency slot count. |
| `workerTtlMs` | `86400000` | Idle worker retention before pruning. |
| `dispatchPerMinute`, `dispatchWindowMs` | `10`, `60000` | Dispatch rate limit. |
| `maxHops` | `1` | Legacy; retained for compatibility. |
| `approvals` | `true` | Intercept `approval/request` for Bridge-managed workers (`false`: DSH native flow). |
| `approvalTimeoutSeconds` | `600` | Pending approval expiry, clamped to 1–86400. |

## Guardrails

- **Rate limit.** At most `dispatchPerMinute` dispatches per `dispatchWindowMs`; the error tells you when to retry (`rate limit: 10 dispatches per 60s reached; retry in 23s`).
- **Concurrency.** `maxWorkers` slots are shared by every worker the bridge manages; a spawned worker keeps its slot after its turn ends until `dsh_close` (or until it has been idle for `workerTtlMs`). Blocking `dsh_task` waiters do not consume another slot, and an in-flight spawn reserves one before its first await so parallel spawns cannot overshoot the limit.
- **Workspace dedupe.** `workspace: true` (or a title) creates or reuses the DSH project for the canonical `cwd`. A project title can only name one directory: if the requested title is already used by a different path, the bridge does not create a second project and reports `skipped: true, reason: "duplicate-title"` with the existing project's path. Project writes are serialised per host to keep parallel spawns from racing; omit `workspace` to only reuse an existing project.
- **Persistence.** Results are retained in `workers.json` (last 200 operations), results survive restarts, and unanswered questions and pending approvals never auto-allow. Approval decisions keep the last 200 audit entries.
- **Configuration hot reload.** Saving changes in the DSH settings page or plugin config replaces only the plugin instance; it does not kill workers in the Host. Live in-memory state is handed to the new instance, while the MCP listener generation, token and registered worker names survive. This also applies across consecutive config edits.
- **Security.** The MCP listener binds `127.0.0.1` only; every request needs the per-install token, compared in constant time; files containing it (`endpoint.json`, `workers.json`, Codex `config.toml`) are written `0600`. The hook command carries only a plugin-owned argv marker, never the token. Never commit or paste `endpoint.json` or the MCP URL.

## How it works

![Task lifecycle: Codex delegates, the bridge routes, DSH executes, and Codex collects the result. A tool approval pauses the worker — Codex allows once or rejects it; nothing is silently allowed.](docs/assets/workflow-en.svg)

The plugin starts the MCP server when its cordis row loads. Every tool call validates its arguments, resolves a worker, talks to the DSH host through `ctx` (agents, sessions, model selection, tools, events) and then waits on DSH session events. The dashboard route is local-owner only and returns the same status and history the tools see.

## Optional skill

For skill-based delegation, the repository includes `skills/deepseek-worker/SKILL.md` (`deepseek-worker`). Automatic orchestration uses MCP and Codex hooks and does not need a personal skill. To use it, add the skill to Codex's skills directory or point Codex at this repository.

## Compatibility

- **MCP protocol versions:** `2025-06-18`, `2025-03-26` and `2024-11-05` are accepted; the server answers with the negotiated version. `tools/list`, `tools/call`, `ping` and `initialize` are supported.
- **DSH:** both `0.2.x` (session/model API without team tooling) and `0.3.x` (team mode, interactive questions) are supported; the runtime matrix checks the two dependency trees separately. Node.js `>=20`.
- **Codex:** MCP over HTTP and command hooks; the hook schema was verified against the installed Codex CLI.

## Reliability and recovery

- `workers.json` is written atomically (`0600`, temp file + rename) and is the source of truth for workers, operations, daily usage, preferences, cursors, baselines and approval audit. A corrupt file is reported rather than silently reset.
- After a DSH or bridge restart, workers are reattached to their sessions by stored ids; a turn whose worker is no longer running is reported as `closed`/`offline`/`not_found` instead of being redispatched. In-flight question waiters fail with `Bridge stopped` on shutdown and come back as `cancelled`.
- A hot reload triggered by editing plugin settings does not discard enabled workers or cancel questions and approvals that are already waiting. Only a real stop (disable, uninstall or Host exit) closes the old listener; waiters are cancelled when a short handoff window expires without a replacement instance.
- A timed-out `dsh_wait` does not cancel the worker; call `dsh_wait` again with the same targets. Only `dsh_cancel` cancels the active turn, and it reports whether the cancel was confirmed.
- `dsh_status` and `dsh_logs` expose the last 50 scoped events per worker; `dsh_result` / `dsh_read_result` read the retained answer, even after another call consumed it.
- The bridge refuses to start a second instance on the same `workers.json`; the endpoint file's pid lets `status` and `doctor` report whether the previous process is still alive.
- Upgrade path: `dsh-codex-subagent install --replace`, restart DSH and Codex, trust the hooks again, then `doctor`.

## Upgrade notes from 1.x

Version 2.0 renames the package and several identities so the new bridge can coexist with the old one during an upgrade:

| Thing | 1.x (`dsh-subagent-bridge`) | 2.0 (`dsh-codex-subagent`) |
|---|---|---|
| npm package / plugin row `name` | `dsh-subagent-bridge` | `dsh-codex-subagent` |
| plugin row `id` | `subagent-bridge` | `codex-subagent` |
| MCP server name | `dsh-bridge` | `dsh-codex-subagent` |
| State dir (`endpoint.json`, `workers.json`) | `~/.dsh/bridge/` | `~/.dsh/codex-subagent/` |
| Hook runtime dir | `$CODEX_HOME/dsh-subagent-bridge/` | `$CODEX_HOME/dsh-codex-subagent/` |
| Default port, manual plugin | `47821` | `47821` (patch) |
| Default port, CLI installer | — | probes from `47831`, persists the pick |
| Hook argv marker | `--dsh-bridge-hook-v1` | unchanged, on purpose |

- Run `dsh-codex-subagent install --replace` to retire the old profile dependency/bundle, cordis row, legacy MCP server and bridge-owned hooks. Without `--replace` the old registration is left alone and a warning is printed.
- Existing 1.x data under `~/.dsh/bridge/` is **not migrated**: it stays where it is and is not read by 2.0. Back it up if you need the old history; new workers and history start in `~/.dsh/codex-subagent/`.
- Custom MCP clients (Claude Code, scripts) must be re-pointed at the new server name and the new `endpoint.json` URL. Hooks must be trusted again in Codex.
- The plugin config keys are unchanged apart from the new `approvals` and `approvalTimeoutSeconds`; `orchestrator`, `routes`, `projectRoutes`, `prices` and budgets carry over, but the row id changed so copy them into the `codex-subagent` row if you customised the old one.

## Development

```bash
npm install
npm run build       # tsc + copies panel/locale/docs into a self-contained dist/
npm run typecheck   # tsc --noEmit
npm test            # build, then node --test test/*.test.mjs
npm run test:unit   # tests only (uses dist/, run build first)
npm run pack:release  # build + create the npm tarball in output/
npm run test:compat   # opt-in runtime matrix against real DSH 0.2/0.3 trees
npm run test:codex    # opt-in hook check against the installed Codex CLI
```

Sources are TypeScript in `src/` and `index.ts` / `client.ts`; the build emits `dist/`, which is the only shipped artifact and is self-contained (panel assets, locale, skills, `cordis.patch.yml` and a rewritten `dist/package.json`). `dist/` is generated by `npm run build` and is not tracked. Tests import from `dist/index.js`, so always build before running them. All TypeScript sources are checked in strict mode; the test suite also rejects `any`, `unknown`, and TypeScript suppression directives in source files.

The bilingual README illustrations are generated from `docs/illustrations/build.mjs` into `docs/assets/` by `npm run docs:illustrations`. Edit the generator, not the generated SVGs.

## Related DSH plugins (upstream ecosystem)

These are other community plugins by the upstream author. They are listed for convenience only and are not components of this repository.

| Plugin | Adds |
|---|---|
| [dsh-predict](https://github.com/Dogtiti/dsh-predict) | Predicts the next instruction as placeholder text; `Tab` accepts |
| [dsh-input-history](https://github.com/Dogtiti/dsh-input-history) | `↑` / `↓` in the composer to recall previous messages |
| [dsh-quota-meter](https://github.com/Dogtiti/dsh-quota-meter) | Provider quota next to the model picker |
| [dsh-provider-icons](https://github.com/Dogtiti/dsh-provider-icons) | Provider logos next to model names |

## License

MIT. Original work © 2026 [Dogtiti](https://github.com/Dogtiti); modifications and the 2.0 rewrite © 2026 [pqcqaq](https://github.com/pqcqaq) and `dsh-codex-subagent` contributors. See [LICENSE](LICENSE) for the full notice.
