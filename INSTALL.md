# Installation guide

[English](INSTALL.md) · [简体中文](INSTALL.zh-CN.md)

This guide covers the published npm package. For the full feature list, CLI reference, and design notes, see the [README](README.md).

## Requirements

- DeepSeek Harness `^0.2.1-0 || ^0.3.0-rc.1` (desktop app or CLI).
- A standalone **Node.js 20 or newer**; Node 22+ is recommended.
- Codex CLI or Codex desktop for MCP registration and the optional hooks. Claude Code can also connect as an MCP client.

Check Node and npm first:

```bash
node --version
npm --version
```

## Install from npm (recommended)

The npm package is self-contained: it already contains the DSH plugin, panel, locales, generated hook runtime, and CLI. No repository clone or local build is needed.

### 1. Install the CLI

```bash
npm install -g @pqcqcqc/dsh-codex-subagent
dsh-codex-subagent --version
```

The package installs the commands `dsh-codex-subagent` and `dsh-subagent`.

If your configured npm registry is a mirror that has not synced this release yet, either wait for the mirror or install from the official registry once:

```bash
npm install -g @pqcqcqc/dsh-codex-subagent --registry=https://registry.npmjs.org
```

### 2. Install the DSH plugin and connect Codex

```bash
dsh-codex-subagent install
```

`install` performs the setup and keeps backups of every file it touches:

- copies the self-contained plugin into the DSH profile's `node_modules/dsh-codex-subagent`;
- registers the plugin in the profile's `package.json`, `cordis.patch.yml`, and enabled bundles;
- creates or reuses the loopback token, endpoint file, and worker state;
- registers the Codex MCP server named `dsh-codex-subagent`;
- merges the `UserPromptSubmit` and `PreToolUse` hooks into `$CODEX_HOME/hooks.json` without removing unrelated hooks.

Defaults: DSH home `$DSH_HOME` or `~/.dsh`, profile `desktop`, Codex home `$CODEX_HOME` or `~/.codex`, and bridge state `~/.dsh/codex-subagent/`. The installer prefers port `47831` (or the port of a live endpoint) and automatically picks another free loopback port when needed.

Useful variants:

```bash
# Other DSH profile
dsh-codex-subagent install --profile work

# Skip hooks or MCP registration
dsh-codex-subagent install --no-hooks
dsh-codex-subagent install --no-mcp

# Update or replace an existing payload
dsh-codex-subagent install --replace
```

### 3. Restart DSH and Codex

1. Fully quit and reopen **DSH Desktop** so it loads the new or updated plugin row.
2. Restart **Codex** so it reloads the MCP server and hooks.
3. If Codex asks to review or trust the new command hooks, allow them in Codex Settings → Hooks (or `/hooks`).

Then verify the installation:

```bash
dsh-codex-subagent doctor
dsh-codex-subagent status
```

`doctor` checks Node, the payload, the DSH profile row, the live endpoint, the Codex MCP entry, hooks, and legacy registrations. `status --json` is available for scripts.

### 4. Try it from Codex

After the MCP server is connected, ask Codex for example:

```text
Use the dsh-codex-subagent MCP server and call dsh_task to summarize README.md in D:\path\to\project.
```

You can inspect what the CLI sees with:

```bash
dsh-codex-subagent tools
dsh-codex-subagent status --json
```

Configure routing, budgets, approvals, and advanced options in **DSH → Settings → Codex Subagent** (the settings page appears after DSH loads the plugin).

## Use without a global install

`npx` can run the same CLI directly from the registry:

```bash
npx --yes @pqcqcqc/dsh-codex-subagent@latest install
npx --yes @pqcqcqc/dsh-codex-subagent@latest doctor
```

Later CLI examples use the globally installed command; prefix them with `npx --yes @pqcqcqc/dsh-codex-subagent@latest` if you prefer `npx`.

To install from a tarball or another local package file without publishing, use `npm install -g <path-to-package.tgz>` and then run `dsh-codex-subagent install`.

## Using the CLI to operate the bridge

The CLI has the same 23 tools as MCP, plus raw JSON-RPC access:

```bash
dsh-codex-subagent tools                         # list MCP tools
dsh-codex-subagent tools dsh_task                # inspect a tool schema
dsh-codex-subagent call dsh_list_workers --args '{}'
dsh-codex-subagent dsh_task --help
dsh-codex-subagent dsh_task --prompt "Summarize the repository" --cwd D:\repo
dsh-codex-subagent mcp-call tools/list --json
```

Common aliases such as `task`, `spawn`, `wait`, `result`, `cancel`, and `workflow` are documented in the README. Tool calls travel through the running bridge's authenticated loopback endpoint; the CLI reads the token from the endpoint file and never prints it.

## Update

```bash
npm install -g @pqcqcqc/dsh-codex-subagent@latest
dsh-codex-subagent install --replace
```

Then restart DSH and Codex, trust changed hooks if prompted, and run `dsh-codex-subagent doctor` again.

## Uninstall

```bash
dsh-codex-subagent uninstall
npm uninstall -g @pqcqcqc/dsh-codex-subagent
```

Prefer quitting DSH before uninstalling. `uninstall` removes the hooks runtime, MCP registration, DSH profile entries, payload, endpoint, and install state, while preserving worker history/preferences/approval audits (`workers.json`), backups, and legacy bridge data. If the bridge is still live it refuses unless `--force` is passed.

## Troubleshooting

- **`dsh-codex-subagent` is not recognized:** check `npm prefix -g` and make sure its `bin` directory is on `PATH`, or use the `npx` commands above.
- **Registry has not received the package yet:** retry with `--registry=https://registry.npmjs.org`.
- **Port already in use:** rerun `dsh-codex-subagent install --replace` without `--port`; the installer picks a free port. Passing `--port <n>` forces a specific one.
- **DSH settings page is missing:** make sure DSH was fully restarted after `install`, then run `dsh-codex-subagent doctor`.
- **Hooks show as failed:** run `dsh-codex-subagent doctor`, update to the latest package, reinstall with `--replace`, and restart Codex. Hooks use a generated wrapper that locates a standalone Node runtime from `DSH_BRIDGE_NODE`, nvm/fnm/Volta variables, `PATH`, and common install folders.
- **Need exact login-shell paths:** set `DSH_BRIDGE_NODE` to the absolute path of `node.exe` before installing or rerunning `install --replace`.

For every option and tool, see the [README](README.md).
