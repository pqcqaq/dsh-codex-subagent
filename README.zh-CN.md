# dsh-subagent-bridge

> 从 Codex、Claude Code 或其他 MCP 客户端向 DeepSeek Harness 派发任务，跟踪进度并验收结果。

[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![dsh](https://img.shields.io/badge/DSH-%5E0.2.1--0%20%7C%7C%20%5E0.3.0--rc.1-2f6fed)](https://github.com/deepseek-ai/deepseek-harness)

[English](README.md)

**[正式版 1.0.0](https://www.npmjs.com/package/dsh-subagent-bridge/v/1.0.0)** 包含任务面板、模型分工和可选的 Codex Hook。已有用户请先看[升级说明](#升级说明)。

插件运行在 Harness 宿主进程内，对外暴露一个回环 MCP 端点。它通过宿主的会话、模型和项目服务工作，无需读取 DSH 凭据文件。

## 编排模式

连接下文的 Codex MCP 后，在本机 DSH 输入区点 **任务 → 模型分工**，选好执行模型并保存。默认使用**自动**模式。点 **Codex Hook → 一键配置**，在 Codex 的 **设置 → Hooks** 或 CLI 的 `/hooks` 中检查并信任两项 Hook。然后直接说“给登录页加验证码，补测试”。无需维护个人调度 Skill。未安装 Hook 时，仍可明确要求“用编排模式”。

[查看分工、任务面板、批量编排、费用与 Git 隔离指南](ORCHESTRATION.md#中文)

## 特性

- **一次调用，一个答案。** `dsh_task` 开会话、投递消息、阻塞到这一轮结束，只返回最终的助手文本。
- **并行 worker。** `dsh_spawn` 立即返回；`dsh_wait` 阻塞到其中任意一个到达终态。
- **按次指定模型与项目。** 把 worker 钉在 `provider/model` 上、归入指定项目，且不改动 profile 默认值。
- **排队或插话。** 由调用方决定后续消息是等当前回合，还是插进当前回合。
- **默认无人值守。** worker 被告知采用合理默认继续，而不是停下来提问。
- **会话隔离。** 派发、问答和结果读取限定在本桥管理的 Worker 内。

## 环境要求

- DeepSeek Harness `^0.2.1-0 || ^0.3.0-rc.1`。

## 安装

```bash
git clone https://github.com/Dogtiti/dsh-subagent-bridge
```

在 DSH 里打开 **Plugins → 添加**，选择该目录。启动后插件监听 `127.0.0.1:47821`，并写入端点文件：

```json
{
  "url": "http://127.0.0.1:47821/mcp/<token>",
  "port": 47821,
  "token": "<token>",
  "pid": 12345,
  "startedAt": "2026-10-22T12:30:00.000Z"
}
```

`~/.dsh/bridge/endpoint.json`，目录 `0700`，文件 `0600`。

## 连接

### Codex

```bash
codex mcp add dsh-bridge --url "$(node -p "require(process.env.HOME+'/.dsh/bridge/endpoint.json').url")"
codex mcp list                # 验证
```

需要断开连接时，运行 `codex mcp remove dsh-bridge`。

桌面 App 与 CLI 共用 `~/.codex/config.toml`，两端都能看到。token 放在 URL 路径里，因此不需要环境变量——桌面 App 从 Finder 启动时拿不到自定义环境变量。也支持 `Authorization: Bearer <token>`。

### Claude Code

```bash
claude mcp add --transport http dsh-bridge "$(node -p "require(process.env.HOME+'/.dsh/bridge/endpoint.json').url")" --scope user
```

## 用法

```js
// 同步：等这一轮跑完，直接拿答案
dsh_task({ prompt: "审一下 src/bridge.ts 的错误处理", cwd: "/repo" })

// 并行派发。任一任务结束或提问时，检查结果并继续等待剩余任务
dsh_spawn({ task_name: "audit_api", message: "…", cwd: "/repo" })
dsh_spawn({ task_name: "audit_ui",  message: "…", cwd: "/repo" })
dsh_wait({ targets: ["audit_api", "audit_ui"], timeoutMs: 240000 })

// 续派：复用已有 worker 的上下文
dsh_followup({ worker: "audit_api", message: "把第 3 条展开，附上补丁" })
```

## 工具

| 工具 | 作用 |
| --- | --- |
| `dsh_policy` / `dsh_orchestrate` / `dsh_workflow` | 读取分工、启动编排、跟踪进展与验收 |
| `dsh_batch` | 按依赖关系和文件归属调度任务 |
| `dsh_status` / `dsh_result` / `dsh_logs` | 查看进度、结果和事件 |
| `dsh_cancel` / `dsh_worktree` / `dsh_usage` | 请求取消、检查隔离变更、汇总费用 |
| `dsh_task` | 同步派活：开会话、投递、阻塞到回合结束，返回最终回答，外加 `operationId`、`requestId`、`usage` 和实际使用的模型 |
| `dsh_spawn` | 异步派活：立刻返回 `task_name` + `sessionId` |
| `dsh_followup` | 在已有 worker 上再派一轮，复用其上下文 |
| `dsh_wait` | 一次等多个 worker，任一到达终态即返回 |
| `dsh_close` | 关闭 worker 并释放名额（会话保留） |
| `dsh_answer` | 回答 worker 提出的问题（有已知限制，见下） |
| `dsh_list_workers` | 列出本桥开的 worker 及实时状态 |
| `dsh_dispatch` | 向本桥创建的会话投递一条消息，返回 `requestId` 与 `seqAtDispatch` |
| `dsh_read_result` | 长轮询读取 `seqAtDispatch` 之后产生的助手文本 |
| `dsh_list_sessions` | 只列会话元数据（id、标题、cwd、是否运行、最后活动时间） |

从 RC6 开始，MCP 只能列出、续接、派发或分叉本桥创建的会话。旧版只保留派发记录、无法确认创建来源时，仍可读取已保存的回执。会话离线或用户在 DSH 接手后，请另开 Worker。Worker 等待提问时，请先回答再续派或关闭。`dsh_read_result` 只返回保留的派发窗口内的回复。编排默认复用已有项目，只有显式传入 `workspace: true` 才会新建项目。

启动时插件独占端点文件和任务记录文件，成功监听后才恢复任务。端口或文件冲突时，新实例停止启动并记录原因，保留原实例的连接信息。遇到损坏或不支持的记录格式，先备份并检查任务文件。

### 指定模型

```js
dsh_task({ prompt: "…", model: "zai-coding-cn/glm-5.3", reasoningEffort: "max" })
dsh_spawn({ task_name: "review", message: "…", model: "opencode-go/deepseek-v4.1-flash" })
```

- 写法是 `provider/model`；只写模型名时沿用当前默认 provider。
- `reasoningEffort` 可选，取值随模型。
- 不传则完全不动会话。
- 切换发生在第一次 prompt 之前，所以 worker 第一轮就已经在新模型上跑，且不会改动 profile 的默认模型。

### 团队模式

`dsh_task` 和 `dsh_spawn` 支持 `team: true`：在 worker 的第一条消息之前，给它所在的根会话开启 DSH Team 模式，worker 从第一轮就带共享任务板和队友工具。要求 Host 组合了 `@deepseek-ai/dsh-agent-team`；未组合时调用会明确报错，不会静默降级。`dsh_followup` 沿用 worker 已有的模式。

### 项目归属

DSH 把会话分组为项目；新建会话默认落在「未分组」，除非所在目录已经是项目。

```js
dsh_task({ prompt: "…", cwd: "/repo/clawer", workspace: true })    // 创建，标题取目录名
dsh_spawn({ task_name: "w1", message: "…", cwd: "/repo/clawer", workspace: "Clawer" })
dsh_task({ prompt: "…", cwd: "/repo/clawer" })                     // 只复用
```

目录不存在会先创建（登记要求目录已存在）。已是项目则复用且**不改标题**。返回里带 `workspace: { id, title, path }`。项目操作失败不会让派发失败。

### 排队或插话

DSH 的「繁忙时的发送行为」只有两种：

| `mode` | 行为 |
| --- | --- |
| `queue`（默认） | 等当前回合结束，作为新回合投递 |
| `steer` | 插入当前回合，模型在下一步就能看到 |

```js
dsh_followup({ worker: "w1", message: "接下来只改 src 下的文件", mode: "steer" })
```

两个实测结论：

1. **`steer` 不打断正在执行的工具调用。** worker 若正卡在 `sleep 90` 里，要等那次调用返回才看得到消息（实测 70 秒）。真的停下是界面上的「取消」，不是投递模式。
2. **`steer` 不新开回合** —— turn 编号不变，所以桥等的是**当前**回合结束；等「下一个回合」会一直阻塞到超时。

`dsh_task` 对运行中的会话默认拒绝，除非传 `mode: "steer"`，错误信息里也这么写。插话的回复与原任务同一回合，所以桥以**自己那条用户消息**为锚点取回答，而不是这一轮最后一条助手文本。

### 无人值守

调用 `ask_user_question` 的 worker 会等人回答。调用方是另一个 agent 时，没有人在这。因此桥给每个派发的任务追加一条常驻指令：

```
(If information is missing, or a choice between options is required, pick the most
 reasonable default, finish the task, and state the assumption in one line. Do not
 hand the decision back to the user and do not call ask_user_question.)
```

普通派发默认开启（`assumeDefaults: false` 可关闭）。编排、批量工作流及已提到 `ask_user_question` 的消息不追加这条指令。

想换成中文——或者任何自己的措辞——用 `assumptionPolicy`：

```yaml
config:
  assumptionPolicy: "如果缺少必要信息，直接采用最合理的默认做法做完，并在结果里用一行说明你的假设。"
```

> 指令正文是中文时，桥用全角括号包裹；英文等其他语言用半角括号。

### 问题上报

worker 真的提问时，`dsh_wait` 会把问题带出来：

```jsonc
{
  "status": { "w1": "running" },
  "pendingQuestion": {
    "callId": "call_abc",
    "questions": [{ "id": "mode", "question": "用哪种模式？", "options": [{ "label": "快速" }] }]
  },
  "next": "blocked on a question: answer it with dsh_answer, or call dsh_wait again"
}
```

`dsh_answer({ worker, answers: [{ id: "mode", selected: ["快速"] }] })` 提交答案。

**宿主兼容性**  宿主将问题交给桥的监听器时，可以在阻塞期间直接回答。其他情况下尝试 `userQuestions.answer()`，返回 `answered: false` 时请在 DSH 中处理。

## 升级说明

从 `0.24.x` 或更早的候选版升级时，先等运行中的任务结束，再备份 `workers.json`。回退到旧版前也请备份，新版的编排记录可能被旧版覆盖。

在 RC6 和 RC7 中，DSH 注入项目指令、运行环境、Skill 目录或时间信息时，任务可能被误标为 `interrupted`。RC8 已修复此问题。旧版中被标记为中断的任务可能仍在执行，重试前请先检查 DSH 会话和文件变更。

- **派发方向** Codex 和 Claude Code 仍可通过 MCP 使用 `dsh_dispatch` 向 DSH 派发任务。RC7 移除了反向调用本机 CLI 的 `codex_dispatch` 和 `claude_dispatch`。旧 CLI 配置会被忽略。手动复制过 `delegate-to-external-agent` 的用户可移除该 Skill。
- **连接和历史任务** 保留原来的端口和端点文件即可复用 MCP 连接。`dsh_wait` 可以读取已保存的结果。无法确认由插件创建的旧会话不能续派，请新建 Worker。
- **任务面板** 新安装默认启用。沿用旧配置时，若 DSH 输入区未显示“任务”，请在插件的 `config` 中加入 `dashboard: true` 并重新加载插件。
- **自动编排** 如需启用或更新 Codex Hook，请在任务面板操作，并在 Codex 中检查并信任命令。升级插件本身不会写入 Codex 配置。

## 配置

```yaml
- insert:
    - id: subagent-bridge
      name: 'dsh-subagent-bridge'
      config:
        port: 47821
        dashboard: true
```

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关；关闭后不监听、不写端点文件 |
| `port` | `47821` | 回环端口；固定端口让客户端 URL 重启后依然有效 |
| `orchestrator.mode` | `auto` | Codex 编排策略，可选 `auto`、`manual`、`strict`、`off`。一键安装 Hook 后支持自动触发 |
| `dashboard` | `false`，新安装的插件配置为 `true` | 在 DSH 输入区提供任务面板入口，沿用宿主的所有者权限 |
| `endpointFile` | `~/.dsh/bridge/endpoint.json` | 端点与令牌写入位置 |
| `maxResultChars` | `20000` | 单次结果载荷上限（保留开头） |
| `taskTimeoutSeconds` | `240` | `dsh_task` 等待上限（客户端可覆盖，最大 240） |
| `assumeDefaults` | `true` | 追加「自行决策」指令 |
| `assumptionPolicy` | 空 | 替换指令正文；空表示用内置英文默认 |
| `workersFile` | `~/.dsh/bridge/workers.json` | worker 注册表（`0600`）；先写临时文件再 rename，崩溃不会写坏 |
| `maxHops` | `1` | 保留旧配置的禁用行为。`0` 禁止派发，正数均允许向 DSH 派发 |
| `dispatchPerMinute` | `10` | 每个窗口允许的派发次数 |
| `dispatchWindowMs` | `60000` | 窗口长度 |
| `maxWorkers` | `12` | 全局 worker 上限 |
| `workerTtlMs` | `86400000` | 记录过期后不再占名额 |
| `waitTimeoutMs` | `240000` | `dsh_wait` 默认超时 |
| `readWaitSeconds` | `45` | `dsh_read_result` 默认长轮询时长 |

端口被占用时宿主记录启动警告，原端点文件保持不变。

## 护栏

**速率。** `dispatchPerMinute`（默认 10）拦截突发与紧循环重试：

```
rate limit: 10 dispatches per 60s reached; retry in 23s
```

**名额。** 全局一个池子，上限 12 个（`maxWorkers`），不区分工作目录。完成的 worker 在 `dsh_close` 之前仍占名额；记录超过 24 小时自动不再计数。阻塞式 `dsh_task` 只登记、不占名额。

**项目归属。** `workspaceRegistry.create` 只按 canonical path 去重，因此不同目录可以同名。若请求新建的标题已经被别的目录占用，桥拒绝创建：worker 保持未分组，结果显示 `workspace: { skipped: true, reason: 'duplicate-title', title, existingPath, path }`。命中本目录已有项目时照常复用，不受影响。

**持久化。** `workers.json` 保存注册表与每轮基线：重启后 worker 仍在，已完成的直接回放缓存答案，冷会话报告 `offline`，目标为 200 条，活跃任务和待处理隔离目录等受保护记录可超出该数量。

**安全。** 只监听回环；每个请求都要令牌（路径或 bearer 头），常量时间比较；令牌只生成一次并持久化。拿到端点文件等价于能向会话投递消息——保持 `0600`/`0700` 权限。DSH 自身的 sandbox 与审批规则对投递内容依然生效。

## 工作原理

```
Codex / 任意 MCP 客户端
  │  POST /mcp/<token>   JSON-RPC（无状态，单次 JSON 响应）
  ▼
dsh-subagent-bridge（宿主进程内）
  · node:http 监听 127.0.0.1:47821
  · initialize / tools/list / tools/call / ping
  · sessionController.prompt({ sessionId, requestId, mode, content })
  · sessions.get(id).snapshotEvents() 读回文本
```

协议是 streamable HTTP 的无状态子集：每个 POST 返回一个 `application/json`，没有任何推送，所以结果靠长轮询取。客户端一断开，服务端立刻停止等待。

## 可选的配套 Skill

自动编排可以直接使用 MCP 和 Codex Hook，无需维护个人 Skill。若偏好通过 Skill 委派，仓库提供 `deepseek-worker`。

```bash
mkdir -p ~/.codex/skills && cp -R skills/deepseek-worker ~/.codex/skills/
```

## 兼容性

- DSH `^0.2.1-0 || ^0.3.0-rc.1`（`engines.dsh`）。
- MCP 协议版本 `2025-06-18`、`2025-03-26`、`2024-11-05`；未知版本回落到最新。
- 选模使用当前 worker 的会话接口。DSH 0.2 系列依赖宿主的 `selectForNextRequest` 适配，0.3 系列使用 `agent.model.select`。宿主只允许保存全局默认值时会停止选模。

## 可靠性与恢复

- 派发前保存会话和请求 ID。响应丢失时标记为结果未知，请先查看 `dsh_list_workers` 和原会话，再决定是否重试。明确拒绝会恢复原记录，并释放新占用的名额。
- 关闭 worker 会释放名额；后续 follow-up 可以在容量检查后重新打开。准备过程中发生关闭时，不再发送该次待派发消息。
- 取消 `dsh_task` 会结束等待，但 Host 中的任务可能仍在运行。应使用 `dsh_wait` 查看原任务，避免重复派发。
- 读取结果的游标不能越过本 bridge 首次派发的历史基线，但可回看此前由 bridge 派发产生的结果。

## 开发

使用 `npm run pack:release` 在 `output/` 生成安装包。发布包按版本区分内部模块路径，避免宿主热加载入口时复用旧模块。若宿主未重新加载入口，请重启 DSH，并通过 MCP 握手或 `dsh_policy` 核对版本。先运行 `npm run test:compat`，再把新旧两个安装包放在 `output/` 中，使用 `node integration/upgrade.mjs 0.24.0` 可在仓库内的独立目录验证同进程升级、重载、回退和卸载。

```bash
npm test
npm run test:compat
npm run test:codex
```

`npm test` 检查桥的行为和 MCP 工具契约。`npm run test:compat` 在仓库 `node_modules` 中按版本安装 DSH 测试包，使用 0.2.1-rc.5、0.3.0-rc.1、0.3.0-rc.2 的会话和选模组件运行隔离 Hook、回环 MCP、限流切换、独立评审和返工验收。桌面命令传输和模型回答由测试模拟，不使用你的账号。可选的 `npm run test:codex` 需要本机 Codex CLI，会在隔离目录中检查 Hook 安装、信任状态和移除。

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

测试覆盖 MCP 工具契约、并发派发、问答、用户接手、模型路由、取消与恢复、升级和端口冲突。

## 相关插件

| 插件 | 说明 |
| --- | --- |
| **dsh-subagent-bridge**（本仓库） | 通过 MCP 将任务派给 DSH Worker，由调用方验收结果 |
| [dsh-predict](https://github.com/Dogtiti/dsh-predict) | 预测下一条指令并显示为占位文字，`Tab` 采纳 |
| [dsh-input-history](https://github.com/Dogtiti/dsh-input-history) | 输入框中按 `↑` / `↓` 回填历史消息 |
| [dsh-quota-meter](https://github.com/Dogtiti/dsh-quota-meter) | 在模型选择器旁显示供应商额度余量 |
| [dsh-provider-icons](https://github.com/Dogtiti/dsh-provider-icons) | 在模型名旁显示供应商品牌 logo |

## 许可

MIT © [Dogtiti](https://github.com/Dogtiti)
