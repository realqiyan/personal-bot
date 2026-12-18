# Antigravity 使用指南

Personal Bot 以自包含原生插件（`lib/antigravity-plugin/`）接入 Google Antigravity（CLI `agy` 与 Antigravity App），提供共享工作区资料、按需技能索引以及跨 Harness 调度 MCP 服务（`worker_*`）。会话、模型、权限、原生 `AGENTS.md` 发现、原生 `invoke_subagent` 与 `/swarm` 完全由 Antigravity 管理，Personal Bot 不拦截也不覆盖原生 subagent。

## 安装与启用

支持 Linux 和 macOS，安装最新版 Node.js 与 Antigravity CLI（`agy`）。在目标工作区运行：

```sh
npx personal-bot@latest install antigravity
# 或全局安装后使用
pbot install antigravity
```

安装器会卸载用户级 `~/.gemini/config/plugins/personal-bot`、清理旧版 `.agents/plugins.json` 的工作区外引用，并将自包含插件同步到项目目录 `.agents/plugins/personal-bot/`，由 Antigravity 按项目自动发现加载（建议将 `.agents/plugins/personal-bot/` 加入 `.gitignore` 或按需随项目同步）。

在目标工作区根目录执行 CLI 启用工作区：

```sh
pbot init
pbot status
```

## 资料、技能与互补协作

- **原生技能**：安装插件后，agy 会列出 `project-maintenance`、`provider-connections` 和 `workspace-maintenance`。在新会话中输入 `/project-maintenance`、`/provider-connections` 或 `/workspace-maintenance` 即可调用。技能入口读取当前会话索引中的同名方法，优先使用工作区 `.pbot/skills/` 中的定义。
- **会话索引**：`SessionStart` 在工作区启用且 `features.skills` 打开时提供技能正文的路径。关闭技能后，新会话仍能看到插件入口，但没有可调用的方法。工作区配置变更后请打开新会话。
- **同宿主 vs 跨 Harness 互补**：
  - 同宿主子任务与多成员协作直接使用 Antigravity 原生 `invoke_subagent`（`self`、`research` 等）与 `/swarm`，Personal Bot 不注入自定义静态 agent 也不改写 `invoke_subagent` 参数；
  - 跨 Harness 调度（调用 `claude`、`codex`、`pi`、`dsh` 或自定义 ACP 目标）通过插件内置 `mcp_config.json` 挂载的 `pbot` stdio MCP 服务（`worker_*` 工具集）完成，详见[跨 Harness 专家调度](../guides/cross-harness-workers.md)。

- **消息归档与工作区搜索**使用 `Stop` hook 将主会话问答以 YAML 写入 `.pbot/messages/<yyyy>/<mm>/<宿主>-<dd>-<sessionId>.yaml`（独立 `inputs` 和 `assistant` 字段）。如果暂时只能取得最后一次用户输入，消息归档中会先出现一条未完成记录；后续取得完整 transcript 时，能够对应到同一回合的记录会合并。通过 MCP 工具 `workspace_search` 统一分组检索工作区文档与消息归档，文档按返回路径和行号读取原文，历史对话可用 `workspace_thread` 沿真实分支回读。`features.messages: false` 关闭消息采集、消息归档检索与 `workspace_thread`，`features.search: false` 关闭搜索与回读工具。[搜索与消息归档指南](../guides/messages.md)

## MCP 与开发校验

项目级安装的插件会直接按所在工作区（`.agents/plugins/personal-bot` 的上级目录）绑定 `.pbot/config.json` 并提供工具，不依赖启动时的 `roots/list` 握手；非项目级安装或未命中工作区目录时，回退通过 MCP 的 `roots/list` 取得宿主当前打开的工作区。多根工作区或需覆盖目标目录时，可在启动 CLI 时指定 `PBOT_WORKSPACE_ROOT="$PWD" agy`。未启用或未提供唯一工作区时，工具列表为空。

- 工作区共享 MCP 统一写入 `.pbot/mcp.json`（通过 `pbot mcp add|remove|list` 管理），经内置 `pbot` MCP 的 `shared_tool_discover` / `shared_tool_call` 在当前工作区按需调用；全局或需交互式 OAuth 的 MCP 使用原生 `agy mcp add|remove|list`（管理 `~/.gemini/config/mcp_config.json`），两者可同时使用。
- 开发校验命令：

```sh
npm run build
agy plugin validate --strict ./lib/antigravity-plugin --json
```
