# 更新日志

本文件记录 dsh-codex-subagent 的重要变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

> 1.x 属于上游 [Dogtiti/dsh-subagent-bridge](https://github.com/Dogtiti/dsh-subagent-bridge)。2.0.0 起，本项目以严格 TypeScript 独立重写和维护；升级前请阅读 README 中的「从 1.x 升级」。

## [2.0.3] - 2026-12-19

### 修复

- **修改配置不再丢失正在运行的 worker。** DSH 按条目热重载插件时，会先释放旧实例再加载新实例。桥现在在同一 Host 进程内短暂保留完整的内存状态（worker、operation、用量、仅存在内存中的会话引用、待回答问题和待审批闭包），由新实例接管；不再用磁盘快照覆盖实时状态，也不会在旧实例 disposer 执行时取消原来的提问等待者或工具调用。
- 配置热重载期间仅停止旧的 MCP 监听和旧审批监听器；新实例继续提供同一端点的服务，并复用原始等待者。真正卸载、禁用或没有新实例接管的 4 秒交接窗口结束后，才按原规则取消待处理问题和审批。完整 Host 重启仍走持久化恢复与安全拒绝流程。
- 新增热重载交接回归测试：待回答的 `ask_user_question` 可由新实例的 `dsh_answer` 结清，待决审批可由新实例的 `dsh_decide_approval` 结清；最终停用后等待者才被取消。

### 验证

- 类型检查、构建通过；测试 211 项：210 通过、1 跳过（上游 `/bin/sh` 夹具在 Windows 上跳过）、0 失败。

## [2.0.2] - 2026-12-19

### 修复

- **Worker 的 `ask_user_question` 现在会交给 Codex 回答。** DSH 的 Web 问题处理器会先注册并挂起等待，导致桥的会话级回答器收不到请求，`dsh_answer` 返回 `answered: false`。桥现在把 worker 作用域的回答器注册在问题请求瀑布的最前面，先接管自己 worker 的问题并通过 `pendingQuestion` 交给 Codex；其他会话仍交给宿主原有的问题处理器。
- 新增模拟 DSH 问题请求顺序的回归测试，并在真实 DSH worker 上验证了 `dsh_task` 暂停提问 → `dsh_answer` 选择用户答案 → `dsh_wait` 返回 worker 最终答复的完整链路。

### 验证

- 类型检查、构建通过；测试 209 项：208 通过、1 跳过（上游 `/bin/sh` 夹具在 Windows 上跳过）、0 失败。

## [2.0.1] - 2026-12-18

### 修复

- **审批请求现在携带完整的工具调用信息。** 桥按 `callId` 从 DSH 实时会话日志中匹配原生 `tool/call` 或 PTC 内部派发记录，在 `pendingApproval` 中附带已解码的 `toolArguments`，以及请求头可用时的 `toolDescription` 和 `toolParameters`，让 Codex 审批时能核对实际命令与参数。
- `dsh_wait`、`dsh_task`、`dsh_status`、`dsh_batch`、`dsh_workflow` 的待审批信息，以及 `dsh_approvals` 的待决/最近条目和审批审计，均包含上述字段。
- 找不到对应工具调用或参数时，返回 `toolInputUnavailable` 说明原因，不伪造空参数、不自动放行。

### 文档与测试

- README 中英文版本补充审批载荷字段、恢复来源和降级行为说明；`dsh_approvals` 的工具描述同步更新。
- 新增原生工具调用和 PTC 内部调用的审批参数回归测试，并验证无法匹配时明确报告缺失输入。
- 类型检查、构建通过；测试 208 项：207 通过、1 跳过（上游 `/bin/sh` 夹具在 Windows 上跳过）、0 失败。

## [2.0.0] - 2026-12-17

### 新增

- 在 `Dogtiti/dsh-subagent-bridge` v1.0.0（MIT）基础上完成严格 TypeScript 重写，移除 `any` / `unknown` 类型逃逸。
- 本机回环 MCP 桥接与 23 个工具：一次性任务、并行 worker、续聊/插话、等待与结果读取、取消、用量和独立工作树。
- 每个 worker 可按次选择模型、推理强度、项目、agent preset 和 DSH 权限档位。
- 权限档位与 Codex 侧审批路由；提供方、模型、推理强度、项目和币种从实时目录或固定选项读取。
- DSH 原生「Codex 子代理」设置页，以及本机任务面板和 Team、批次、编排、工作流能力。
- `dsh-codex-subagent` CLI：`install`、`status`、`doctor`、`uninstall`，以及与 MCP 对齐的 23 个工具快捷命令。
- 中英文 README、安装教程、编排说明和 6 张双语项目插图。

[2.0.3]: https://github.com/pqcqaq/dsh-codex-subagent/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/pqcqaq/dsh-codex-subagent/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/pqcqaq/dsh-codex-subagent/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/pqcqaq/dsh-codex-subagent/releases/tag/v2.0.0
