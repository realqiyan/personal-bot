# 宿主接入设计

宿主接入模块把 Pi、dsh 和四个 hook 插件宿主的原生事件转换成工作区操作。它持有本次宿主会话的注册项、UI 和取消信号。宿主负责会话、模型、认证和原生子代理。配置、角色和技能的装配规则见[工作区与模型上下文](model-context.md)。

## Pi 与 dsh

| 阶段 | Pi 扩展 | dsh 插件 |
| --- | --- | --- |
| 入口与绑定 | `src/pbot.ts` 注册事件和 `/pbot`。每次 `session_start` 以 `ctx.cwd` 和原生 session ID 打开实例 | `src/dsh.ts` 装配已存在和新建的根 Agent。`DshWorkspaces` 按 Agent 保存实例，以会话头中的初始 cwd 确定根目录 |
| 配置与资料 | 打开时读取配置，`before_agent_start` 刷新角色与资料，`resources_discover` 返回技能路径 | 每个 Agent 有独立的 Cordis 作用域。角色由 `system-prompt/assemble` 刷新，技能 provider 等待原生技能服务 |
| 交互 | `/pbot init\|status\|search\|message\|worker` 通过当前实例执行，原生 `write`、`edit` 的工作区外修改经确认队列批准 | 服务端聊天命令使用同一组操作。Web 客户端按父会话 ID 经 Typert Remote 调用 `snapshot`、`messages`，初始化按钮执行 `/pbot init`。原生文件工具的工作区外修改经过 dsh 单次批准 |
| 消息事件 | `before_agent_start` 记录用户输入（图片以占位符表示），通过原生条目和父路径关联切树后的前驱，`agent_settled` 从当前路径补录排队输入、最后的助手文本和完成状态 | `session/event` 从根会话接收用户消息、助手消息和回合结果。原生 `session/flush` 及实例卸载等待已提交的归档写入结束 |
| 释放 | 切换或结束会话时取消在途操作。关闭实例时撤销工具及 MCP 注册，重载且工作区仍允许委派时保留 worker | 根 Agent 或插件作用域销毁时终止实例、释放挂载和所属 worker。旧实例上的查询被拒绝 |

Pi 与 dsh 在 `features.workers` 或 `features.search` 开启时挂载一个 `pbot` stdio 服务。工具发现和调用由服务按各自开关控制。宿主仅直接挂载 `features.mcp` 启用的其他共享服务。宿主把主工作区、控制目录和会话 ID 传给 `pbot`，因此聊天命令与 MCP 工具管理同一批 worker。由该服务处理的协议和所有权见 [MCP 服务与工具桥接](mcp.md)及 [ACP worker](acp.md)。

Pi 和 dsh 的 ACP 成员由专用 `acp-member` 入口加载。常规宿主入口识别到 `PBOT_SUBAGENT_RUN_ID` 后退出。成员从 worker 的控制记录取得上下文和请求，只把本次请求的结果交还 worker。

## Hook 插件宿主

`pbot plugin <host> hook|init|status` 在 `src/plugin.ts` 查找已注册的适配器。共享运行时解析 stdin 的事件 JSON，解析唯一根目录并读取配置，按功能开关交给上下文或消息服务，最后把适配器生成的 JSON 写回 stdout。命令与每次 hook 独立运行，工作区文件供不同进程共享。

| 宿主 | Hook 工作区根 | 主会话上下文输出 | 消息事件 |
| --- | --- | --- | --- |
| Claude Code | `CLAUDE_PROJECT_DIR`，缺失时取事件 cwd | `SessionStart` 的 `hookSpecificOutput.additionalContext`，包含已有根 `AGENTS.md` | `UserPromptSubmit`、`Stop` |
| Codex | 事件 cwd | 同一输出协议，根指令由宿主读取 | 同上，有 `turn_id` 时保留回合关联 |
| Qoder CLI | `QODER_PROJECT_DIR`、`PBOT_WORKSPACE_ROOT`、事件 cwd，按顺序选取 | 同一输出协议，根指令由宿主读取 | 同上 |
| Antigravity | 显式 `PBOT_WORKSPACE_ROOT` 或唯一 `workspacePaths`。载荷省略路径列表时使用 cwd | `SessionStart` 的 `injectSteps[].systemMessage` | `Stop` 从原生 transcript 投影已知问答，缺失时可用最后一次用户输入归档 |

启动事件可携带原生 `sessionId`，使后台刷新跳过当前对话。前三个宿主共用 `prompt-hooks.ts`。带 `agent_id` 的事件跳过；`SessionStart` 在新会话、恢复（`resume`）和压缩（`compact`）时均刷新工作区上下文和技能索引，消息迁移提醒仅在新会话启动时附加。原生技能入口根据当前会话中的索引取得方法正文。四个宿主均使用插件挂载的 MCP 访问委派、共享工具和工作区搜索；归档由[消息归档与搜索模块](messages.md)维护。

## 新增宿主

1. 在 `src/integrations/hosts/<host>/adapter.ts` 实现 [PluginHostAdapter](../../src/model/plugin-host.ts)。`parseEvent` 返回 `ignore`、`inject-context` 或 `record-message`。`resolveRoot` 解析目录，`extractMessages` 可生成输入、回复或会话快照，`formatContext` 和 `formatPass` 生成宿主响应。
2. 声明宿主的根指令与技能发现能力。MCP 能从环境绑定根目录时提供 `boundWorkspaceRoot`，依赖客户端工作区列表时声明 `mcpClientRoots`。
3. 在 [PluginHostRegistry](../../src/integrations/hosts/plugin-registry.ts) 注册适配器，并把原生插件清单、hook 和 MCP 启动入口接入[构建与分发](distribution.md)。统一安装和升级的注册点见 [CLI 与安装管理](cli.md)。

运行时入口见 [Pi](../../src/pbot.ts)、[dsh](../../src/dsh.ts) 和[共享 hook 引擎](../../src/extension/hosts/plugin-runtime.ts)。安装和日常操作见 [Pi 指南](../hosts/pi.md)、[dsh 指南](../hosts/dsh.md)、[Claude Code 指南](../hosts/claude-code.md)、[Antigravity 指南](../hosts/antigravity.md)及 [Codex 和 Qoder 指南](../hosts/codex-qoder.md)。
