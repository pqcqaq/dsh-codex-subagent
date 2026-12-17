# 安装教程

[English](INSTALL.md) · [简体中文](INSTALL.zh-CN.md)

本教程介绍如何从 npm 安装和使用本包。完整功能列表、CLI 参考和设计说明见 [README 中文版](README.zh-CN.md)。

## 环境要求

- DeepSeek Harness `^0.2.1-0 || ^0.3.0-rc.1`（桌面端或 CLI）。
- 独立安装的 **Node.js 20 或更高版本**，推荐 Node 22+。
- Codex CLI 或 Codex 桌面端，用于连接 MCP 和安装可选 Hook；Claude Code 也可以作为 MCP 客户端。

先确认 Node 与 npm：

```bash
node --version
npm --version
```

## 从 npm 安装（推荐）

npm 包已经包含 DSH 插件、任务面板、语言文件、Hook 运行时和完整 CLI，**不需要克隆仓库，也不需要本地编译**。

### 1. 安装 CLI

```bash
npm install -g @pqcqcqc/dsh-codex-subagent
dsh-codex-subagent --version
```

安装后可用的两个命令名是 `dsh-codex-subagent` 和 `dsh-subagent`。

如果本机配置的 npm 镜像是 npmmirror 等国内镜像，新版本可能尚未同步。可以稍等片刻，或临时指定官方源安装：

```bash
npm install -g @pqcqcqc/dsh-codex-subagent --registry=https://registry.npmjs.org
```

### 2. 安装 DSH 插件并连接 Codex

```bash
dsh-codex-subagent install
```

`install` 会自动完成配置，并在修改任何文件前备份：

- 把自包含插件复制到 DSH profile 的 `node_modules/dsh-codex-subagent`；
- 在 profile 的 `package.json`、`cordis.patch.yml` 和启用列表里注册插件；
- 生成或复用本机回环令牌、端点文件和 worker 状态；
- 在 Codex 注册名为 `dsh-codex-subagent` 的 MCP 服务；
- 把 `UserPromptSubmit`、`PreToolUse` 两个 Hook 合并进 `$CODEX_HOME/hooks.json`，保留其他无关 Hook。

默认路径：DSH home 为 `$DSH_HOME` 或 `~/.dsh`，profile 为 `desktop`，Codex home 为 `$CODEX_HOME` 或 `~/.codex`，桥状态目录为 `~/.dsh/codex-subagent/`。安装器优先使用端口 `47831`（或已有存活端点的端口），被占用时自动在附近选一个空闲回环端口并保存配置。

常见安装变体：

```bash
# 安装到其他 DSH profile
dsh-codex-subagent install --profile work

# 不安装 Hook / 不注册 MCP
dsh-codex-subagent install --no-hooks
dsh-codex-subagent install --no-mcp

# 更新或覆盖现有安装
dsh-codex-subagent install --replace
```

### 3. 重启 DSH 和 Codex

1. **完全退出并重新打开 DSH Desktop**，让它加载新的或更新后的插件。
2. **重启 Codex**，让它重新读取 MCP 服务和 Hook。
3. 如果 Codex 提示审核新的命令 Hook，请在 Codex 设置 → Hooks（或 `/hooks`）里允许。

然后执行检查：

```bash
dsh-codex-subagent doctor
dsh-codex-subagent status
```

`doctor` 会检查 Node 版本、包载荷、DSH profile 配置、端点是否存活、Codex MCP 注册、Hook 和旧桥残留。脚本里可使用 `status --json`。

### 4. 在 Codex 里试用

MCP 服务连接成功后，可以直接对 Codex 说：

```text
请使用 dsh-codex-subagent MCP 的 dsh_task 工具，帮我总结 D:\path\to\project 下的 README.md。
```

也可以先在终端检查 CLI 看到的内容：

```bash
dsh-codex-subagent tools
dsh-codex-subagent status --json
```

模型分工、预算、审批开关和高级选项，请在 **DSH → 设置 → Codex 子代理** 中配置（DSH 加载插件后会出现该设置页）。

## 不想全局安装？用 npx

`npx` 可以直接从 npm 运行同一个 CLI：

```bash
npx --yes @pqcqcqc/dsh-codex-subagent@latest install
npx --yes @pqcqcqc/dsh-codex-subagent@latest doctor
```

下文命令都使用全局安装后的 `dsh-codex-subagent`；如果你选择 `npx`，把命令前缀换成 `npx --yes @pqcqcqc/dsh-codex-subagent@latest` 即可。

如果拿到的是本地 `.tgz` 安装包，也可以不经过 npm 发布直接安装：

```bash
npm install -g <压缩包路径>.tgz
dsh-codex-subagent install
```

## 通过 CLI 操作桥接服务

CLI 暴露与 MCP 对齐的 23 个工具，还支持原始 JSON-RPC 调用：

```bash
dsh-codex-subagent tools                         # 列出 MCP 工具
dsh-codex-subagent tools dsh_task                # 查看某个工具的参数说明
dsh-codex-subagent call dsh_list_workers --args '{}'
dsh-codex-subagent dsh_task --help
dsh-codex-subagent dsh_task --prompt "总结这个仓库" --cwd D:\repo
dsh-codex-subagent mcp-call tools/list --json
```

`task`、`spawn`、`wait`、`result`、`cancel`、`workflow` 等常用短别名见 README。工具调用会走正在运行的本机桥接端点；CLI 从端点文件读取令牌，不会打印令牌。

## 更新

```bash
npm install -g @pqcqcqc/dsh-codex-subagent@latest
dsh-codex-subagent install --replace
```

随后重启 DSH 和 Codex，若 Hook 有变化请重新信任，并再次运行 `dsh-codex-subagent doctor`。

## 卸载

```bash
dsh-codex-subagent uninstall
npm uninstall -g @pqcqcqc/dsh-codex-subagent
```

建议先退出 DSH 再卸载。`uninstall` 会移除 Hook 处理器和运行时、MCP 注册、DSH profile 配置、插件载荷、端点和安装状态；会保留 worker 历史、偏好和审批审计（`workers.json`）、备份以及旧桥数据。如果桥仍在运行，默认会拒绝卸载，可以传 `--force`。

## 常见问题

- **提示找不到 `dsh-codex-subagent`：** 运行 `npm prefix -g`，确认其下的 `bin` 目录在 `PATH` 中；或者使用上面的 `npx` 命令。
- **npm 提示 404：** 镜像可能尚未同步，请稍后重试，或加 `--registry=https://registry.npmjs.org`。
- **端口被占用：** 不要指定 `--port`，重新运行 `dsh-codex-subagent install --replace`，安装器会自动选空闲端口；需要固定端口时才传 `--port <端口>`。
- **DSH 里找不到设置页：** 确认 `install` 后已完全重启 DSH，并运行 `dsh-codex-subagent doctor` 看哪项失败。
- **Hook 显示 Failed：** 先运行 `dsh-codex-subagent doctor`，把 npm 包更新到最新版，执行 `install --replace` 后重启 Codex。生成的 Hook 包装器会从 `DSH_BRIDGE_NODE`、nvm/fnm/Volta 环境变量、`PATH` 和常见安装目录自动定位独立的 Node。
- **需要指定 Node 路径：** 可在运行 `install --replace` 前设置 `DSH_BRIDGE_NODE` 为实际的 `node.exe` 绝对路径。

完整选项和全部工具说明请见 [README 中文版](README.zh-CN.md)。
