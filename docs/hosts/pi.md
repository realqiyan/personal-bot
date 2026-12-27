# Pi 使用指南

Personal Bot 通过 [Pi](https://pi.dev) 扩展加载工作区资料和技能。扩展挂载一个名为 `pbot` 的 MCP 服务，提供工作区搜索、对话回读和跨宿主委派。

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

- 在 `/mcp` 中打开 `pbot` 查看工具。启用搜索时可以使用 `mcp__pbot__workspace_search` 和 `mcp__pbot__workspace_thread`。查看 `/pbot status` 可了解当前检索模式，在聊天中用 `/pbot search setup` 预览配置。[配置语义检索](../guides/messages.md#可选语义检索)
- 开启委派后，同一个服务还提供 `mcp__pbot__worker_*`。关闭委派仍可使用搜索。[跨 Harness 专家调度](../guides/cross-harness-workers.md)

未启用或配置损坏时，Personal Bot 保持完全静默，不弹出启动通知、不注入提示词、不注册技能与工具，也不挂载 MCP 服务；需要核对状态时手动执行 `/pbot status` 或 `pbot status`。

## 原生 MCP、统一 MCP 与技能

- 主会话的 `pbot` 服务以 `direct` 提供搜索和委派工具。启用 `features.mcp` 后，Pi 主会话和 Pi ACP 成员原生挂载 `.pbot/mcp.json` 中的共享服务，沿用 Pi 默认的 `codemode`。模型从服务摘要了解用途，在 `codemode` 中用 `await api("服务名")` 查看工具，再用 `tools` 调用。Pi 由宿主负责发现和调用，`pbot` 隐藏 `shared_tool_discover` 和 `shared_tool_call`。
- 用 `pbot mcp add|remove|list` 管理共享服务。全局工具、需交互式 OAuth 或宿主私有的服务用 `pi mcp add [--local] <server> ...` 管理。每个服务只配置一处。修改后执行 `/reload`，用 `/mcp` 查看连接状态和暴露方式。
- Personal Bot 管理的工作区技能放在 `.pbot/skills/<name>/SKILL.md`（随 `features.skills` 开关生效）；包内技能遵守 Pi 原生 `--no-skills`、包级过滤及 `.pbot/config.json` 的 `features.skills`。用户维护的 `.agents/skills/` 由 Pi 原生发现。
