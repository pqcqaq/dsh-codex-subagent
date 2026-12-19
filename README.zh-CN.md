# dsh-codex-subagent

[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![dsh](https://img.shields.io/badge/DSH-%5E0.2.1--0%20%7C%7C%20%5E0.3.0--rc.1-2f6fed)](https://github.com/deepseek-ai/deepseek-harness)
[![npm](https://img.shields.io/npm/v/@pqcqcqc/dsh-codex-subagent)](https://www.npmjs.com/package/@pqcqcqc/dsh-codex-subagent)

一个为 Codex 打造的 DeepSeek Harness 子智能体桥，基于 `dsh-subagent-bridge` 独立二次开发。

**[English](README.md) · [中文](README.zh-CN.md)**

**安装：** [npm 快速安装](INSTALL.zh-CN.md) · [English installation guide](INSTALL.md) · **更新日志：** [CHANGELOG.md](CHANGELOG.md)

![dsh-codex-subagent 架构：Codex 经本机回环 MCP 把工作交给 DSH 插件，再由插件调度多个并行的 DSH worker](docs/assets/architecture-zh.svg)

## 项目来源与身份

本项目基于 **[Dogtiti/dsh-subagent-bridge](https://github.com/Dogtiti/dsh-subagent-bridge)** 二次开发，以其 v1.0.0 实现为起点。原项目由 [Dogtiti](https://github.com/Dogtiti) 创建，采用 MIT 许可证。感谢原作者的设计与实现，为本衍生项目奠定了基础。

**[pqcqaq/dsh-codex-subagent](https://github.com/pqcqaq/dsh-codex-subagent)** 是一个独立维护的项目，**不是**上游的 `dsh-subagent-bridge` 项目，也**不是** Dogtiti 发布的官方版本。2.0 起，本项目以严格 TypeScript 重写并进行了大量扩展，拥有自己的包名与插件标识、DSH 原生设置页、CLI 安装与管理命令、权限档位、Codex 侧审批路由，以及独立的配置和状态格式。两个项目不能直接互换；从旧包迁移时请阅读[从 1.x 升级](#从-1x-升级)。

本仓库在 [LICENSE](LICENSE) 中保留了原项目的版权与 MIT 许可声明。本衍生项目的问题反馈和贡献请提交到 [pqcqaq/dsh-codex-subagent](https://github.com/pqcqaq/dsh-codex-subagent/issues)，不要提交给上游项目。

一个由 DSH 插件托管的本机 MCP 服务。Codex（或 Claude Code）把一项自包含的任务交给 DeepSeek Harness，一次工具调用就取回最终答复；多个 worker 可以并行，各自使用自己的模型和项目。插件同时提供任务面板、模型路由、可选的 Codex Hook、CLI 安装器，以及 2.0 新增的 DSH 权限档位与 Codex 侧工具审批路由。

**2.0 版**是 TypeScript 重写：保留 1.0 的全部行为，并新增 CLI 安装器、权限档位与审批路由。名称、状态文件位置和默认端口有变化，老用户请先读[从 1.x 升级](#从-1x-升级)。

## 特性

- **一次调用，一个答复。** `dsh_task` 在 `cwd` 打开 DSH 会话，把提示词原样作为用户消息投递，等待本轮结束并返回答复、用量和改动的文件。
- **并行 worker。** `dsh_spawn` 立即返回；`dsh_wait` 阻塞到任一 worker 结束；`dsh_followup` 复用已有对话。
- **每次调用可选模型和项目。** `model` 为单个 worker 覆盖项目路由；`cwd`、`workspace`、`agentPreset`、`type` 决定在哪、以何种方式运行。
- **排队或插话。** `dsh_followup` 默认排队下一轮；`mode: "steer"` 把消息投递到正在运行的一轮。
- **默认无人值守。** worker 只在无法安全推进时提问，并报告自己做的假设。
- **权限与审批。** 可为每个 worker 指定 DSH 权限档位，并让桥拦截 DSH 的工具审批，由调用方允许或拒绝。
- **团队模式与编排。** 可选 DSH Team 工具、项目策略、本机任务面板，以及带验证和依赖图的 `dsh_batch` / `dsh_orchestrate` / `dsh_workflow`。
- **会话隔离。** worker 只能看到本桥创建的会话；每次读取、投递、取消前都会检查归属。
- **DSH 原生设置页。** 在 DSH 设置中直接配置模型分工、预算和高级选项；提供方、模型、推理强度、项目、币种和模式均从实时目录或固定选项中选择，不再需要手写模型 id。

## 环境要求

- DeepSeek Harness `^0.2.1-0 || ^0.3.0-rc.1`（同时支持 0.2 与 0.3 的模型选择接口）。
- 独立安装的 Node.js 20 或更高版本。推荐 Node 22+；Codex Hook 运行时会优先选独立 Node 22+，而不是 DSH 的 Electron 运行时。
- Codex CLI/桌面端用于 MCP 注册和可选 Hook；Claude Code 也可作为 MCP 客户端。

## 安装

### 从 npm 安装（推荐）

发布到 npm 的包是自包含的，不需要克隆仓库或本地构建：

```bash
npm install -g @pqcqcqc/dsh-codex-subagent
dsh-codex-subagent install
```

`install` 完成后重启 DSH Desktop 与 Codex，在 Codex 询问时信任 Hook，再运行 `dsh-codex-subagent doctor`。前置要求、`npx` 免全局安装用法、更新、卸载和故障排查见 **[中文安装教程](INSTALL.zh-CN.md)**。

### 方式一 — 从源码检出运行 CLI 安装器

安装器完成原本的手动步骤：DSH 插件注册、MCP 注册、Hook 安装和健康检查。在检出目录构建后执行 `install`：

```bash
git clone https://github.com/pqcqaq/dsh-codex-subagent.git
cd dsh-codex-subagent
npm install
npm run build
node dist/src/cli.js install
```

`install` 的默认值：

- DSH home：`$DSH_HOME`，否则 `~/.dsh`；profile：`desktop`；Codex home：`$CODEX_HOME`，否则 `~/.codex`。
- 桥状态目录：`~/.dsh/codex-subagent/`（`endpoint.json`、`workers.json`、`install.json`）。
- 回环端口从 **47831** 起探测：若已有存活端点则沿用其端口，否则取随后 200 个端口中的第一个空闲端口（再不行取临时端口）。选中的端口写入 profile 的 `cordis.patch.yml` 行。
- `$CODEX_HOME/config.toml` 中的 MCP 服务名 **`dsh-codex-subagent`**。
- `$CODEX_HOME/hooks.json` 中的两个 Codex 命令 Hook（`UserPromptSubmit`、`PreToolUse`），运行时生成在 `$CODEX_HOME/dsh-codex-subagent/`。

该命令会：

1. 把自包含构建复制到 `<dsh-home>/profiles/<profile>/node_modules/dsh-codex-subagent`。
2. 把包写入 profile 的 `package.json`（`dependencies` 与 `dsh.profile.bundles`），并在 `cordis.patch.yml` 中插入或更新 `id: codex-subagent`、`name: dsh-codex-subagent` 行，写入 `port`、`dashboard: true`、`endpointFile`、`workersFile`。
3. 生成（或沿用）回环令牌；以 `0700` 创建状态目录，写入 `endpoint.json`（`0600`），缺失时写入空的 `workers.json`。
4. 注册 Codex MCP 服务；未跳过时把两个 Hook 合并进 `hooks.json`，保留其他条目。
5. 修改前备份每个文件，任一步失败则回滚。备份与旧桥数据都保留。

之后：

1. 重启 DSH Desktop（或重新加载 desktop profile），让新插件行加载。
2. 重启 Codex，让它读取 MCP 服务和 Hook，并在提示时信任 Hook（Codex 设置 → Hooks，或 `/hooks`）。
3. 运行 `dsh-codex-subagent doctor`（或 `node dist/src/cli.js doctor`）。想让命令进 `PATH`，可在检出目录执行一次 `npm link`；包同时提供 `dsh-codex-subagent` 与 `dsh-subagent` 两个命令名。

`install` 常用选项：

| 选项 | 作用 |
|---|---|
| `--port <port>` | 回环端口（1–65535）。默认：沿用存活端点，否则 47831。 |
| `--no-hooks` | 不安装也不修改 Codex Hook。 |
| `--no-mcp` | 不在 Codex `config.toml` 注册 MCP 服务。 |
| `--replace` | 替换已有安装和载荷，并退役旧的 `dsh-subagent-bridge` 注册（profile 项、cordis 行、旧 MCP 服务与 Hook）。 |
| `--force` | 即使安装看起来健康，也覆盖载荷并重新生成端点。 |

### 方式二 — 在 DSH 里添加插件

```bash
npm install
npm run build
```

在 DSH 打开 **插件 → 添加**，选择检出目录根（或自包含的 `dist/` 目录）。随包的 `cordis.patch.yml` 会插入 `id: codex-subagent`、`name: dsh-codex-subagent` 行，配置 `port: 47821`、`dashboard: true`。

手动添加插件时默认监听 **47821**；CLI 安装器特意从 **47831** 开始探测，避免与它替代的旧桥端口冲突，并把选中的端口持久化到 profile 配置。两种方式的端点文件都是 `~/.dsh/codex-subagent/endpoint.json`。面板只对宿主的 owner 开放；添加插件后重启 DSH。若目标 DSH profile 不是 `desktop`，给 CLI 命令加 `--profile <name>`。

### CLI 参考

`dist/src/cli.js` 是两个 bin 名共同的入口。全局选项（可放在子命令前或后）：

| 选项 | 含义 |
|---|---|
| `--json` | 输出机器可读 JSON。错误以单行 JSON 写到 stderr（`{ "ok": false, "error": "…" }`）。 |
| `--dsh-home <dir>` | DSH home 目录（默认 `$DSH_HOME` 或 `~/.dsh`）。 |
| `--profile <name>` | 要管理的 DSH profile（默认 `desktop`）。 |
| `--codex-home <dir>` | Codex home 目录（默认 `$CODEX_HOME` 或 `~/.codex`）。 |
| `--state-dir <dir>` | 桥状态目录（默认 `<dsh-home>/codex-subagent`）。 |
| `--endpoint-file <file>` | 端点文件（默认 `<state-dir>/endpoint.json`）。 |
| `--mcp-name <name>` | Codex `config.toml` 中的 MCP 服务名（默认 `dsh-codex-subagent`）。 |
| `--package-root <dir>` | 含 `dist/` 的包根目录（默认本次构建）。 |
| `--timeout <seconds>` | MCP 工具调用等待秒数（默认 300；范围 (0, 3600]）。 |
| `-V, --version` | 打印 CLI 版本。 |

| 命令 | 作用 |
|---|---|
| `install` | 安装或更新插件，并注册 Codex MCP 服务与 Hook。选项见上。 |
| `status` | 显示安装、端点、Codex MCP/Hook 与旧桥注册状态。未安装时退出码为 1。绝不输出令牌。 |
| `doctor` | 端到端检查：Node 版本、载荷、profile 依赖与 bundle、cordis 行及其配置、端点文件与存活、MCP 注册、Hook、旧桥行。任一检查失败退出码为 1。 |
| `uninstall [--force]` | 备份并移除 Hook 处理器与运行时、MCP 注册、cordis 行、profile 依赖与 bundle、载荷、`endpoint.json`、`install.json`。保留 `workers.json`（worker、偏好、历史、审批审计）、备份和旧桥数据。若存活端点仍在应答则拒绝，除非传 `--force`。 |
| `tools [name]`，别名 `tool` | 列出 23 个 MCP 工具，或显示某个工具的说明、别名、schema 选项与输入 schema。 |
| `call <tool> --args '<json>' [--raw]` | 用 JSON 参数对象调用任意桥工具。`--raw` 会在 `--json` 输出中加入原始 JSON-RPC 结果。 |
| `mcp-call <method> [--params '<json>']` | 向运行中的桥发送原始 JSON-RPC 方法（如 `ping`、`tools/list`）。 |
| `dsh_<tool>` | 每个 MCP 工具的快捷命令（如 `dsh_task`），选项由其输入 schema 生成。 |

每个 `dsh_*` 工具都有快捷命令和可选的小写别名：`dsh_task`/`task`、`dsh_spawn`/`spawn`、`dsh_followup`/`followup`、`dsh_close`/`close`、`dsh_answer`/`answer`、`dsh_list_workers`/`list-workers`、`dsh_dispatch`/`dispatch`、`dsh_wait`/`wait`、`dsh_read_result`/`read-result`、`dsh_list_sessions`/`list-sessions`、`dsh_result`/`result`、`dsh_logs`/`logs`、`dsh_cancel`/`cancel`、`dsh_usage`/`usage`、`dsh_worktree`/`worktree`、`dsh_batch`/`batch`、`dsh_policy`/`policy`、`dsh_orchestrate`/`orchestrate`、`dsh_workflow`/`workflow`、`dsh_permissions`/`permissions`、`dsh_approvals`/`approvals`、`dsh_decide_approval`/`decide-approval`。`dsh_status` 没有别名，因为 `status` 已是安装器的命令。每个快捷命令都接受 `--args '<json>'`、`--raw`，以及按 schema 生成的选项：布尔属性为 `--flag`，数字为 `--n <n>`，字符串与枚举为 `--name <value>`（枚举会校验），数组可重复并接受逗号分隔或 JSON 数组，对象接受 JSON。按 schema 的选项会覆盖 `--args` 中的同名键。例如：

```bash
dsh-codex-subagent status --json
dsh-codex-subagent doctor
dsh-codex-subagent tools dsh_task
dsh-codex-subagent dsh_status --worker api
dsh-codex-subagent task --prompt "Summarize README.md" --cwd D:\\repo
dsh-codex-subagent call dsh_task --args '{"prompt":"Summarize README.md","cwd":"D:\\\\repo"}'
dsh-codex-subagent mcp-call ping --json
```

退出码：`0` 成功；`1` 失败、工具返回错误、`status` 发现未安装，或 `doctor` 有失败项。工具调用经已运行桥的带认证回环 JSON-RPC 端点发出；CLI 从端点文件读取令牌，绝不打印令牌，也不接受命令行传入令牌。带 `--json` 时，工具调用输出 `{ ok, tool, isError, text, result? }`。

## DSH 设置页

重启 DSH 并加载本插件后，打开 **设置 → Codex 子代理**。设置页由插件通过 DSH 的 `settings.section` 插槽注册；即使暂时关闭了桥接，也可以从这里重新启用。

![DSH 中的 Codex 子代理原生设置页：从实时目录选择模型、桥接与审批开关、预算控制](docs/assets/settings-zh.svg)

- **桥接与审批**：启用桥接、在输入框旁显示任务入口、把 DSH 审批请求转交给 Codex。
- **模型分工**：用单选卡片选择自动、手动、严格或关闭模式；主持者和主执行模型从 DSH 当前注册的提供方/模型目录中选择，推理强度只列出模型实际支持的档位。按任务类型的覆盖路由、并行任务数、修订轮次、工具集、独立复核与升级开关也都在此设置。
- **预算**：币种来自标准币种列表，每日和单任务预算留空表示不限。
- **高级设置**：端口、超时、并发上限、限流、事件保留和默认假设策略。工作树目录由环境与安装位置决定，在页面上只读展示。

页面通过 `configEditor` 把更改写回当前 profile 的 `codex-subagent` 条目并热重载，不需要手工编辑 YAML。写入带乐观修订校验：如果配置已在别处改动，页面会提示刷新而不是覆盖。旧的本机仪表盘设置也同步改为目录驱动的模型与推理强度下拉框。

热重载发生在同一个 DSH Host 进程内，不会重启 Host。插件会把运行中的 worker、会话引用、待回答的问题和待处理审批移交给新实例，因此保存设置后仍可用原来的 worker 名称继续 `dsh_answer`、`dsh_decide_approval`、`dsh_wait` 或查看结果。只有宿主进程真正退出、插件被禁用或卸载时才会终止这些等待者。设置保存后短暂重连 MCP 属于正常现象。

## 连接 Codex

`dsh-codex-subagent install` 会自动注册：

```toml
# $CODEX_HOME/config.toml（通常是 ~/.codex/config.toml）
[mcp_servers.dsh-codex-subagent]
url = "http://127.0.0.1:47831/mcp/<token>"
```

手动添加插件时，用 `~/.dsh/codex-subagent/endpoint.json` 里的 `url` 自行添加：

```bash
codex mcp add dsh-codex-subagent --url "http://127.0.0.1:<port>/mcp/<token>"
```

Claude Code：

```bash
claude mcp add --transport http dsh-codex-subagent "http://127.0.0.1:<port>/mcp/<token>" --scope user
```

插件启动时写入的端点文件形如：

```json
{
  "url": "http://127.0.0.1:47831/mcp/<token>",
  "port": 47831,
  "token": "<token>",
  "pid": 1234,
  "startedAt": "2026-01-01T00:00:00.000Z"
}
```

目录权限 `0700`，文件权限 `0600`。安装后运行 `dsh-codex-subagent status`，确认端点可达且 MCP URL 匹配。手动添加插件时请使用此文件里的 URL，不要沿用旧桥的 URL。

## Codex Hook

Hook 辅助脚本是可选的：不装 Hook 时 MCP 工具照常工作，Hook 只增加 Codex 在每轮之前、每次工具调用之前所做的策略查询。

- `dsh-codex-subagent install` 向 `$CODEX_HOME/hooks.json` 写入两个命令 Hook：`UserPromptSubmit`（策略查询，标题“DSH · 读取编排策略”）与 `PreToolUse`（标题“DSH · 检查执行方式”；匹配 `Bash`、`apply_patch`、`Edit`、`Write`、`spawn_agent`、`Agent` 以及 `mcp__.+__dsh_(spawn|task|dispatch|batch|followup)`）。保留其他条目，并备份原文件。
- 生成的运行时位于 `$CODEX_HOME/dsh-codex-subagent/`；Windows 使用 `dsh-codex-hook.cmd` 包装，避免 Hook 依赖 DSH 的 Electron 运行时。
- Hook 处理器带有 `--dsh-bridge-hook-v1` 参数标记，这是有意从 1.0 保留的：新旧两个桥目录都会检查，首次安装会用新 Hook 替换旧 Hook，而不是留下重复项。
- 安装后在 Codex 设置 → Hooks 或 `/hooks` 里检查并信任两个 Hook。插件更新后留意：运行时不再匹配时 `status`/`doctor` 会把 Hook 报为 `stale`/失败；重新运行 `install` 即可刷新。
- `dsh-codex-subagent uninstall` 只移除本桥的 Hook 及其运行时。`--no-hooks` 完全跳过 Hook 安装。
- DSH 的工具审批不走 Hook，而是经 MCP 连接桥接；见[权限与审批](#权限与审批)。

## 用法

任务是一份自包含的工作单：提示词会原样作为普通用户消息投递，所以请写清目标、范围和验收标准。不要提及你自己的工具或角色设定 —— worker 没有这些。

```js
// 一次调用，一个答复。
dsh_task({
  prompt: "修复 src/login.ts 中失败的登录测试。验收：`npm test -- login` 通过；报告改动的文件与命令输出。",
  cwd: "/work/shop",
})

// 两个 worker 并行；结束本轮前把两个都收齐。
dsh_spawn({ task_name: "api",  message: "新增 /orders/:id/refund 端点及测试…", cwd: "/work/shop" })
dsh_spawn({ task_name: "web",  message: "在 OrderDetail 中添加退款按钮…",      cwd: "/work/shop" })
dsh_wait({ targets: ["api", "web"], timeoutMs: 240000 })

// 继续同一段对话。
dsh_followup({ worker: "api", message: "处理评审中关于错误码的意见。" })
```

`dsh_task` 最多阻塞 `timeoutSeconds`（默认且最大 240）秒，返回最终答复、报告以及可能的 worktree 改动。若结果为 `status: "timeout"` 且 `running: true`，说明 worker 仍在工作：保持本轮不要结束，用原会话 id 调用 `dsh_wait`，不要重复投递同一任务。MCP 客户端在 300 秒后中止工具调用，因此超时不得超过 240 秒。

首次调用前，`dsh_policy` 返回项目的编排模式、规划与路由规则。多任务且带依赖和验证时，使用编排流程：`dsh_orchestrate`（或 `dsh_batch`）返回 `workflowId`；用 `dsh_workflow` 查看和提交反馈；不要重复提交 batch 来等待。项目策略格式、任务面板行为、验收规则与恢复流程见 [ORCHESTRATION.md](ORCHESTRATION.md)。

### 流式读取与管控

- `dsh_dispatch` 向本桥创建的会话投递一条消息并返回 `seqAtDispatch`；`dsh_read_result` 从 `sinceSeq` 开始长轮询该会话，在出现助手文本、本轮结束或 `waitSeconds` 到期时立即返回（最多 55 秒，默认取 `readWaitSeconds`）。只有本桥投递过的会话可读。
- `dsh_result` 可再次读取保留的答复、观测到的检查和当前 worktree 变更（即使已被其他调用读取过）；`dsh_status` 报告实时活动与用量，`dsh_logs` 返回最多 50 条该范围内的活动事件，`dsh_usage` 按项目、类型、模型聚合保留的用量（日期为 UTC `YYYY-MM-DD`）。
- `dsh_list_workers` 列出本桥启动的 worker；`dsh_list_sessions` 只列出本桥创建的会话及其元数据（id、标题、工作目录、运行状态、最近活动，绝不返回消息内容）。
- `dsh_cancel` 只取消当前活动轮次，并报告取消是否已确认；重试前先看 `confirmed`。`dsh_worktree` 用于检查隔离变更；`action: "apply"` 或 `"cleanup"` 需要 `confirm: true` 以及用户明确授权。

## 权限与审批

**权限档位。** `dsh_spawn`、`dsh_task`、`dsh_followup`、`dsh_batch`（整批或单项）和 `dsh_orchestrate`（整次编排或单项）都接受 `permission`：

| 值 | 作用 |
|---|---|
| `read-only` | worker 可查看文件，但不能修改工作区。 |
| `workspace-write` | worker 可在工作区内编辑。 |
| `danger-full-access` | worker 可编辑并运行命令，不受工作区限制。 |
| `auto` | 使用宿主的自动审批审查档位；只有宿主加载了 `dsh-experimental-auto-review` 并注册了 auto 预设时可用。 |

省略 `permission` 表示沿用 DSH 默认档位，不会改动用户的默认设置。单项的值优先于整批或整次编排的默认值。档位在 worker 第一次提示词之前生效；之后的调用不传该参数时保持 worker 当前档位，再次传入才会切换。档位不可用或切换失败时派发会返回明确错误，绝不静默回退。可先调用只读的 `dsh_permissions` 查看当前宿主提供的档位和审批路由状态。

**审批路由。** 默认 `approvals: true`：DSH 对桥管理的 worker 发起 `approval/request` 时，桥接管该请求并暂停这一轮。`dsh_wait`、`dsh_task`、`dsh_status`、`dsh_batch`、`dsh_workflow` 随后报告 `status: "waiting_approval"`，并给出 `pendingApproval`（`id`、`worker`、`taskName`、`sessionId`、`toolName`、`reason`、`requestedAt`、`expiresAt`）和 `next` 提示。

审批载荷对 MCP 调用方是自包含的：`pendingApproval.toolArguments` 给出这一次待批工具调用的真实参数（已解码），`toolDescription` 与 `toolParameters` 在 DSH 当前请求头提供时给出工具说明和 JSON 参数 schema。桥从 DSH 实时会话日志中的原生 `tool/call` 事件以及 PTC 工具的内部派发事件里恢复这些信息。如果找不到对应调用或参数，`pendingApproval.toolInputUnavailable` 会说明原因且不返回 `toolArguments`——桥绝不伪造空参数。`dsh_approvals` 的待决与最近条目也包含相同字段。请在同一轮内处理：

```js
dsh_approvals({ worker: "api" })
dsh_decide_approval({ id: "apr_…", decision: "allow-once", reason: "运行仓库测试" })
dsh_wait({ targets: ["api"], timeoutMs: 240000 })
```

`allow-once` 只允许这一次工具调用；`reject` 拒绝它。重复提交同一决定是幂等的，并返回 `alreadyResolved: true`。请求在 `approvalTimeoutSeconds` 后过期（默认 600 秒，范围 1–86400）。超时、工具调用被中止、worker 被关闭或清理、桥重启都会把请求标为 `cancelled`，不会放行。决定会追加写入 `workers.json` 的审批审计（保留最近 200 条）；上一个进程遗留的未决请求在加载注册表时恢复为 `cancelled`。`approvals: false` 或宿主不具备 `approval/request` 能力时，桥不接管，走 DSH 原生审批流程。只有本桥管理的 worker 会话受影响。

## 指定模型

`model` 接受 `provider/model`（例如 `zai-coding-cn/glm-5.3`）；只写模型 id 时沿用当前默认 provider。`reasoningEffort` 在模型支持时选择推理档位。`type` 选择配置好的任务类别。显式 `model` 优先于 `type`，`type` 优先于项目路由，项目路由优先于 DSH 默认模型。操作报告会记录实际运行的模型。DSH 0.2 上桥使用 `selectForNextRequest`；0.3 上使用 `agent.model.select`，调用方无需区分。

## 团队模式

在 spawn/task/followup 上传 `team: true`，桥会在 worker 第一条消息之前为该 worker 开启 DSH Team 模式，使它获得共享任务板和队友工具。宿主必须组合了 DSH Team 模块（`@deepseek-ai/dsh-agent-team`，DSH 0.3+ 提供），否则调用会返回明确的错误。Team 成员属于 DSH 功能，不是嵌套的桥 worker。

## 项目归属

`workspace: true` 在 `cwd` 尚无所属项目时为它创建 DSH 项目（workspace），标题取路径最后一段；`workspace: "<name>"` 可指定标题。不传时 worker 只会加入已拥有 `cwd` 的项目，没有则保持未分组。`dsh_spawn` 与 `dsh_task` 会在结果中返回加入的 `workspace`。使用 `isolation: "worktree"`（`dsh_spawn` / `dsh_task`）可让 worker 在 `worktreeRoot` 下的独立 git worktree 中运行；只有干净的工作树才能被移除，合入选定文件需要用户明确授权并传 `confirm: true`。不会提交（commit）。

## 排队或插话

默认情况下 `dsh_followup` 把消息排队，在当前轮结束后开启新一轮。`mode: "steer"` 把消息送进正在运行的一轮（不会中断正在执行的工具调用），并返回读取答复所用的序号，可交给 `dsh_read_result`。`dsh_task` 对正在运行的会话会拒绝，除非传 `mode: "steer"`。

## 无人值守

`assumeDefaults: true` 时，worker 对可逆的歧义自行采用最小合理默认值，并在假设小节列出；只有选择会改变结果、范围或契约时才提问。交互式 `ask_user_question` 仍会被 `dsh_wait` / `dsh_status` / `dsh_task` 以 `pendingQuestion` 报告，带问题 id、标题、选项以及是否允许多选。每个 id 恰好回答一次：

```js
dsh_answer({ worker: "api", answers: { "q-1": { selected: ["PostgreSQL"], custom: "沿用现有集群" } } })
dsh_wait({ targets: ["api"], timeoutMs: 240000 })
```

桥会把回答器注册在 worker 所属 DSH 会话的问题处理器最前面，抢在 DSH 自带的 Web 界面处理器之前把问题交给 Codex，而不是被浏览器端接管后一直等待；其他 DSH 会话的问题仍然交给宿主界面。

`assumptionPolicy` 用来追加项目专属规则（“拿不准时……”）。在不会发出交互式问题的旧宿主上，worker 无法提问；`dsh_wait` 返回 `timeout` 或 `running`，worker 可能仍在等待。DSH 0.3 提供问题工具；DSH 0.2 没有。

## 配置

配置即 profile 的 `cordis.patch.yml` 中插件行的 `config` 对象（或 DSH 插件配置界面）。随包补丁为：

```yaml
- insert:
    - id: codex-subagent
      name: 'dsh-codex-subagent'
      config:
        port: 47831          # 随包补丁为 47821；CLI 安装器会把选中的端口写入这里
        dashboard: true
        approvals: true
        endpointFile: ~/.dsh/codex-subagent/endpoint.json
        workersFile: ~/.dsh/codex-subagent/workers.json
```

| 键 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 设为 `false` 则什么都不加载。 |
| `port` | `47821` | 回环端口。`install --port` 会改写它。 |
| `dashboard` | `false` | 启用本机面板路由（随包补丁设为 `true`）。 |
| `orchestrator` | `{}` | 编排策略覆盖（`mode: auto | manual | strict | off` 等），见 ORCHESTRATION.md。 |
| `routes`、`projectRoutes` | `{}` | 按任务 `type` 和按项目的模型路由。 |
| `prices`、`currency` | `{}`、`USD` | 用量计价表与显示货币。 |
| `dailyBudget`、`taskBudget` | `null` | 可选的费用上限。 |
| `worktreeRoot` | `~/.codex/worktrees` | 隔离 worktree 的存放位置。 |
| `endpointFile` | `~/.dsh/codex-subagent/endpoint.json` | 端点发现文件；令牌在此。 |
| `workersFile` | `~/.dsh/codex-subagent/workers.json` | 注册表、历史、用量、偏好、审批审计。`0600`，原子重命名。 |
| `maxResultChars` | `20000` | 返回给调用方的保留结果文本上限。 |
| `readWaitSeconds` | `45` | `dsh_read_result` 的默认长轮询窗口。 |
| `assumeDefaults` | `true` | 允许 worker 做可逆假设并报告。 |
| `assumptionPolicy` | `""` | 追加的项目专属假设规则。 |
| `taskTimeoutSeconds` | `240` | `dsh_task` 与 `dsh_wait` 的默认/最大阻塞秒数（1–240）。 |
| `waitTimeoutMs` | `240000` | `dsh_wait` 默认预算（1000–240000 ms）。 |
| `maxWorkers` | `12` | 全局 worker 与并发槽位数。 |
| `workerTtlMs` | `86400000` | 空闲 worker 清理前的保留时间。 |
| `dispatchPerMinute`、`dispatchWindowMs` | `10`、`60000` | 投递速率限制。 |
| `maxHops` | `1` | 旧配置，为兼容保留。 |
| `approvals` | `true` | 为桥管理的 worker 拦截 `approval/request`（`false`：走 DSH 原生流程）。 |
| `approvalTimeoutSeconds` | `600` | 待处理审批的过期秒数，限制在 1–86400。 |

## 护栏

- **速率限制。** 每 `dispatchWindowMs` 最多 `dispatchPerMinute` 次投递；错误会告知重试时间（`rate limit: 10 dispatches per 60s reached; retry in 23s`）。
- **并发。** `maxWorkers` 个槽位由桥管理的所有 worker 共享；spawn 出来的 worker 在本轮结束后仍占槽，直到 `dsh_close`（或空闲超过 `workerTtlMs`）。阻塞中的 `dsh_task` 等待者不额外占槽；进行中的 spawn 会在第一次 await 之前先占位，避免并行 spawn 超额。
- **工作区去重。** `workspace: true`（或指定标题）会为规范化后的 `cwd` 创建或复用 DSH 项目。同一标题只能对应一个目录：若该标题已被另一个路径占用，桥不会创建第二个项目，而是返回 `skipped: true, reason: "duplicate-title"` 以及已有项目的路径。项目写入按宿主串行化，避免并行 spawn 竞争；省略 `workspace` 时只复用已有项目。
- **持久化。** 结果保存在 `workers.json`（最近 200 个操作），重启后仍在；未回答的问题和待处理审批永不自动放行。审批决定保留最近 200 条审计。
- **配置热重载。** 在 DSH 设置页或插件配置里保存更改只替换插件实例，不杀死 Host 内的 worker。内存中的活动状态会移交给新实例；MCP 监听、Token 与已登记的 worker 名称保持不变。连续修改配置同样适用。
- **安全。** MCP 监听只绑定 `127.0.0.1`；每个请求都要携带本次安装的令牌，比较使用常量时间；含令牌的文件（`endpoint.json`、`workers.json`、Codex `config.toml`）以 `0600` 写入。Hook 命令只带插件自有的参数标记，不含令牌。不要提交或粘贴 `endpoint.json` 或 MCP URL。

## 工作原理

![任务生命周期：Codex 委派、桥接器路由、DSH 执行、Codex 收取结果。需要审批时暂停 worker，由 Codex 决定允许一次或拒绝——绝不静默放行。](docs/assets/workflow-zh.svg)

插件行加载时启动 MCP 服务。每次工具调用先校验参数、解析 worker，再通过 `ctx` 与 DSH 宿主交互（agents、sessions、模型选择、工具、事件），然后等待 DSH 会话事件。面板路由只对本机 owner 开放，返回与工具相同的状态和历史。

## 可选的配套 Skill

技能式委派可使用仓库里的 `skills/deepseek-worker/SKILL.md`（`deepseek-worker`）。自动编排使用 MCP 与 Codex Hook，不需要个人 Skill。要使用它，把该 Skill 放进 Codex 的 skills 目录，或让 Codex 指向本仓库。

## 兼容性

- **MCP 协议版本：** 接受 `2025-06-18`、`2025-03-26`、`2024-11-05`，服务端按协商版本应答。支持 `tools/list`、`tools/call`、`ping`、`initialize`。
- **DSH：** 同时支持 `0.2.x`（无 Team 工具）与 `0.3.x`（团队模式、交互式问题）；运行时矩阵分别校验两套依赖树。Node.js `>=20`。
- **Codex：** 经 HTTP 的 MCP 与命令 Hook；Hook schema 已对安装的 Codex CLI 校验。

## 可靠性与恢复

- `workers.json` 原子写入（`0600`，临时文件加重命名），是 worker、操作、每日用量、偏好、游标、基线和审批审计的事实来源。文件损坏会报错，不会静默重置。
- DSH 或桥重启后，worker 按存储的 id 重新挂到会话；worker 不再运行时，该轮报告为 `closed`/`offline`/`not_found`，不会被重新投递。关闭时尚未回答的问题等待者以 `Bridge stopped` 失败，之后以 `cancelled` 出现。
- 修改插件配置触发的热重载不会丢失上述活动状态，也不会取消正在等待的提问或审批。真正停止插件（禁用、卸载或退出 Host）时才会停止旧监听，并在没有接替实例的短暂交接窗口结束后取消等待者。
- `dsh_wait` 超时不会取消 worker；用相同 targets 再次调用 `dsh_wait` 即可。只有 `dsh_cancel` 会取消当前轮，且会报告取消是否已确认。
- `dsh_status` 与 `dsh_logs` 显示每个 worker 最近 50 条范围内的活动事件；`dsh_result` / `dsh_read_result` 即使答复已被别的调用取走，也能读取保留的答复。
- 桥拒绝在同一个 `workers.json` 上启动第二个实例；端点文件里的 pid 让 `status` 与 `doctor` 报告上一个进程是否存活。
- 升级路径：`dsh-codex-subagent install --replace` → 重启 DSH 与 Codex → 重新信任 Hook → `doctor`。

## 从 1.x 升级

2.0 更改了包名和若干标识，使新桥在升级期间能与旧桥并存：

| 项目 | 1.x（`dsh-subagent-bridge`） | 2.0（`dsh-codex-subagent`） |
|---|---|---|
| npm 包 / 插件行 `name` | `dsh-subagent-bridge` | `dsh-codex-subagent` |
| 插件行 `id` | `subagent-bridge` | `codex-subagent` |
| MCP 服务名 | `dsh-bridge` | `dsh-codex-subagent` |
| 状态目录（`endpoint.json`、`workers.json`） | `~/.dsh/bridge/` | `~/.dsh/codex-subagent/` |
| Hook 运行时目录 | `$CODEX_HOME/dsh-subagent-bridge/` | `$CODEX_HOME/dsh-codex-subagent/` |
| 手动插件的默认端口 | `47821` | `47821`（随包补丁） |
| CLI 安装器的默认端口 | — | 从 `47831` 起探测并持久化所选端口 |
| Hook 参数标记 | `--dsh-bridge-hook-v1` | 不变，有意保留 |

- 运行 `dsh-codex-subagent install --replace` 退役旧的 profile 依赖与 bundle、cordis 行、旧 MCP 服务和本桥 Hook。不传 `--replace` 时旧注册保持不动，并打印警告。
- 旧的 1.x 数据（`~/.dsh/bridge/`）**不会迁移**：留在原处，2.0 不读取。需要旧历史请自行备份；新 worker 与历史从 `~/.dsh/codex-subagent/` 开始。
- 自定义 MCP 客户端（Claude Code、脚本）必须改指新服务名和新 `endpoint.json` 的 URL；Hook 需在 Codex 里重新信任。
- 除新增的 `approvals`、`approvalTimeoutSeconds` 外，插件配置键不变；`orchestrator`、`routes`、`projectRoutes`、`prices` 与预算会保留，但行 id 变了，若自定义过旧行请把配置复制到 `codex-subagent` 行。

## 开发

```bash
npm install
npm run build       # tsc，并把 panel/locale/文档复制进自包含的 dist/
npm run typecheck   # tsc --noEmit
npm test            # 先构建，再 node --test test/*.test.mjs
npm run test:unit   # 只跑测试（使用 dist/，需先构建）
npm run pack:release  # 构建并在 output/ 生成 npm tarball
npm run test:compat   # 可选：对真实 DSH 0.2/0.3 依赖树的运行时矩阵
npm run test:codex    # 可选：对安装的 Codex CLI 做 Hook 检查
```

源码是 TypeScript：`src/`、根目录 `index.ts` / `client.ts`；构建产出 `dist/`，它是唯一发布的产物且自包含（面板资源、locale、skills、`cordis.patch.yml` 以及重写过的 `dist/package.json`）。`dist/` 由 `npm run build` 生成，不纳入版本库。测试从 `dist/index.js` 导入，所以务必先构建再跑。所有 TypeScript 源码均采用严格类型检查；测试套件还会拒绝源码中的 `any`、`unknown` 以及 TypeScript 抑制指令。

中英文 README 插图由 `docs/illustrations/build.mjs` 生成到 `docs/assets/`，可运行 `npm run docs:illustrations` 重新生成。请修改生成脚本，不要手改生成的 SVG。

## 相关 DSH 插件（上游生态）

以下是由上游作者维护的其他社区插件，仅为方便查阅而列出，不属于本仓库的组成部分。

| 插件 | 作用 |
|---|---|
| [dsh-predict](https://github.com/Dogtiti/dsh-predict) | 把下一条指令预测为占位文本；`Tab` 接受 |
| [dsh-input-history](https://github.com/Dogtiti/dsh-input-history) | 在输入框用 `↑` / `↓` 回看历史消息 |
| [dsh-quota-meter](https://github.com/Dogtiti/dsh-quota-meter) | 在模型选择器旁显示供应商额度 |
| [dsh-provider-icons](https://github.com/Dogtiti/dsh-provider-icons) | 在模型名旁显示供应商标识 |

## 许可

MIT。原始作品 © 2026 [Dogtiti](https://github.com/Dogtiti)；修改和 2.0 重写 © 2026 [pqcqaq](https://github.com/pqcqaq) 及 `dsh-codex-subagent` 贡献者。完整许可见 [LICENSE](LICENSE)。
