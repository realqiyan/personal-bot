# 插件宿主与 ACP 扩展设计

本文说明 Personal Bot 如何通过两套对称的窄接口与动态注册表，实现**插件宿主可扩展**与**ACP Harness 可扩展**，使核心运行时对具体宿主与具体 Harness 完全不感知。

## 1. 可扩展插件宿主（`PluginHostRegistry`）

```text
src/plugin.ts (动态查表，无硬编码宿主名)
        ↓
src/extension/hosts/plugin-runtime.ts (唯一核心逻辑：init/status/hook 引擎)
   ├── src/services/workspace/*
   ├── src/integrations/agent-resources.ts (按 adapter.coordinatorPrompt 组装)
   └── PluginHostRegistry (src/integrations/hosts/plugin-registry.ts)
         ├── claudeAdapter       (src/integrations/hosts/claude/adapter.ts)
         ├── antigravityAdapter  (src/integrations/hosts/antigravity/adapter.ts)
         ├── codexAdapter        (src/integrations/hosts/codex/adapter.ts)
         ├── qoderAdapter        (src/integrations/hosts/qoder/adapter.ts)
         └── <自定义宿主适配器>    (通过 registerPluginHost 动态注册)
```

### `PluginHostAdapter` 契约（`src/model/plugin-host.ts`）

- `host: string`：任意宿主标识符，运行时不做联合类型限制。
- `nativeRootAgents: boolean`：宿主是否原生加载工作区根 `AGENTS.md`（为 `false` 时由上下文拼装附带）。
- `nativeWorkspaceSkills?: boolean`：宿主是否原生扫描 `.agents/skills/`（为 `false` 或省略时，在 `features.skills` 开启下由上下文拼装附带技能元数据索引）。
- `indexBundledSkills?: boolean`：宿主只注册管理技能时，通过 hook 按工作区的 `features.skills` 提供包内方法索引。Codex 与 Qoder CLI 使用此方式，其原生技能发现负责工作区自有技能。
- `coordinatorPrompt?: string` 可指定主会话协调者的补充提示。省略时，仅在历史功能开启时加载 `plugin-coordinator.md` 中的摘要命令。
- `resolveRoot(cwd, rawPayload)`：从宿主环境变量或 hook 载荷解析绑定工作区根目录。
- 宿主通过环境变量绑定工作区时，`boundWorkspaceRoot?()` 向命令、hook 与 stdio MCP 提供同一根目录。Qoder CLI 优先使用 `QODER_PROJECT_DIR`。Codex 的 stdio MCP 使用会话工作目录。设置 `mcpClientRoots: true` 的宿主（如 Antigravity）通过 MCP 的 `roots/list` 提供当前工作区。
- `parseEvent(payload)` 将宿主原生 hook 映射为 `ignore`、`inject-context`、`record-history` 或 `check-skill`。宿主负责原生子代理的生命周期。
- `formatPass` / `formatContext` / `formatDeny`：输出宿主协议要求的 JSON 响应。

### 内置适配器对比

| 职责 | Claude Code (`claudeAdapter`) | Antigravity (`antigravityAdapter`) |
| --- | --- | --- |
| 工作区根目录 | `CLAUDE_PROJECT_DIR`（回退 `cwd`） | `workspacePaths[0]`（回退 `cwd`） |
| 根 `AGENTS.md` | 拼装附带（`nativeRootAgents: false`） | 宿主原生加载（`nativeRootAgents: true`） |
| 协调者上下文 | 新主会话的 `SessionStart` → `hookSpecificOutput.additionalContext` | `SessionStart` → `injectSteps[].systemMessage` |
| 未启用技能门控 | `PreToolUse(Skill)` 与 `UserPromptExpansion` 拦截工作方法，放行 `pbot` | `PreToolUse(read_file)` 拦截插件工作方法技能，放行 `pbot`；其余返回 `{ decision: "allow" }` |
| 原生 subagent | 完全不拦截、不提供覆盖性静态 agent | 完全不拦截、不提供覆盖性静态 agent |

Claude Code、Codex 与 Qoder CLI 共用启动、提交和结束事件的解析。新主会话在 `SessionStart` 接收上下文和适用的历史提醒。`UserPromptSubmit` 和 `Stop` 归档问答。Codex 通过回合 ID 关联同一回合的追加输入与最终回复。安装与工作区配置见[宿主指南](../hosts/codex-qoder.md)。

### 接入新插件宿主的步骤

1. 在 `src/integrations/hosts/<host>/adapter.ts` 实现 `PluginHostAdapter`（禁止引入任何宿主 SDK）。
2. 在 `src/integrations/hosts/plugin-registry.ts` 注册该适配器（或由外部入口调用 `registerPluginHost(adapter)`）。
3. 在 `scripts/build-plugins.mjs` 的 `pluginTargets` 中声明对应清单与构建输出（挂载共享 `lib/extension/mcp.js` 与 `lib/plugin.js <host> hook`）。
4. 核心运行时（`src/extension/hosts/plugin-runtime.ts`、`src/plugin.ts`、`agent-resources.ts`）无需任何修改。

> 若接入的是**进程内重 SDK 宿主**（类似 Pi / dsh，而非无状态 hook 插件），则按对称目录规范放入 `src/extension/hosts/<host>/`、`src/integrations/hosts/<host>/`、`src/ui/<host>/` 与 `src/tools/<domain>/<host>-tool.ts`，并在 `.dependency-cruiser.cjs` 中补充跨宿主 SDK 隔离规则。

## 2. 可扩展 ACP Harness（`AcpHarnessRegistry`）

```text
MCP Runtime -> WorkerSessions (src/extension/mcp/worker-sessions.ts) -> AgentService -> AcpWorkerHost -> src/extension/acp/worker.ts
                                                                                  ↓
                                                           AcpHarnessRegistry (src/integrations/acp/registry.ts)
                                                             ├── genericAcpHarness (任意自定义 ACP v1 默认回退)
                                                             ├── standardAcpPresets (antigravity, codex, qoder)
                                                             ├── piAcpHarness       (src/integrations/acp/harnesses/pi.ts)
                                                             ├── dshAcpHarness      (src/integrations/acp/harnesses/dsh.ts)
                                                             └── claudeAcpHarness   (src/integrations/acp/harnesses/claude.ts)
```

### `AcpHarnessAdapter` 契约（`src/model/acp.ts`）

- `id: string`、`defaultCommand?: { command, args, env? }`、`installHint?`、`configureHint?`：默认命令与诊断信息。
- `exactAnswer?` / `eagerSessionId?` / `requireSystemPrompt?`：声明受管成员快照提取、会话 ID 持久化时机与 `systemPrompt` 能力要求。
- `filterStartOptions?` / `validateStartOptions?`：按目标能力过滤或校验启动选项。
- `prepareLaunch?(context)`：返回实际启动 `{ command, env, sessionMeta?, defaultThinking? }`（例如 Pi 注入 `pbot-pi-acp.mjs`、dsh 生成 `--patch`、Claude 解析原生设置）。
- `parseModelValue?` / `formatModelQuery?`：隔离目标特有的模型标识格式（如 Pi 的 `provider/model`、dsh 的 JSON `[provider, model]`）。
- `customNotificationMethod?` / `parseCustomNotification?`：按需解析特定扩展通知（如 Claude `_claude/sdkMessage` 的 `resolvedModel`）。

### 两种零侵入扩展方式

1. **用户级零代码接入**：在工作区 `.pbot/config.json` 的 `acp` 字段声明任意 `{ "command", "args", "env?" }`。`resolveAcpHarness(id)` 自动回退到 `createGenericAcpHarness(id)`：支持标准 ACP v1 协议、自动按对端 `sessionCapabilities.systemPrompt` 决定 append 还是首轮前置工作区上下文，并按流式 `agent_message_chunk` 收集最终报告。
2. **开发者级特化适配**：新增 `src/integrations/acp/harnesses/<name>.ts` 实现 `AcpHarnessAdapter` 并调用 `registerAcpHarness` 注册。`src/extension/acp/worker.ts`、`connection.ts`、`launch.ts`、`model-selection.ts` 与 `src/extension/mcp/runtime.ts` 均零修改。

## 3. 薄 stdio MCP 桥接（`worker_*`、`workspace_mcp_*`、`history_*`）

- `src/mcp.ts` 从 `extension/mcp/stdio.ts` 启动 JSON-RPC 服务。传输层处理请求、取消和输入结束。`runtime.ts` 解析工作区、检查开关并分派工具。 `worker-sessions.ts` 持有协调者的控制目录、会话归属、服务实例和输出等待。`history.ts` 执行只读查询，`bridge.ts` 管理下游 MCP 会话。协议实现使用 Node 内置模块。
- 每次调用动态读取工作区 `.pbot/config.json` 并刷新 `acp` 映射，新增自定义 Harness 即改即生效。
- worker 等待复用 `AgentService.outputStatus` 的请求、周期与挂起交互。MCP 在服务进程内检查这些状态，只将终态或待答请求返回给默认等待的协调者。显式 `waitMs` 可限定等待时间。客户端取消调用时结束该次等待，已派发的任务仍由 worker 执行。
- 支持 `PBOT_MCP_SESSION_ID` 与 `PBOT_MCP_AGENT_DIR`，使 Pi/dsh 的 `/pbot worker` 命令与自动挂载的 MCP 进程共享同一会话归属。
- `lib/extension/mcp.js` 与 `lib/extension/acp-worker.js` 通过 `esbuild` 独立打包，确保插件缓存目录在无 `node_modules` 环境下稳定运行。

## 4. 可扩展宿主升级适配器（`HostUpgraderRegistry`）

```text
pbot upgrade|update (src/extension/cli/commands/upgrade.ts)
        ↓
src/services/installation/upgrade-service.ts (宿主无关编排与单宿主容错)
        ↓
HostUpgraderRegistry (src/integrations/installation/upgraders/registry.ts)
   ├── piUpgrader          (src/integrations/installation/upgraders/pi.ts)
   ├── claudeUpgrader      (src/integrations/installation/upgraders/claude.ts)
   ├── antigravityUpgrader (src/integrations/installation/upgraders/antigravity.ts)
   ├── codexUpgrader       (src/integrations/installation/upgraders/codex.ts)
   ├── qoderUpgrader       (src/integrations/installation/upgraders/qoder.ts)
   ├── dshUpgrader         (src/integrations/installation/upgraders/dsh.ts)
   └── <自定义宿主升级器>    (通过 registerHostUpgrader 动态注册)
```

- `HostUpgrader` 契约定义在 `src/model/installation.ts`（`host: string` + `upgrade(context): Promise<HostUpgradeResult>`）。
- 升级编排在确定目标版本后遍历注册表或 `--hosts` 指定的宿主。上下文中的 `targetVersion` 是 CLI 和所有宿主的确切目标版本，`requestedVersion` 记录用户显式传入的 `--version`。市场适配器从已登记的来源更新，npm 适配器安装指定版本。适配器回读实际安装版本，只有版本一致才报告成功。单个宿主失败后继续处理其他宿主。
- 接入新宿主升级能力只需新增 `src/integrations/installation/upgraders/<host>.ts` 并在 `registry.ts` 注册，无需修改 `upgrade-service.ts` 或 `upgrade.ts`。
