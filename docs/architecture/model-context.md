# 工作区与模型上下文

该模块负责工作区的启用状态、资料布局，以及 Personal Bot 交给协调者和 worker 的上下文。宿主负责确定根目录和加载时机。独立 stdio MCP 客户端通过工具发现取得能力说明，模型的角色与技能由其所在宿主提供。[架构总览](design.md)

## 根目录、配置与资料归属

宿主把已绑定的根目录传给 `readWorkspaceConfig(root)`。服务只读该目录的 `.pbot/config.json`，返回路径、文件是否存在、启用状态、已校验的设置，以及读取失败时的错误。只有有效对象且 `enabled === true` 时启用。缺失与停用都关闭工作区功能，错误还可由状态命令查看。各入口共享 [配置模型](../../src/model/workspace-config.ts) 和 [配置读取与默认值解析](../../src/services/workspace/workspace-config.ts)。

启用后，`prompts`、`skills`、`mcp`、`messages`、`search` 和 `workers` 的有效默认值均为 `true`。宿主按有效值挂载各项能力。MCP 调用还会重新读取配置，检查本次访问。配置示例、`init` 写入格式及重新加载方法见[工作区配置](../guides/workspace-configuration.md)。

| 归属 | 内容与写入时机 |
| --- | --- |
| 安装包 | `resources/prompts/workspace.md` 给出资料使用约定，`resources/agents/` 提供基础角色，`resources/skills/` 保存内置技能正文 |
| 工作区 | 显式 `init` 创建缺失的 `areas/`、`projects/`、`knowledge/`、`tools/`、`scratch/` 和 `agents/`。根目录缺少 `AGENTS.md` 时从模板创建，工作区维护者在其中维护项目导航和工作约定 |
| 宿主与用户 | 用户和宿主维护各自的专用指令文件和原生技能 |

配置读取和上下文加载均只读。初始化先检查现有配置，再准备资料，最后写入启用状态并保留已有设置。已有导航和资料按原样保留。[初始化实现](../../src/services/workspace/workspace-preparation.ts)

## 上下文契约

宿主调用 `loadWorkspaceContext`，提供宿主标识、根目录、角色和需要附加的材料。返回值包括工作区说明、角色、可选的根指令、技能元数据、环境标识和组装后的文本。Pi/dsh 将字段放入各自的提示段，插件 hook 和标准 ACP 使用组装后的文本。[上下文组装](../../src/integrations/agent-resources.ts)

| 内容 | 加载条件与来源 |
| --- | --- |
| 工作区说明 | 支持原生发现的宿主自行加载根目录的 `AGENTS.md`。对其他宿主，Personal Bot 在 `prompts` 开启时补入根文件。该开关也控制包内约定、角色和工作区的 `agents/coordinator.md` 或 `agents/general-purpose.md` 职责补充 |
| 主会话成员提示 | `features.workers` 开启时，协调者角色附上有效模板的名称、ID 和可选的职责说明。用户清单未声明 `general` 时补入内置通用模板。执行参数在派发时解析。worker 只接收专家角色 |
| 工作区技能 | `skills` 控制 `.pbot/skills/<name>/SKILL.md` 的发现。支持 `.agents/skills/` 的宿主还可自行发现用户技能。Claude Code 与未声明原生发现的标准 ACP harness 通过索引取得这些技能 |
| 技能索引 | 索引记录 YAML frontmatter 中的 `name`、`description` 和正文路径。工作区路径相对 `workspaceRoot`，包内路径为绝对路径。插件的原生技能入口按本次会话索引读取同名正文，工作区的同名条目优先于包内方法 |
| 环境标识 | `host`、`workspaceRoot`、`resourceRoot` 指明上下文的宿主、资料根和包内资源根 |

`prompts` 与 `skills` 可独立启用。即使关闭角色注入，插件启动 hook 仍可提供技能索引和适用的消息归档迁移提醒。

## 协调者加载时机

| 宿主 | 根与材料的加载时机 |
| --- | --- |
| Pi | 按会话目录读取开关。每次 `before_agent_start` 更新角色和工作区段。Pi 自行加载根指令和原生技能。`resources_discover` 按 Pi 解析的技能名跳过已有技能，优先注册 `.pbot/skills/` 中的定义，再按包过滤设置补入内置技能 |
| dsh | 绑定根 agent 的初始目录，打开实例时安装提示段和技能 provider。`system-prompt/assemble` 重新读取角色和成员职责。根指令及已有技能由宿主管理 |
| Claude Code | 优先绑定 `CLAUDE_PROJECT_DIR`，回退到事件目录。主会话在 `SessionStart`（含恢复与压缩）刷新上下文，并在启用提示时补入已有根 `AGENTS.md` |
| Codex、Qoder CLI | Codex 使用事件目录。Qoder 优先使用 `QODER_PROJECT_DIR`，其次使用 `PBOT_WORKSPACE_ROOT`，再回退到事件目录。主会话在 `SessionStart`（含恢复与压缩）刷新上下文，根指令由宿主加载 |
| Antigravity | 显式 `PBOT_WORKSPACE_ROOT` 或唯一工作区用于绑定。载荷缺少工作区列表时使用事件目录。`SessionStart` 通过 `injectSteps` 注入角色和索引。宿主负责根指令 |

Claude Code、Codex 和 Qoder 带 `agent_id` 的事件跳过协调者注入；`resume` 与 `compact` 的 `SessionStart` 会刷新角色提示和技能索引，但不重复附加消息维护提醒。运行中的 Pi/dsh 主会话在提示段刷新时看到修改后的材料和模板。插件宿主在新会话或恢复会话时读取，派发时可用 `worker_list` 获取最新模板。

## ACP worker 的执行目录

主会话持有委派任务。任务的 `workspace` 决定工作目录、资料和开关。普通目录可以接受委派，Personal Bot 的角色与索引仅在该目录启用时加载。宿主原生发现的文件按其自身规则处理。启动环境中的 `PBOT_SUBAGENT_RUN_ID` 让主会话入口识别受管成员。[ACP 设计](acp.md)

- Pi 受管成员在 `before_agent_start` 加载 `general-purpose` 角色，dsh 受管成员在组装提示时刷新。两者通过各自宿主注册技能，dsh 同时提供包内方法。
- 其他 ACP harness 在启动时按执行目录的开关收集角色和技能索引。支持 `systemPrompt` 的对端在会话配置时接收上下文。采用消息前置方式的对端在新会话第一条请求接收，恢复已有会话时沿用其中的上下文。
