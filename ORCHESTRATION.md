# 编排模式 · Orchestration

[中文](#中文) · [English](#english)

## 中文

在 DSH 输入区点「任务」，会打开当前 DSH 实例的任务页面。进入「模型分工」，把负责人保留为「当前主会话（Codex）」，选一个 DSH 执行模型，保存。新安装的插件包会启用入口。升级后仍使用旧配置时，在插件配置中增加 `dashboard: true`。关闭入口不影响 MCP。

### 一次配置 Codex Hook

1. 完成 [Codex MCP 连接](README.zh-CN.md#codex)，确保 DSH 和本机 Codex 使用同一个用户目录。本地 Hook 需要独立的 Node.js，建议 22 或更高版本。
2. 在本机面板选 **任务 → 模型分工 → Codex Hook → 一键配置**。面板只在本机回环地址提供安装和移除功能，安装范围为 Codex 用户级。也可以用 CLI 的 `dsh-codex-subagent install` 一次完成插件、MCP 与两项 Hook 的安装（`--no-hooks` 可跳过 Hook，`--no-mcp` 可跳过 MCP 注册）。模式与模型分工可以按项目覆盖，工作目录向上寻找最近的配置。
3. 在 **Codex 设置 → Hooks** 或 CLI 的 `/hooks` 中检查并信任两项 DSH Hook。新建会话，发送一条消息，然后回到面板点「检查状态」。**已写入**表示文件已配置，**已收到调用**表示本次 DSH 启动后收到了提交消息时的策略查询。它无法证明所有 Hook 均受信任或模型已派单。检查具体派单请看任务列表。
4. 直接说「给登录页加验证码，补测试和文档」。无需维护个人 Skill。未安装 Hook 的客户端可以明确要求「用编排模式」或使用 MCP 提示词 `orchestrate`。

| 模式 | 行为 |
| --- | --- |
| 自动 `auto`（默认） | 通过消息提交 Hook 把开发、调试、测试、审查及项目文档请求交给 Codex 判断并编排。普通问答直接回答，允许当次明确退出 |
| 手动 `manual` | 明确要求编排时才启用 |
| 关闭 `off` | 不注入编排指令，拒绝新建编排。保留普通 MCP 工具及现有工作流 |
| 强制 `strict` | 要求开发走编排，并通过工具调用 Hook 拒绝直接编辑、原生子代理、普通派发捷径和大部分 Shell 命令。只允许少量简单检查命令。构建和测试应委派给 DSH |

**触发边界** 采用 [Codex 命令 Hook](https://learn.chatgpt.com/docs/hooks)。`UserPromptSubmit` 和匹配的 `PreToolUse` 通过回环 MCP 自动调用 `dsh_policy`，只提交工作目录和事件类型。Hook 不发送提示词、转录或命令内容，不会自行创建付费任务。Codex 根据当前请求决定如何调用编排工具。关闭模式也需查询模式。

**离线与限制** 命令 Hook 在 DSH 离线时尝试读取上次保存的项目模式，使用安装时的默认配置作为后备。强制模式届时仍会拦截受支持的直接执行，自动模式要求模型说明阻塞。Hook 只能约束 Codex 提供的事件，未受信任、禁用、执行器故障、超时以及未覆盖的工具都可能导致限制无法生效。不要将强制模式当成文件权限或安全沙箱。

**配置文件** 插件只在点击安装或更新时合并 `$CODEX_HOME/hooks.json`（通常为 `~/.codex/hooks.json`），保留其他条目，已有文件会在同目录生成 `.dsh-*.bak` 备份。独立辅助脚本位于 `$CODEX_HOME/dsh-codex-subagent/`。安装命令中不含 MCP 令牌。更换脚本、Node 路径、端点文件位置或插件默认模式后，检查是否显示「待更新」，更新后重新审查。通过面板修改模式无需重新安装。卸载 DSH 插件前先点「移除」，或运行 `dsh-codex-subagent uninstall`；它保留个人配置、备份和模型分工。

### 权限与审批

- **权限档位** 每次派发可用 `permission` 指定 worker 的 DSH 权限档位：`read-only`、`workspace-write`、`danger-full-access` 或 `auto`（DSH 自动审批审查）。省略表示沿用 DSH 默认档位，桥不会改动用户的默认设置。`dsh_spawn`、`dsh_task`、`dsh_followup`，以及 `dsh_batch` 的整批/单项、`dsh_orchestrate` 的整次编排/单项工单都接受该参数；单项声明优先于整批或整次编排的默认值。权限在 worker 第一次 prompt 之前生效；之后的调用不传该参数时保持 worker 当前档位，再次传入才切换。`auto` 只有在宿主加载并启用了 `dsh-experimental-auto-review`（注册了 auto 预设）时才可用，否则返回明确错误。可先调用只读的 `dsh_permissions` 查看当前宿主提供的档位和审批路由状态。档位不可用或切换失败时派发会明确报错，不会静默降级为默认档位。
- **审批路由** 默认 `approvals: true`：当 DSH 对桥管理的 worker 发起工具审批（`approval/request` 事件）时，桥接管该请求并暂停这一轮，在 `dsh_wait`、`dsh_task`、`dsh_status`、`dsh_batch` 与 `dsh_workflow` 的结果里给出 `pendingApproval`（含 `id`、`worker`、`taskName`、`sessionId`、`toolName`、`reason`、`requestedAt`、`expiresAt`），状态为 `waiting_approval`。调用方先用 `dsh_approvals` 查看待处理请求与最近决定（可按 `worker` 过滤），再用 `dsh_decide_approval({ id, decision: "allow-once" | "reject", reason? })` 决定：`allow-once` 只允许这一次工具调用，`reject` 拒绝它。重复提交同一决定是幂等的，并返回 `alreadyResolved: true`。决定后调用 `dsh_wait`（或对工作流再次 `dsh_workflow`）查看后续。审批超时默认 600 秒（`approvalTimeoutSeconds`，1–86400）；超时、工具调用被中止、worker 被关闭/清理或桥重启都会把请求记为 `cancelled`，不会放行。每次决定写入 `workers.json` 的审批审计（保留最近 200 条），重启时未决请求按 `cancelled` 归档。`approvals: false` 时桥不接管，审批交回 DSH 原生流程；宿主没有 `approval/request` 能力时同样走原生流程。审批只针对桥管理的 worker 会话，其他 DSH 会话不受影响。

### 负责人如何调度

[内置提示词](src/prompts.ts) 分为主会话调度、DSH 规划、单项执行和验收四部分。它们根据以下公开文档独立编写。

| 参考 | 插件采用的做法 |
| --- | --- |
| [Antigravity Orchestrator](https://antigravity.google/docs/models/) | 先读代码和定验收条件。执行者遇到接口不符、需要扩大范围或同一验证连续两次失败时，返回 `BLOCKED:` 和证据，由负责人重新判断 |
| [Codex Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents) | 并行调查互不依赖的问题。负责人核对真实改动，避免和执行者同时做一件事 |
| [Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams) | 声明任务依赖和写入范围。调度器等待前置任务完成，同一项目内有交集的写入任务依次执行 |

例如“给登录页加验证码，补接口文档”。负责人先定义过期和重复使用时的预期行为。接口任务和界面任务可以同时改各自的文件，文档任务等接口完成再开始。负责人会核对实际改动和测试。若接口返工，调度器会让声明了 `dependsOn` 的直接和间接下游任务重新执行。无关任务保留结果。负责人还要检查工单未声明的依赖。

### 模型分工

- **方案与验收** 默认由当前会话负责。它读代码，拆工单，检查实际差异和测试，最后确认交付。指定 DSH 模型后，插件可以自动派发方案、执行和验收任务。
- **执行** 只走 DSH。每项任务选一个模型，默认顺序轮转，可改随机。模型选择失败时依次尝试其余候选和备用模型。明确指定的模型优先，失败时报告原错误。执行期间只有 DSH 明确返回限流、额度不足、服务不可用等错误并确认本轮结束，且没有助手消息或工具执行记录时，才尝试下一个候选。插话、回执丢失、取消和明确指定模型时不会自动换模。每次尝试有独立的 `operationId`，可沿 `retryOf` 和 `nextOperationId` 查看。非阻塞派发按 worker 查询最新进度。
- **高级设置** 可为代码、界面、文档、独立审查、难题和调研指定模型池。单次指定 > 项目分类 > 全局分类 > 默认执行池。没有传 `type` 的普通派发保留原来的会话选择。项目配置按绝对路径保存。面板保存当前整套分工。子目录单独配置分类路由时，继续继承父项目的模式。
- **返工** 编排与批量任务不会附加普通派发的自动假设指令。默认在同一会话由原模型处理。达到返工上限后，只有明确启用升级并配置 `complex` 才能再尝试一次。独立审查是验收前的额外一轮，最终由负责人判断。
- **阻塞与验收** 执行者以 `BLOCKED:` 报告证据后，DSH 负责人可要求原执行者在同一文件范围和验收标准内调整做法，消耗一次返工额度。若需扩大范围，或由当前会话负责方案，则等待负责人决定。工作流的 `reviews` 依次保留评审意见、返工和最终验收依据。
- **约束** 插件只向 DSH Worker 派发任务，不会启动其他代理 CLI 或原生 Codex subagent。文件清单约束调度与提示词。实际文件权限由 DSH 和本机环境决定。外部编辑不受调度器控制。
- **任务面板** 仅向 DSH 允许的所有者开放，沿用宿主的登录和网络边界，无需复制 MCP 令牌。面板可查看进度、待回答问题、费用、变更文件、测试、评审历史和执行尝试，也可发起取消。自动关闭后，成功任务仍能通过“已完成”查到。独立部署到远程 DSH 时，页面跟随该宿主。用量页能按需查询已安装的 `dsh-quota-meter` 支持的提供商，供应商额度和本地预估费用分开显示。

### 一次完整的调用

```js
// 先读取项目规则，再由主会话给出工单。只传 goal、cwd 时，默认返回 plan_required。
dsh_policy({ cwd: "/work/shop" })
dsh_orchestrate({
  cwd: "/work/shop", goal: "增加登录验证码",
  tasks: [
    { name: "api", type: "coding", files: ["src/login", "test/login"],
      message: "实现服务端校验，复用现有验证码服务", acceptance: "错误、过期、重复使用均有测试" },
    { name: "docs", type: "documentation", files: ["README.md"], dependsOn: ["api"],
      message: "记录接口和失败行为", acceptance: "请求参数与实现一致" }
  ]
})
// 后续沿用返回的 workflowId。等待到期不会重新发送任务。
dsh_workflow({ workflowId, timeoutMs: 240000 })
dsh_result({ operationId })
dsh_logs({ operationId, limit: 10 })
// 根据实际检查结果选择一项
dsh_workflow({ workflowId, action: "revise", task: "api", feedback: "补过期边界测试" })
dsh_workflow({ workflowId, action: "accept", feedback: "已核对差异和实际测试结果" })
```

| 工具 | 行为 |
| --- | --- |
| `dsh_policy` | 获取内置调度指令与当前项目分工。提示词源文件为 [src/prompts.ts](src/prompts.ts) |
| `dsh_orchestrate` | 建立编排，默认立即返回。工单须有名称、范围、目标和验收标准。只读任务使用 `files: []`。可用 `permission` 为整次编排或单项工单指定权限档位 |
| `dsh_workflow` | 无参数时列出编排。有 ID 时查看进度、验收、返工、取消或恢复。重启时已收到全部完成回执且无需再派发的批次自动结束，调用方负责验收的编排自动恢复为待验收。其余运行暂停，检查后使用 `action: "resume"`。回执丢失时保留文件占用，收到对应结束事件后才能恢复。取消中的运行会自动核对迟到的中止事件 |
| `dsh_batch` | 批量执行独立或带依赖的任务，可只提供 `name` 和 `message`。支持 `waitFor: "all" / "any" / "first_success"`。提前返回后其余任务继续执行。默认自动关掉已完成 worker，保留结果。采用批次 `isolation: "worktree"` 时，即使省略 `files` 也会创建独立工作树 |
| `dsh_status` | 通过 `worker` 或 `operationId` 查看状态、时间、用量、最近活动及隔离目录的改动统计 |
| `dsh_result` / `dsh_logs` | 按派发 ID 获取截断上限内的答案或最近 50 个事件的摘要。日志不包含工具参数和工具输出 |
| `dsh_cancel` | 请求停止正在运行的这一轮。只有 `confirmed: true` 表示已收到中止事件。宿主不会取消队列，旧任务、结果未知和未轮到的任务不能直接取消。要阻止后续编排派发，使用 `dsh_workflow` 的 `cancel` |
| `dsh_list_workers` | 默认返回最近 50 个 worker，答案摘要最多 160 字符。支持 `root`、`status`、`offset`、`limit`（最多 200）和 `includeResults`。`phase` 表示执行结果，`closed` 表示名额已释放。旧客户端仍可按 `status: "closed"` 查询 |
| `dsh_usage` | 按项目、类型、执行模型汇总保留的记录。可按 `root`、`type`、`model`、UTC 日期 `day` 过滤 |
| `dsh_worktree` | 预览、检查冲突、选择文件合入或清理独立目录 |
| `dsh_permissions` | 只读：查看宿主可用的权限档位，以及审批路由是否由桥接管 |
| `dsh_approvals` | 列出桥管理的待处理工具审批与最近决定，可按 `worker` 过滤 |
| `dsh_decide_approval` | 决定一个待处理审批：`allow-once`（仅这一次调用）或 `reject` |

### 一次带审批的调用

```js
// 派发前可先确认宿主档位；传 permission 让 worker 在第一次 prompt 前切换档位
dsh_permissions({})
dsh_spawn({ task_name: "fix", message: "修登录校验并跑测试", cwd: "/work/shop", permission: "workspace-write" })
dsh_wait({ targets: ["fix"], timeoutMs: 240000 })
// → { status: { fix: "waiting_approval" }, pendingApproval: { id: "apr_…", toolName: "bash", … },
//     next: "blocked on approval: call dsh_decide_approval for each pendingApproval, then dsh_wait again" }
dsh_approvals({ worker: "fix" })
dsh_decide_approval({ id: "apr_…", decision: "allow-once", reason: "运行仓库测试" })
dsh_wait({ targets: ["fix"], timeoutMs: 240000 })
```

审批只暂停当前这一轮并等待调用方决定；它不改变 worker 的权限档位，也不代替 DSH 自身的沙箱。把 `permission` 与 `approvals` 结合使用，可以让写文件、跑命令等操作在明确授权后继续。

### 模型预检和验收

在创建会话或工作树之前，插件先通过宿主模型目录和调用配置检查候选模型。分类路由按配置的模型池和备选顺序尝试。未列备选的分类可回退到已配置的默认执行池。显式指定的模型保持固定，所有候选均不可用时返回阻塞原因。查看 `skippedModels` 可了解跳过的候选。旧宿主若只在创建会话后才能判定选模失败，插件会尝试归档自己新建、确认空闲且没有提交过提示的空会话。

默认精简编码和评审任务的工具说明。支持范围限制的宿主会在该轮内提供本地开发工具，`toolScope` 显示可用及选用数量。外部集成或特殊工具有需求时，可将 `dsh_orchestrate` 参数或 `orchestrator.compactTools` 配置设为 `false`。交接时限制依赖报告的篇幅，保留首尾和实际检查。目标、验收条件、文件范围和返工意见单独传递。

`dsh_workflow` 的工单报告最多预览 1500 字符。超长时返回 `truncated: true` 和 `result` 调用参数，使用 `dsh_result({ operationId })` 读取已保留的完整报告。若超过 `maxResultChars`，`retentionLimitReached` 表示原文也只保留到配置上限。验收以实际文件和检查记录为准。编排中未被相同命令重跑通过的失败检查会阻止验收。无法识别的命令仍需手动核实。

### 可选配置

下列模型与费率仅为示例。分工也可直接在面板设置。插件不附带任何用户的渠道、费率或账号信息。

```yaml
config:
  dashboard: true
  orchestrator:
    mode: auto
    planner: caller
    executor:
      pool:
        - { model: "provider/fast", reasoningEffort: high }
        - { model: "provider/other" }
      strategy: round_robin
      fallback: ["provider/backup"]
    concurrency: 8
    maxRevisions: 1
    independentReview: false
    escalate: false
  routes:
    review: { model: "provider/reviewer" }
    complex: { model: "provider/reasoner" }
  projectRoutes:
    /work/shop:
      documentation: { model: "provider/writer" }
  currency: USD
  prices:
    provider/fast: { input: 1, output: 3, cacheRead: 0.1, cacheWrite: 1 }
  dailyBudget: 10
  taskBudget: 1
```

存在未计价记录时，对应的汇总费用（`spent`、`estimatedCost` 或 `today`）返回 `null`。部分计价时另列已知小计和未计价次数。明确配置为零的费率仍显示零。费率按每百万 token 配置。DSH 上报的非缓存输入、输出、缓存读写分别计价，缓存费率缺省时采用输入价。插话在 DSH 实际投递时切分用量。日预算按 UTC 计算。普通派发的 `budget` 限制本次操作。未定价模型无法按金额拦截。重启保留当天累计费用，调整币种前请先归档原记录。

`dsh_batch` 和 `dsh_orchestrate` 的 `budget` 是整次工作流的总预算，包含方案、所有任务、重试、重新规划、返工和评审。设置后会串行派发，每次按剩余额度执行，并受 `taskBudget` 限制。需要给每个候选模型配置输入和输出价格。费用达到上限或已完成的请求缺少用量时停止派发。通过 `spent`、`budget`、`budgetExceeded` 和 `unpriced` 核对。所有金额限制都是**软限制**，单次模型请求可能超额，实际效果依赖宿主上报用量和支持取消。

批量与编排最多 24 项，并发参数 1–32，仍受全局 worker 名额和频率限制。默认 `retries: 0`，最多两次，只对已结束的执行失败重试。依赖未完成、同目录写入范围重叠的工单会排队。使用 `files` 显式声明范围才能进行冲突调度。审批、付费操作、部署以及向外部发送消息仍按原有权限处理。

### Git 隔离

```js
dsh_spawn({ task_name: "feature", cwd: "/work/shop", message: "补测试", isolation: "worktree" })
dsh_worktree({ operationId, action: "diff" })
// 仅在用户确认后执行
dsh_worktree({ operationId, action: "apply", files: ["test/login.js"], confirm: true })
dsh_worktree({ operationId, action: "cleanup", confirm: true })
```

使用 `cwd` 指定 Git 仓库根目录。`dsh_status`、`dsh_result` 与 `dsh_worktree` 提供文件和差异摘要，`checks` 列出最多 40 项识别到的前台 Bash 测试或构建检查。它记录运行器、结果及可用的退出码，不保存命令参数或原始输出。复合命令、后台任务和无法识别的工具可能没有结果。缺少记录不能视为通过。

从项目根目录的当前 HEAD 新建 `feat/dsh-…` 分支，目录位于 `~/.codex/worktrees/<name>/<repo>`，可配置 `worktreeRoot`。不复制未提交的修改。项目仍按原仓库归属。不同 worktree 不会自动同步，依赖任务能得到前序报告和工作目录。需要上游改动时，先核对并合入或使用同一目录串行执行。应用只写明示文件，先检查冲突，不提交、不推送。清理只移除干净工作树，保留分支。

注册表以用户权限保存工单、工作目录、模型配置、结果和用量。默认目标为 200 个 worker、200 次派发、100 个工作流。进行中的工作、未关闭的计数 worker、未清理的隔离目录和待验收任务可能超过目标，以避免丢失状态。请勿在任务中放入密钥。

## English

Open **Tasks → 模型分工** in the DSH composer. Select the current caller as planner and one or more DSH models as executors. Save once. The bundled patch enables the panel. For an older configuration, add `dashboard: true`. The owner-only page lives under the host's `api/codex-subagent` route. The panel is currently in Chinese.

After [connecting MCP](README.md#codex), use the local **Codex Hook → 一键配置** action, or run `dsh-codex-subagent install` from the CLI to install the plugin, MCP server and both hooks in one step (`--no-hooks` skips hooks, `--no-mcp` skips MCP registration). Review and trust both [command hooks](https://learn.chatgpt.com/docs/hooks) in Codex Settings → Hooks or CLI `/hooks`. Open a fresh conversation, send a request and use **检查状态**. “已写入” indicates a file change. “已收到调用” records a policy lookup since DSH started. The installer requires standalone Node.js (22+ recommended), merges and backs up the user's `$CODEX_HOME/hooks.json` and writes a helper under `$CODEX_HOME/dsh-codex-subagent/`. Use **移除** before uninstalling DSH, or run `dsh-codex-subagent uninstall`. MCP registration and Codex trust remain separate.

Mode defaults to `auto`. The hook queries policy for the working directory on prompt submission and matching tool events. It sends only the directory and event type. Codex decides which tasks to delegate, with no trigger phrase for development requests. Use `manual` for explicit activation or `off` to disable new orchestration. In `strict`, PreToolUse rejects ordinary edits, native subagents, direct dispatch shortcuts and most shell commands. Offline checks use saved project preferences and installation defaults. Coverage depends on Codex events, trust and a working hook runtime. These checks cannot replace OS permissions. Without hooks, request orchestration explicitly. No personal skill is required. Use the [example](#一次完整的调用) with a project root and an array of tasks. Omit tasks to request a plan from a configured DSH planner. In caller mode this returns planning instructions.

The bridge's [original prompts](src/prompts.ts) draw on the public descriptions of [Antigravity planning and verification](https://antigravity.google/docs/models/), [Codex subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents) and [Claude Code team dependencies](https://code.claude.com/docs/en/agent-teams). Workers report contract changes, scope expansion or repeated verification failures with `BLOCKED:`. Revisions invalidate and rerun declared transitive dependents. A DSH planner may issue a bounded correction within the original ownership and acceptance criteria. The caller handles scope changes. The workflow retains review decisions and evidence.

### Permissions and approvals

- **Permission presets.** Every dispatch accepts `permission`: `read-only`, `workspace-write`, `danger-full-access` or `auto` (DSH auto-review). Omitting it inherits the DSH default and leaves the user's default preset untouched. It is accepted by `dsh_spawn`, `dsh_task`, `dsh_followup`, by `dsh_batch` as a batch default or per task, and by `dsh_orchestrate` as a workflow default or per task; a task-level value wins over the batch/workflow default. The preset is applied before the worker's first prompt; later calls keep the worker's current preset unless they pass it again. `auto` exists only while the host has loaded `dsh-experimental-auto-review` and registered its auto preset; otherwise the call fails with an explicit error instead of silently downgrading. Call the read-only `dsh_permissions` first to see the presets this host offers and whether bridge approval routing is active.
- **Approval routing.** With the default `approvals: true`, a DSH tool-approval request (`approval/request`) for a Bridge-managed worker is intercepted by the bridge, which pauses the turn. `dsh_wait`, `dsh_task`, `dsh_status`, `dsh_batch` and `dsh_workflow` then report `status: "waiting_approval"` and a `pendingApproval` (with `id`, `worker`, `taskName`, `sessionId`, `toolName`, `reason`, `requestedAt`, `expiresAt`). The caller lists pending requests and recent decisions with `dsh_approvals` (optionally filtered by `worker`) and resolves one with `dsh_decide_approval({ id, decision: "allow-once" | "reject", reason? })`. `allow-once` permits only that single tool call; `reject` denies it. Repeating the same decision is idempotent and returns `alreadyResolved: true`. Call `dsh_wait` (or `dsh_workflow` again) afterwards. Requests expire after `approvalTimeoutSeconds` (default 600, range 1–86400); timeouts, aborted tool calls, closed or pruned workers and a bridge restart record the request as `cancelled` and never allow it. Decisions are appended to an audit trail in `workers.json` (last 200 entries); unresolved requests from a previous process are restored as `cancelled`. With `approvals: false` — or on a host without `approval/request` — the bridge does not intercept and DSH's native approval UI applies. Approval routing only affects Bridge-managed worker sessions.

- `dsh_orchestrate` returns a workflow ID. Follow with `dsh_workflow` to inspect, resume after restart, cancel, revise a named task with feedback, or accept after verification. Independent review precedes planner acceptance. The caller must actively check the work and provide evidence. Workers never invoke native subagents via the bridge.
- `dsh_batch` accepts 1–24 tasks and supports dependencies, ownership, concurrency, up to two retries of settled failures and automatic close. Waiting for any result or first success leaves siblings running. Use the same workflow ID to collect them.
- `dsh_status`, `dsh_result`, `dsh_logs` and `dsh_cancel` accept a worker or operation ID. Check cancellation confirmation. A wait timeout never cancels or reissues a prompt. Worker listings accept root, status, offset, limit and includeResults. Default previews cover 160 characters.
- Explicit models take priority over project and global categories, then the default execution pool. The host checks catalog availability and call settings before session creation. Categories without a reserve can use the configured executor pool. Inspect `skippedModels` for skipped candidates. Selection rotates or uses random order. After selection, fallback requires a settled rate limit, quota or server error before any tool use or reply. Uncertain receipts hold ownership until confirmed. A pinned model stays pinned. Revisions reuse the worker. Optional escalation uses the complex route once after the revision limit.
- `dsh_usage` groups retained results by root, model and type. [Example prices](#可选配置) are per million tokens. A batch or orchestration budget covers planning, retries, revisions and reviews. It requires model prices and serializes the run to account for remaining funds. Per-dispatch and UTC daily budgets are estimates. Unpriced models, delayed usage and unsupported cancellation can exceed these soft limits. Provider quota is separate.
- [Worktree isolation](#git-隔离) starts at HEAD without local edits. Review the diff or conflicts using `dsh_worktree`. Applying explicitly selected files and removing a clean tree require confirmation. No automatic merge, commit, push or branch deletion. Independent trees exchange reports and paths only. Batch isolation applies to tasks without file lists as well. Observed foreground Bash checks expose the runner, outcome and available exit code. Missing evidence does not establish a pass.
- Coding and review turns use a scoped set of local tools where supported. Pass `compactTools: false` for broader integrations. Dependency summaries are bounded. Use `dsh_result` with the supplied operation ID for a truncated preview, subject to the retention limit. Actual check failures block orchestration until the same command succeeds or the worker is revised.
- Workers can run under an explicit DSH permission preset; per-call `permission` values are applied before the first prompt and stored with the worker record. Tool approvals for Bridge-managed workers are routed to the caller by default: inspect with `dsh_approvals`, resolve with `dsh_decide_approval` (`allow-once` or `reject`), then wait again. See [Permissions and approvals](#permissions-and-approvals) for the full contract.
- Missing prices produce null totals with unpriced counts and partial subtotals when available. After reload, confirmed receipts can restore a run to caller review without another dispatch. Pending work stays paused.
- Local state includes assignments, results, usage and settings. Retention targets are 200 workers, 200 operations and 100 workflows. Active, pending review, unclosed counted workers and worktree records may be retained longer. Keep credentials out of prompts.
