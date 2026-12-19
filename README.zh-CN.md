# Personal Bot

[English](README.md) | 简体中文 | [更新日志与工作区迁移提示词](CHANGELOG.md)

Personal Bot 让 Pi、dsh、Claude Code、Antigravity、Codex 和 Qoder CLI 共用一个工作区。你可以在一个宿主里继续另一个宿主的项目、检索以前的对话，或把有明确交付物的任务交给指定助手。

## 首次安装并启用

在 Linux 或 macOS 上准备 Node.js 22.19 或更高版本、npm 和目标宿主。dsh 需要 Node.js 24.9 或更高版本及 pnpm。下面以 Pi 为例，在要启用的工作区根目录执行。

```sh
npm install -g personal-bot
pbot install pi
pbot init
pbot status
```

- 将 `pi` 换成你的宿主名，可选 `pi`、`dsh`、`claude`、`antigravity`、`codex` 或 `qoder`。`pbot install all` 为本机已检测到的宿主安装插件。临时使用 CLI 可用 `npx --yes personal-bot@latest` 代替 `pbot`。
- `pbot init` 在 `.pbot/config.json` 中启用工作区，补建缺失的资料目录和根目录的 `AGENTS.md`，保留已有资料。各宿主共用这次初始化。
- 从该根目录打开新的宿主会话。已打开的 Pi 可执行 `/reload`。dsh 用 `dsh --profile pbot` 启动默认安装的 profile，并在界面选择工作区。Codex 用户在 `/hooks` 中检查并信任插件 hooks。
- 其他支持 MCP 的客户端可将 `pbot` 配为 stdio 服务，命令填 `pbot`，参数填 `mcp`，让客户端通过 MCP roots 提供唯一的已启用工作区，或在服务环境中将 `PBOT_WORKSPACE_ROOT` 设为该目录的绝对路径。

各宿主的原生安装、会话命令和桌面入口见对应指南。[Pi](docs/hosts/pi.md) · [dsh](docs/hosts/dsh.md) · [Claude Code](docs/hosts/claude-code.md) · [Antigravity](docs/hosts/antigravity.md) · [Codex 与 Qoder](docs/hosts/codex-qoder.md)

## 设计概览

**工作区集成。** 项目资料、技能、共享 MCP 服务清单和历史归档都保存在工作区。Pi 和 dsh 通过原生扩展接入，Claude Code、Antigravity、Codex 和 Qoder CLI 通过插件钩子接入。换宿主后，新的主会话可以读取同一份项目约定和历史记录。[工作区上下文如何加载](docs/architecture/model-context.md)

**跨宿主委派。** 主会话通过 `pbot mcp` 提供的 `worker_*` 工具发起委派。Personal Bot 通过 ACP v1 在目标宿主启动独立会话，使用目标宿主的认证、模型和工具，并把结果返回给主会话。同一宿主内的子代理与团队协作由宿主自身管理。[七个模块与跨宿主流程](docs/architecture/design.md)

## 使用已有工作区

在会话绑定的工作区根目录（会话上下文中的 `workspaceRoot`）运行 `pbot status`，查看启用状态。从子目录或其他目录运行时，用 `pbot status --workspace "/工作区的绝对路径"` 指定根目录。后续工作区命令也使用这个目录。

| 要做的事 | 从哪里开始 |
| --- | --- |
| 继续已有项目 | 在工作区根目录的 `AGENTS.md` 中按项目名称或常用称呼找到对应入口。未收录时，按主题或交付物名称搜索。 |
| 查工作区文档或历史对话 | 各宿主通过 `pbot` MCP 调用 `workspace_search`（终端可用 `pbot search "评审决定"`），分组查看文档和对话，区分命中和同分支上下文。把结果中的 `read` 传给 `workspace_thread` 或终端的 `pbot message thread`，在同一时间窗内回读命中附近的问答。需要归档路径和轮次 ID 时用 `full: true` 或 `--full`。用 `pbot search setup` 预览可选的语义检索和启动刷新配置。[搜索与消息](docs/guides/messages.md) |
| 使用工作区共享的 MCP 工具 | Pi、dsh 直接调用宿主列出的工具。其他宿主用 `shared_tool_discover` 查服务，指定 `server` 查工具和参数，再用 `shared_tool_call` 调用。用 `pbot mcp list` 查看工作区登记的服务。[接入共享 MCP](docs/guides/workspace-configuration.md#统一工作区-mcp-配置pbotmcpjson) |
| 共享可复用的操作步骤 | 把 Personal Bot 工作区技能保存在 `.pbot/skills/<名称>/SKILL.md`。项目交付物按对应项目的约定归档。[工作区技能与工具](docs/guides/capabilities.md) |

### 把任务交给指定助手

以「让支付审查员复核退款改动」为例，在主会话调用以下 MCP 工具。

1. 调用 `worker_discover({"target":"templates"})`，按名称和职责找到支付审查员，把该模板返回的 `create` 参数原样交给 `worker_create`。如果用户直接指定宿主，例如 Codex，可用 `worker_create({"backend":"codex"})`。
2. 用返回的 `workerId` 调用 `worker_send`。在 `message` 中写清助手所需的背景、文件路径、范围和交付物，例如「审查 `src/refunds/` 的未提交改动，检查重复退款风险，列出文件位置和触发条件。只做审查。」
3. 默认安静等待结果或输入、授权请求。收到 `needsResponse` 时，向用户展示请求，用 `worker_reply` 提交答复。需要并行处理其他工作时，用 `waitMs: 0` 派发，稍后用 `worker_result` 收取结果。
4. 返回 `nextOffset` 时，调用 `worker_result` 并传回对应的 `cycleId`，将 `nextOffset` 填入 `offset` 续读下一页。需要追问时继续用 `worker_send`，任务结束后用 `worker_close` 关闭助手。

可用 `worker_discover({"target":"backends"})` 查看本机目标。首次使用某个目标时，按指南安装对应的 ACP 程序并配置宿主认证。Pi 和 dsh 也支持在聊天框使用 `/pbot worker`。[后端安装、助手模板与命令示例](docs/guides/cross-harness-workers.md)

## 配置、升级与停用

- 在 `.pbot/config.json` 的 `features` 中按需开关 `prompts`、`skills`、`mcp`、`messages`、`workers`、`search`，默认均启用。设置 `"enabled": false` 可停用整个工作区并保留资料。[工作区配置](docs/guides/workspace-configuration.md)
- 用 `pbot doctor` 检查工作区和宿主安装，用 `pbot upgrade` 更新 CLI 和已安装的插件。只升级某个宿主时可指定 `--hosts`，例如 `pbot upgrade --hosts codex`。[升级选项](docs/guides/workspace-configuration.md#安装与统一升级多宿主插件)

默认安装可从原工作区按下表卸载。安装时指定过其他作用域或 dsh profile 的，请使用对应值。工作区资料和本地消息归档保存在原目录。

| 组件 | 卸载方式 |
| --- | --- |
| Pi | `pi remove --local npm:personal-bot` |
| dsh | 先停止服务，再运行 `dsh plugin --profile pbot remove personal-bot` |
| Claude Code | `claude plugin uninstall personal-bot@personal-bot --scope project` |
| Antigravity | 移除项目插件目录 `.agents/plugins/personal-bot/`。用户级安装使用 `agy plugin uninstall personal-bot`。 |
| Codex | `codex plugin remove personal-bot@personal-bot` |
| Qoder CLI | `qodercli plugin uninstall personal-bot@personal-bot --scope project`，保留插件数据可加 `--keep-data` |
| 其他 MCP 客户端 | 从客户端配置中移除 `pbot` 服务 |
| 全局 CLI | `npm uninstall -g personal-bot` |

[文档索引](docs/README.md) · [开发指南](AGENTS.md) · [MIT 许可证](LICENSE) · [免责声明](DISCLAIMER.md#中文)
