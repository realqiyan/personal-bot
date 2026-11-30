# Antigravity 使用指南

Personal Bot 以自包含原生插件（`lib/antigravity-plugin/`）接入 Google Antigravity（CLI `agy` 与 Antigravity App），提供共享工作区资料、专业技能门控以及跨 Harness 调度 MCP 服务（`worker_*`）。会话、模型、权限、原生 `AGENTS.md` 发现、原生 `invoke_subagent` 与 `/swarm` 完全由 Antigravity 管理，Personal Bot 不拦截也不覆盖原生 subagent。

## 安装与启用

支持 Linux 和 macOS，安装最新版 Node.js 与 Antigravity CLI（`agy`）：

```sh
npx personal-bot@latest install antigravity
# 或全局安装后使用
pbot install antigravity
```

从源码本地构建安装：

```sh
npm run build
node bin/pbot.mjs install antigravity
# 或直接调用原生命令
agy plugin install ./lib/antigravity-plugin
```

在目标工作区启动 Antigravity 后执行原生管理技能：

```text
/pbot init
/pbot status
```

需要确定性执行时，可在工作区根目录直接运行 CLI：

```sh
pbot init
pbot status
```

## 资料、技能与互补协作

- **上下文注入**：Antigravity 原生发现并去重工作区 `AGENTS.md` / `GEMINI.md`；已启用工作区在 `SessionStart` 一次性通过 `injectSteps` 注入公共工作约定、协调者职责、工作区 `agents/coordinator.md` 补充及 `workspaceRoot`/`resourceRoot`。
- **技能门控**：插件提供 `project-maintenance` 与 `provider-connections`；未启用工作区时 `PreToolUse(read_file)` 拦截插件工作方法技能读取并放行 `pbot`，其余工具调用统一返回 `{ decision: "allow" }`。工作区自有技能放在 `.agents/skills/<name>/SKILL.md`。
- **同宿主 vs 跨 Harness 互补**：
  - 同宿主子任务与多成员协作直接使用 Antigravity 原生 `invoke_subagent`（`self`、`research` 等）与 `/swarm`，Personal Bot 不注入自定义静态 agent 也不改写 `invoke_subagent` 参数；
  - 跨 Harness 调度（调用 `claude`、`codex`、`pi`、`dsh` 或自定义 ACP 目标）通过插件内置 `mcp_config.json` 挂载的 `pbot` stdio MCP 服务（`worker_*` 工具集）完成，详见[跨 Harness 专家调度](../guides/cross-harness-workers.md)。

- **历史归档**使用 `Stop` hook 将主会话问答写入 `.pbot/history/raw/`。运行 `pbot history summary` 生成摘要，用 MCP 工具 `history_search` 和 `history_read` 检索各宿主的归档。`features.history: false` 可关闭历史功能。详见[历史与 CLI 指南](../guides/history.md)。

## MCP 与开发校验

插件通过 MCP 的 `roots/list` 取得宿主当前打开的工作区，按该目录的 `.pbot/config.json` 提供工具。多根工作区需要明确选择协调者目录。可在启动 CLI 时指定，例如 `PBOT_WORKSPACE_ROOT="$PWD" agy`。宿主未提供唯一工作区时，工具列表为空。

- 工作区共享 MCP 统一写入 `.pbot/mcp.json`（通过 `pbot mcp add|remove|list` 管理），经内置 `pbot` MCP 的 `workspace_mcp_discover` / `workspace_mcp_call` 在当前工作区按需调用；全局或需交互式 OAuth 的 MCP 使用原生 `agy mcp add|remove|list`（管理 `~/.gemini/config/mcp_config.json`），两者可同时使用。
- 开发校验命令：

```sh
npm run build
agy plugin validate --strict ./lib/antigravity-plugin --json
```
