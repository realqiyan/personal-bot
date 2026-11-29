# 模型上下文

本文说明各宿主主会话与跨 Harness ACP worker 的上下文来源、加载时机与刷新边界。

## 共享内容与来源

| 内容 | 来源与加载条件 |
| --- | --- |
| 公共约定与资料目录用途 | `resources/prompts/workspace.md`，已启用主会话与 ACP worker 加载 |
| 协调者 / 通用专家职责 | `resources/agents/coordinator.md`、`general-purpose.md`，叠加工作区 `agents/<role>.md` |
| 协调者可选的 worker 模板 | 开启 `features.prompts` 且 `.pbot/worker/templates.json` 有有效条目时，在协调者角色段列出模板 ID、显示名、职责及启动设置。工作区路径保留配置写法 |
| 协调者的摘要命令 | 内置宿主在 `features.prompts` 和 `features.history` 都开启时加载。Pi/dsh 使用 `resources/prompts/history-coordinator.md`，插件宿主使用 `resources/prompts/plugin-coordinator.md` |
| MCP 服务、工具与参数说明 | stdio 服务在 `initialize` 中说明当前可用能力，在 `tools/list` 中提供操作和参数。Pi/dsh 的原生历史工具使用 `src/tools/history/contract.ts` |
| 工作区自有技能 | `<workspace>/.agents/skills/*/SKILL.md`，Pi/dsh/Antigravity/Codex/Qoder CLI 原生发现；Claude Code 与未声明原生发现的 ACP worker 按需注入元数据索引（受 `features.skills` 控制） |
| 专业方法技能 | `plugin/skills/shared/`（`project-maintenance`、`provider-connections`），只暴露元数据，按任务读取正文（受 `features.skills` 控制） |
| 历史摘要专用提示 | `resources/prompts/history-summary.md`、`history-monthly-summary.md`，仅用于独立历史摘要调用，不注入普通对话会话 |

## 各宿主加载方式

| 宿主 | 加载入口 | 根 `AGENTS.md` | 原生 subagent |
| --- | --- | --- | --- |
| **Pi** | `before_agent_start` 刷新 section；`resources_discover` 提供包内技能路径；`registerMcpServer` 挂载 `worker_*` | Pi 原生加载与去重 | 不干预 |
| **dsh** | `system-prompt/assemble` 当次刷新 section；技能 provider 仅注册到启用主会话；`dsh-mcp-client` 挂载 `mcp__pbot__worker_*` | dsh 原生加载与去重 | 不干预原生 `subagent`/`subagent_fork` |
| **Claude Code** | 新主会话在 `SessionStart` 接收上下文。`PreToolUse(Skill)` / `UserPromptExpansion` 检查技能开关。`.mcp.json` 挂载 `worker_*` | 由启动 hook 加载 | 含 `agent_id` 的事件跳过角色注入 |
| **Antigravity** | `SessionStart` 通过 `injectSteps` 一次性注入；`PreToolUse(read_file)` 门控未启用技能；`mcp_config.json` 挂载 `worker_*` | Antigravity 原生加载与去重 | 不拦截 `invoke_subagent`，不覆盖 Prompt |
| **Codex / Qoder CLI** | 新主会话在 `SessionStart` 接收协调者上下文、包内方法索引和适用的历史提醒。插件挂载 `pbot mcp` | 宿主原生加载 | 含 `agent_id` 的子代理事件直接放行 |

Claude Code、Codex 和 Qoder CLI 在恢复会话或压缩上下文时跳过启动注入。`UserPromptSubmit` 和 `Stop` 分别用于记录用户输入和助手回复。

Pi 和 dsh 在各自的角色段刷新时重读模板。插件宿主在已有的启动注入点读取一次。主 Agent 派发前通过 `worker_discover({"target":"templates"})` 取得当前参数，纯 MCP 客户端也可用同一接口。[工作区 worker 模板](design.md#工作区-worker-模板)

所有宿主在 `PBOT_SUBAGENT_RUN_ID` 存在时（作为 ACP worker 运行）自动跳过主会话上下文注入，避免重复叠加。

## ACP Worker 上下文

- **受管成员（`pi`、`dsh`）**：通过 `src/extension/hosts/pi/acp-member.ts` / `src/extension/hosts/dsh/acp-member.ts` 加载公共约定、`general-purpose` 职责、工作区 `agents/general-purpose.md` 与 `{ host, workspaceRoot, resourceRoot }`，禁止递归调用 `worker_*` / `pbot_history`。
- **标准 ACP v1 目标（`claude`、`antigravity`、`codex`、`qoder` 及自定义 Harness）**：由 `src/extension/acp/worker.ts` 拼装同一上下文；若对端声明 `sessionCapabilities.systemPrompt` 则在建会话时 append，否则在首轮消息前前置一次（后续轮次不重复）。

Pi 和 Claude worker 从目标工作区和宿主自己的技能目录发现技能。dsh 受管成员还会注册包内的共享方法。
