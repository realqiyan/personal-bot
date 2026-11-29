# Claude Code 使用指南

Personal Bot 以标准原生插件接入 Claude Code，提供工作区资料、专业技能门控以及跨 Harness 调度 MCP 服务（`worker_*`）。主会话、模型、权限、原生 `Agent` 子代理、原生团队与历史恢复完全由 Claude Code 管理，Personal Bot 不拦截也不覆盖原生 subagent。

## 安装与启用

支持 Linux 和 macOS，使用最新版 Node.js、npm 与 Claude Code。默认安装到用户级：

```sh
pbot install claude
# 或使用 Claude 原生命令
claude plugin install personal-bot --marketplace realqiyan/personal-bot --scope user
```

市场 `personal-bot` 从同一 Git 仓库的 `plugin/` 安装技能、hooks 和 MCP 薄壳配置。本机 `pbot` 满足最低协议版本时直接执行本机 CLI；未安装或过旧时通过 `npx` 回退运行。启动 Claude 后在目标工作区执行原生管理技能

```text
/personal-bot:pbot init
/personal-bot:pbot status
```

也可直接从工作区根目录运行 `pbot init` / `pbot status`。

`init` 补建资料目录与缺失的根 `AGENTS.md`，将 `.pbot/config.json` 的 `enabled` 设为 `true`，保留已有 `CLAUDE.md` 与其他配置字段。

日常升级只需运行 `pbot upgrade` 更新全局 `pbot` CLI；如需刷新薄壳，运行 `pbot upgrade --hosts claude --force-plugins` 或 `claude plugin marketplace update personal-bot && claude plugin update personal-bot@personal-bot --scope user`，然后重启会话。

## 资料、技能与互补协作

- 新主会话在 `SessionStart` 按 `features` 开关加载公共约定、协调者职责、根 `AGENTS.md`、工作区 `agents/coordinator.md`、工作区技能索引和环境路径。在已有会话中执行 `init` 或修改角色文件后，新开会话即可加载。
- **技能门控与共享技能**：包内声明 `project-maintenance` 与 `provider-connections`；未启用工作区或 `features.skills: false` 时 `PreToolUse(Skill)` 与 `UserPromptExpansion` 拦截工作方法调用，始终放行 `/personal-bot:pbot`。工作区自有技能统一维护在 `.agents/skills/<name>/SKILL.md`（由上下文元数据索引按需加载，跨所有宿主通用）。
- **工作区统一 MCP** 通过插件挂载的 `pbot` MCP（`workspace_mcp_discover` / `workspace_mcp_call`）调用 `.pbot/mcp.json` 注册的跨宿主服务，也可同时使用 Claude 原生 `.mcp.json`。[插件 MCP 配置](../../plugin/.mcp.json)
- **同宿主 vs 跨 Harness 互补**：
  - 同宿主任务与团队协作直接使用 Claude 原生 `Agent` 及原生团队（用户自行管理 `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`）；
  - 跨 Harness 调度通过 `pbot` stdio MCP 的 `worker_*` 工具调用 `antigravity`、`codex`、`pi`、`dsh` 或自定义 ACP 目标。[跨 Harness 专家调度](../guides/cross-harness-workers.md)
- **历史归档**使用 `UserPromptSubmit` 与 `Stop` hook 将主会话问答写入 `.pbot/history/raw/`，跳过带 `agent_id` 的原生子代理。运行 `pbot history summary` 生成摘要，用 MCP 工具 `history_search` 和 `history_read` 检索各宿主的归档。`features.history: false` 可关闭历史功能。详见[历史与 CLI 指南](../guides/history.md)。

## 本地开发与校验

在仓库根目录运行。`--plugin-dir` 直接加载市场使用的插件目录，`npm exec --offline --package=.` 让本次 Claude 会话使用当前检出的 `pbot`，可测试尚未发布的运行时改动。

```sh
npm run build
claude plugin validate --json ./plugin
claude plugin validate --json ./.claude-plugin/marketplace.json
npm exec --offline --package=. -- claude --plugin-dir "$PWD/plugin"
```

打包消费验证见[维护脚本](../../scripts/README.md)。
