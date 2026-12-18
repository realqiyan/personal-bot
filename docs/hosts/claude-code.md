# Claude Code 使用指南

Personal Bot 以标准原生插件接入 Claude Code，提供工作区资料、按需技能索引以及跨 Harness 调度 MCP 服务（`worker_*`）。主会话、模型、权限、原生 `Agent` 子代理、原生团队与历史恢复完全由 Claude Code 管理，Personal Bot 不拦截也不覆盖原生 subagent。

## 安装与启用

支持 Linux 和 macOS，使用最新版 Node.js、npm 与 Claude Code。在目标工作区默认安装到 `project` 作用域（写入 `.claude/settings.json`，并在安装或更新前卸载其他作用域的旧安装）：

```sh
pbot install claude
# 或使用 Claude 原生命令
claude plugin install personal-bot --marketplace realqiyan/personal-bot --scope project
```

市场 `personal-bot` 从同一 Git 仓库的 `plugin/` 安装 hooks、MCP 配置和原生技能入口。本机 `pbot` 满足最低协议版本时直接执行本机 CLI；未安装或过旧时通过 `npx` 回退运行。在工作区根目录执行：

```sh
pbot init
pbot status
```

`init` 补建资料目录和根目录缺失的 `AGENTS.md`，将 `.pbot/config.json` 的 `enabled` 设为 `true`，保留已有指令文件和其他配置字段。

运行 `pbot upgrade --hosts claude` 将全局 CLI 和 Claude 市场插件更新到同一版本，然后重启会话。加上 `--force-plugins` 可刷新已达目标版本的插件。

## 资料、技能与互补协作

- 主会话在 `SessionStart`（包括新建、恢复与压缩）按 `features` 开关加载公共约定、根目录的 `AGENTS.md`、协调者职责、工作区 `agents/coordinator.md`、技能索引和环境路径。停用时 hook 直接放行，MCP 返回空工具列表与空指令。
- **按需技能索引**：使用 `/personal-bot:project-maintenance`、`/personal-bot:provider-connections` 或 `/personal-bot:workspace-maintenance` 调用插件技能。命令随插件加载。仅在工作区启用且 `features.skills` 打开时，由 `SessionStart` 索引 `.pbot/skills/`、已有 `.agents/skills/` 及内置专业技能（`project-maintenance`、`provider-connections`、`workspace-maintenance`）。
- **工作区统一 MCP** 通过插件挂载的 `pbot` MCP（`shared_tool_discover` / `shared_tool_call`）调用 `.pbot/mcp.json` 注册的跨宿主服务，也可同时使用 Claude 原生 `.mcp.json`。[插件 MCP 配置](../../plugin/.mcp.json)
- **同宿主 vs 跨 Harness 互补**：
  - 同宿主任务与团队协作直接使用 Claude 原生 `Agent` 及原生团队（用户自行管理 `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`）；
  - 跨 Harness 调度通过 `pbot` stdio MCP 的 `worker_*` 工具调用 `antigravity`、`codex`、`pi`、`dsh` 或自定义 ACP 目标。[跨 Harness 专家调度](../guides/cross-harness-workers.md)
- **消息归档与工作区搜索**使用 `UserPromptSubmit` 与 `Stop` hook 将主会话问答以 YAML 写入 `.pbot/messages/<yyyy>/<mm>/<宿主>-<dd>-<sessionId>.yaml`，跳过带 `agent_id` 的原生子代理。通过 MCP 工具 `workspace_search` 统一分组检索工作区文档与各宿主消息归档，并可用 `workspace_thread` 沿真实分支回读历史对话。`features.messages: false` 关闭消息采集、消息归档检索与 `workspace_thread`，`features.search: false` 关闭搜索与回读工具。详见[搜索与消息归档指南](../guides/messages.md)。

## 本地开发与校验

在仓库根目录构建并运行校验。原生会话测试使用临时配置目录，把临时 `PATH` 中的 `pbot` 链接到 checkout CLI，再从 Claude 的 `/context` 输出检查角色、技能和 MCP 状态。

```sh
npm run build
claude plugin validate --json ./plugin
claude plugin validate --json ./.claude-plugin/marketplace.json
node --test --test-name-pattern='Claude native session' tests/integration/native-plugin-runtime.test.mjs
```

打包消费验证见[维护脚本](../../scripts/README.md)。
