# dsh 使用指南

Personal Bot 以插件形式接入 DeepSeek Harness（dsh），提供工作区资料与技能、Web 工作区和消息管理页。dsh 挂载一个名为 `pbot` 的 MCP 服务，提供跨宿主委派、文档与对话检索、共享工具调用。会话、模型和原生子代理仍由 dsh 管理。

准备 dsh、Node.js 24.22.3 或更高版本、npm 和 pnpm。

## 安装与首次启动

```bash
npm install -g @deepseek-ai/dsh@latest pnpm@latest
# 仅首次创建 profile；会覆盖已有同名 profile
dsh --profile pbot --from-default-profile web --dump-config
dsh plugin --profile pbot add personal-bot@latest
dsh --profile pbot
```

在浏览器中选择工作区和主会话，配置模型与认证后，在聊天框执行：

```text
/pbot status
/pbot init
/pbot
```

- `/pbot init` 补建资料目录和根目录缺失的 `AGENTS.md`，写入 `.pbot/config.json` 并立即启用该目录下已打开的主会话。
- 裸 `/pbot` 打开精简 Web 工作台（**工作区** 与 **消息** 两个页签）。
- 桌面应用可在“插件 → 添加插件”安装 `personal-bot@latest`（使用独立的 desktop profile）。

## 日常启动与更新

```bash
# 日常启动
dsh --profile pbot
# 指定端口且不自动打开浏览器
dsh --profile pbot --port 8080 --no-open

# 更新插件（先停止服务）
npm install -g @deepseek-ai/dsh@latest pnpm@latest
dsh plugin --profile pbot update personal-bot --latest
```

从源码打包安装：

```bash
npm ci --ignore-scripts
npm pack
dsh plugin --profile pbot add /absolute/path/to/personal-bot-<version>.tgz
```

## 聊天命令与工具

以下命令在 dsh 聊天输入框执行：

| 命令 | 用途 |
| --- | --- |
| `/pbot` | 打开 Web 工作台（服务端无参数调用返回 status） |
| `/pbot status` | 查看工作区、启用状态、模型与消息归档状态 |
| `/pbot init` | 初始化工作区资料并启用 |
| `/pbot search [关键词\|JSON]` | 搜索工作区文档与消息归档 |
| `/pbot worker [命令] [JSON]` | `/pbot worker templates` 查成员，`/pbot worker send <JSON>` 派发或追问，`/pbot worker status` 查任务，`/pbot worker result <taskId> [turn]` 收取报告，`/pbot worker cancel <taskId>` 取消未结束的轮次。[派发与追问](../guides/cross-harness-workers.md) |
| `/pbot message [status \| migrate \| JSON]` | 查看消息归档状态、迁移旧归档或按 JSON 检索消息归档 |

同宿主委派沿用 dsh 原生 `subagent` 和 `subagent_fork`。以下任一功能开启时，dsh 通过 `@deepseek-ai/dsh-mcp-client` 挂载一个 `pbot` 服务。

- `features.workers` 提供 `mcp__pbot__worker_*`，用于跨宿主委派。聊天命令和 MCP 工具都将 `@host` 解析为 `dsh`，共享任务回执。[选择成员与工作区](../guides/cross-harness-workers.md)
- `features.search` 提供 `mcp__pbot__workspace_search` 和 `mcp__pbot__workspace_thread`。工作区页和 `/pbot status` 显示检索模式。用 `/pbot search setup` 预览语义检索配置。[搜索与消息归档](../guides/messages.md)
- `features.mcp` 提供 `mcp__pbot__shared_tool_discover` 和 `mcp__pbot__shared_tool_call`。工作区共享服务的工具按需查询，另行配置的 dsh 原生服务沿用宿主设置。[调用示例](../guides/capabilities.md)

Web 工作台只读查询通过原生 Typert Remote（`snapshot`、`messages`）完成，不启动额外 HTTP 服务。
