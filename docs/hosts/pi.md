# Pi 使用指南

Personal Bot 通过 [Pi](https://pi.dev) 扩展加载工作区资料、技能和工作区外写保护。扩展挂载一个名为 `pbot` 的 MCP 服务，提供工作区搜索、对话回读和跨宿主委派。

## 安装与启用

支持 Linux 和 macOS，使用最新版 Node.js、npm 和 Pi。在目标工作区默认安装到项目级（写入 `.pi/settings.json`，并移除用户级旧安装）：

```bash
# 通过 pbot CLI 安装（默认项目级）
pbot install pi
# 或使用 Pi 原生命令
pi install --local npm:personal-bot
pi
```

在 Pi 聊天框执行 `/pbot init`（或终端运行 `pbot init`）补建缺失的资料目录和根目录的 `AGENTS.md`，并在 `.pbot/config.json` 启用工作区。聊天命令从停用状态初始化时自动重载扩展。已启用的会话执行 `/reload` 后会读取新建的根文件。从终端初始化后，已打开的 Pi 会话也需执行 `/reload`。

在工作区运行 `pi list` 可检查 `personal-bot` 是否已登记。已有会话执行 `/reload` 后，用 `/pbot worker discover {"target":"templates"}` 查看可派发的具名 worker。

## 命令与工具

| 入口 | 用途 |
| --- | --- |
| `/pbot init` | 初始化工作区资料目录和根目录的 `AGENTS.md`，启用 Personal Bot |
| `/pbot status` | 查看工作区路径、启用状态、版本与消息归档状态 |
| `/pbot search [关键词\|JSON]` | 搜索工作区文档与消息归档 |
| `/pbot message status` | 查看消息归档与待迁移状态，其他子命令见[搜索与消息归档](../guides/messages.md) |
| `/pbot worker [命令] [JSON]` | 直接调用跨 Harness worker 工具（支持简写 `/pbot worker overview`、`/pbot worker status`、`/pbot worker backends`、`/pbot worker models [backend]`、`/pbot worker close <id>`，或工具名加 JSON 如 `/pbot worker create {"backend":"codex"}`） |
| `/reload` | Pi 原生命令，重载扩展、资源与 `.pbot/config.json` |

### 查看 MCP 工具

- 在 `/mcp` 中打开 `pbot` 查看工具。启用搜索时可以使用 `mcp__pbot__workspace_search`。同时启用消息归档时还有 `mcp__pbot__workspace_thread`。查看 `/pbot status` 可了解当前检索模式，在聊天中用 `/pbot search setup` 预览配置。[配置语义检索](../guides/messages.md#可选语义检索)
- 开启委派后，同一个服务还提供 `mcp__pbot__worker_*`。关闭委派仍可使用搜索。[跨 Harness 专家调度](../guides/cross-harness-workers.md)

未启用或配置损坏时，Personal Bot 保持完全静默，不弹出启动通知、不注入提示词、不注册技能与工具，也不挂载 MCP 服务；需要核对状态时手动执行 `/pbot status` 或 `pbot status`。

## 原生 MCP、统一 MCP 与技能

- 工作区共享 MCP 统一写入 `.pbot/mcp.json`（`pbot mcp add|remove|list`），Pi 启用 `features.mcp`（默认）时自动通过 `pi.registerMcpServer` 直接原生挂载（不再重复暴露 `shared_tool_*` 桥接工具）；全局工具、需交互式 OAuth 或宿主私有的 MCP 仍可用 `pi mcp add [--local] <server> ...`（写入 `~/.pi/agent/mcp.json` 或 `.pi/mcp.json`）并与之单点归属、互不重复注册，用 `/mcp` 查看状态。
- Personal Bot 管理的工作区技能放在 `.pbot/skills/<name>/SKILL.md`（随 `features.skills` 开关生效）；包内技能遵守 Pi 原生 `--no-skills`、包级过滤及 `.pbot/config.json` 的 `features.skills`。用户维护的 `.agents/skills/` 由 Pi 原生发现。
- 修改工作区外文件时，Pi 通过安全确认队列提示人工确认。
