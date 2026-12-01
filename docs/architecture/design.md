# 技术设计

本文说明 Personal Bot 的模块分层、宿主生命周期、worker 模板与跨工作区派发、文件存储、精简交互、安装器与构建分发边界。架构原则见[架构原则](principles.md)，插件宿主与 ACP 扩展机制见[插件宿主与 ACP 扩展设计](extensibility.md)。

## 模块与依赖

下表列出源码的直接跨层依赖。单个模块的依赖由 `dependency-cruiser` 从导入关系生成，包含仅类型导入。入口负责装配，UI 通过宿主回调或 dsh Remote 取得数据。

| 消费层 | 直接使用的内部层 |
| --- | --- |
| 顶层宿主与协议入口 | extension、tools、ui、integrations、services、common |
| extension | tools、ui、integrations、services、storage、model、common。ACP 子进程负责读写控制文件，MCP 与宿主命令经服务访问存储 |
| tools | services、integrations、model、common |
| ui | model、common |
| services、integrations | storage、model、common |
| storage | model、common |
| model、common | 仅各自层内的源码 |

| 目录 | 责任 |
| --- | --- |
| `src/pbot.ts` / `src/dsh.ts` | Pi 与 dsh Host 装配（工作区生命周期、历史工具、原生 MCP 挂载） |
| `src/plugin.ts` / `src/claude.ts` | 通用插件宿主 CLI/hook 入口（查 `PluginHostRegistry`）与 Claude 兼容入口 |
| `src/mcp.ts` | 独立 stdio MCP 服务入口，按工作区开关提供 worker 委派、共享 MCP 和历史查询。原生挂载的共享服务与历史工具由宿主提供 |
| `src/extension/` | 运行时编排。 `hosts/` 装配宿主，`mcp/` 提供 MCP 服务与桥接，`acp/` 启动 worker，`history/` 执行共享历史命令，`cli/` 提供统一 CLI 路由与各子命令实现 |
| `src/integrations/` | 按外部集成域划分的适配器：`hosts/`（各宿主平级目录 `pi/`、`dsh/`、`claude/`、`antigravity/` 及 `plugin-registry.ts`）、`acp/`（协议、`harnesses/` 与独立摘要执行器 `history-summary.ts`）、`installation/`（安装桥接），以及跨宿主辅助（`agent-resources.ts`） |
| `src/services/` | 宿主无关业务规则（`agents/`、`workspace/`、`history/`、`installation/`） |
| `src/model/` | 纯数据类型与窄能力契约（`plugin-host.ts`、`acp.ts`、`agent.ts`、`history.ts`、`workspace-config.ts`），不含实现或宿主 SDK 类型 |
| `src/storage/` | 原子 JSON、ACP worker 控制记录与历史归档存储 |
| `src/tools/` | `pbot_history` 契约与对称宿主注册（`history/pi-tool.ts`、`history/dsh-tool.ts`） |
| `src/ui/` | 宿主专属 UI（`pi/confirmation.ts`、`dsh/` Web 工作区与历史面板） |
| `src/common/` | JSON、校验、Ajv Schema、文件、路径与版本辅助 |
| `resources/` | 模型可见提示词、角色、技能、参考资料与模板 |

### 目录归属与命名规范（扩展必循）

为保持顶层目录维度一致并确保 `dependency-cruiser` 静态隔离生效，新增宿主、扩展或功能模块统一遵循以下规则：

1. **所有宿主统一收拢在 `hosts/` 下**：
   - **进程内重 SDK 宿主（如 `pi`、`dsh`）**：按 `<host>/` 子目录对称存放——`src/extension/hosts/<host>/`、`src/integrations/hosts/<host>/`、`src/ui/<host>/` 与 `src/tools/<domain>/<host>-tool.ts`，并在 `.dependency-cruiser.cjs` 中声明跨宿主 SDK 隔离规则。
   - **无 SDK Hook 插件宿主（如 `claude`、`antigravity` 及新接入 IDE/CLI）**：在 `src/integrations/hosts/<host>/adapter.ts` 实现 `PluginHostAdapter` 并在 `src/integrations/hosts/plugin-registry.ts` 注册，共用 `src/extension/hosts/plugin-runtime.ts`，零宿主 SDK 依赖。
2. **跨宿主协议与运行域**：
   - **ACP Harness**：实现 `AcpHarnessAdapter` 放入 `src/integrations/acp/harnesses/<name>.ts` 并在 `src/integrations/acp/registry.ts` 注册；运行时在 `src/extension/acp/`；辅助模块避免与适配器重名（如 `acp/claude-settings.ts`）。
   - **MCP 服务与桥接**：统一放在 `src/extension/mcp/`。
   - **统一 CLI 与安装器**：CLI 路由与命令处理器在 `src/extension/cli/`，宿主安装器与升级器在 `src/integrations/installation/`。
3. **宿主无关业务与共享模块**：业务规则放 `src/services/<domain>/`，纯数据契约放 `src/model/`，存储放 `src/storage/`，跨宿主 UI/展示辅助放 `src/ui/` 顶层。

所有单向依赖与宿主 SDK 隔离规则由 `.dependency-cruiser.cjs` 静态强制。`common/validation` 保持零第三方依赖，`common/schema`（Ajv）仅由 Pi/dsh 历史工具与管理查询显式引入。

## 宿主生命周期与交互

所有宿主读取同一工作区根目录 `.pbot/config.json`，缺失、停用或损坏时保持休眠，不向上级目录继承：

- **Pi**：`session_start` 读取配置，按 `features.history` 注册 `pbot_history`，按 `features.workers` 通过 `pi.registerMcpServer("pbot", ...)` 挂载 `lib/extension/mcp.js`（注入 `PBOT_WORKSPACE_ROOT`、`PBOT_MCP_AGENT_DIR` 与当前 `PBOT_MCP_SESSION_ID`），并在 `before_agent_start` 刷新工作区上下文。`/pbot` 保留 `init`、`status`、`history` 与 `worker`（共享同一会话归属），工作区外写入触发安全确认队列。关闭或重载时自动注销 MCP 服务并清理资源。
- **dsh**：按根 Agent 的原始 `cwd` 读取配置。根会话与 ACP 成员按开关挂载角色和技能。技能提供者在独立 Cordis 作用域等待 `skills` 服务，其他功能可先启动。工作区外写保护绑定实例，历史开启时注册 `pbot_history` 并采集根会话问答。委派开启时通过 `@deepseek-ai/dsh-mcp-client` 挂载同一 `lib/extension/mcp.js`（暴露 `mcp__pbot__worker_*`）。Web 工作台仅保留**工作区**与**历史**两页，经原生 Typert Remote（`snapshot`、`history`）查询，不增设 HTTP 服务；聊天命令为 `/pbot`、`status`、`init`、`history`、`worker`。
- **轻插件宿主（Claude Code、Antigravity、Codex、Qoder CLI 及后续扩展）**：由 `plugin-runtime.ts` 通过 `PluginHostAdapter` 处理无状态 command hook（上下文与技能索引注入、`raw` 历史采集）及 `init`/`status` CLI。四个内置插件宿主的原生技能入口通过会话索引定位正文。工作区停用或无法确定唯一根目录时直接放行。跨 Harness 调度与只读跨宿主历史查询由宿主挂载 `lib/extension/mcp.js` 完成（未绑定或停用时返回空工具列表与空指令）。不设自定义面板，也不拦截宿主原生 subagent。

## 工作区 worker 模板

主工作区在 `.pbot/worker/templates.json` 中保存常用的 Harness、执行工作区、模型和思考深度组合。顶层是以稳定模板 ID 为键的 JSON 对象。主 Agent 按职责选用模板，同一模板可创建多个独立的 worker 实例。

| 字段 | 配置契约 |
| --- | --- |
| 顶层键（模板 ID） | 匹配 `^[a-z0-9][a-z0-9-]{0,63}$`。修改显示名后仍可按此 ID 引用 |
| `name`、`description` | `name` 为可选显示名，默认使用 ID。`description` 必填，说明适合委派的任务，仅供主 Agent 选择 |
| `create.backend` | 必填，接受 Harness 名称、别名或 ACP 配置中的自定义后端 |
| `create.workspace` | 省略或写 `.` 表示模板所属工作区。普通相对路径（含 `./` 和 `../`）从该工作区根目录展开，`~` 和 `~/…` 从本机用户主目录展开，绝对路径按本机规则规范化 |
| `create.model`、`create.thinking` | 均可选，省略时使用目标 Harness 的默认设置 |

每个条目及其 `create` 对象只接受表中字段，字符串须有非空白内容且不能含 NUL。

工作区用户维护模板。主 Agent 通过 `worker_discover` 选择模板，通过 `worker_create` 创建会话。配置文件的位置和格式属于工作区维护文档，Agent 依赖工具提供的创建参数。[配置示例](../guides/cross-harness-workers.md#自定义-worker-模板)

### 发现与派发

`worker_discover({"target":"templates"})` 从已启用的主工作区读取清单。该查询仅接受 `target` 和可选的绝对路径 `workspace`，后者指定模板所属工作区。省略时采用宿主绑定的工作区，独立 MCP 缺少绑定时采用服务当前目录。

发现结果按模板 ID 排序，每项包含 `id`、有效显示名 `name`、`description` 和可直接传给 `worker_create` 的 `create`。查询只读取配置并将 `create.workspace` 展开为绝对路径，即使目标目录尚未创建，也能查看模板。[模板读取与路径解析](../../src/services/workspace/worker-templates.ts)

| 清单状态 | 发现结果 |
| --- | --- |
| 文件缺失或顶层为 `{}` | 返回 `templates: []` |
| 个别条目无效 | 返回有效模板及 `errors`。每项给出不可用模板的 `id` 和说明 `message` |
| 文件不可读、JSON 损坏或顶层不是对象 | 返回 MCP 工具错误 `isError: true`，说明当前工作区的助手模板不可用 |

主 Agent 在派发前重新查询，按模板 ID 取出最新的 `create`。`worker_create` 检查执行目录存在。该目录启用 Personal Bot 时使用其 ACP 配置，没有配置文件时使用主工作区的后端、命令和权限，并由目标 Harness 确定模型与思考深度。创建成功后，主 Agent 用返回的 `workerId` 调用 `worker_request` 发送本次任务与所需背景。执行目录启用提示词时，worker 加载该目录的 `general-purpose` 上下文。模板编辑只影响之后的发现与创建。[MCP 工具契约](../../src/extension/mcp/tool-contract.ts)

### 主 Agent 上下文

工作区启用 `features.prompts` 和 `features.workers` 时，协调者的角色段列出有效成员的名称、ID 和职责。启动参数由 `worker_discover` 在派发时提供。成员清单不可用时，主会话照常加载。单独启用委派也可查询模板。

Pi 在 `before_agent_start`、dsh 在 `system-prompt/assemble` 重读并替换角色段。Claude Code、Antigravity、Codex 和 Qoder CLI 在已有的主会话 `SessionStart` 注入点附上摘要。纯 MCP 客户端通过发现接口读取清单。[各宿主的上下文加载时机](model-context.md)

## 文件存储

| 位置 | 内容与所有者 |
| --- | --- |
| `<workspace>/.pbot/config.json` | 全宿主共用的启用开关、可选模块开关（`features: { prompts, skills, mcp, history, workers }`）与开放 ACP Harness 配置 |
| `<workspace>/.pbot/mcp.json` | 全宿主与 ACP worker 共享的工作区 MCP 服务清单（stdio / Streamable HTTP，支持 `${ENV_VAR}` 展开） |
| `<workspace>/.pbot/AGENTS.md` | `init` 生成的 Personal Bot 工作区导航，仅在启用且 `features.prompts` 打开时加载，不干扰宿主原生根 `AGENTS.md` |
| `<workspace>/.pbot/skills/<name>/SKILL.md` | Personal Bot 管理的跨宿主工作区技能，仅在启用且 `features.skills` 打开时加载；已有 `.agents/skills/` 归用户自行维护 |
| `<workspace>/areas/`、`projects/`、`knowledge/`、`providers/`、`scratch/`、`agents/` | 用户工作区资料（`init` 只补缺、不覆盖） |
| `<workspace>/.pbot/history/raw/[<YYYY>/<MM>/]<id>.json` | 全宿主（Pi、dsh、Claude Code、Antigravity 等）原始问答与已知分支（默认按 UTC `YYYY/MM/` 分层，可配置 `history.layout: "flat"` 切回平铺；各自只写本宿主来源） |
| `<workspace>/.pbot/history/summaries/<dimension>/[<YYYY>/<MM>/]<id>.json` | 按维度派生的摘要产物（内置 `session` 与 `monthly` 月度汇总，由 `SummaryRunner` 按 `.write-summary-<dimension>` 锁并发生成，携带来源指纹支持去重与增量更新，可独立重建，损坏不影响原始问答查询） |
| `<主工作区>/.pbot/worker/templates.json` | 用户维护的模板清单，生命周期独立于 worker 实例 |
| `<控制工作区>/.pbot/worker/runtime/<workerId>/` | MCP worker 的控制记录，包括 `worker.json`、`state.json`、最新一轮的 `output.json` 及按需创建的队列和交互文件 |

Pi 和 dsh 将主工作区的运行根和会话 ID 传给挂载的 MCP，聊天命令与 MCP 共享实例归属。独立 MCP 默认在已启用的执行工作区保存实例。普通目录中的 worker 归主工作区管理，控制记录保存实际执行目录以便恢复。`PBOT_MCP_AGENT_DIR` 可直接指定运行根，模板始终从主工作区读取。`worker_close` 停止实例，主会话结束时仅清理所属实例，并可回收空运行根。旧 `.pbot/subagents/` 完全排除在发现、恢复、迁移和清理范围之外，旧文件保留原位，原实例需要重新创建。

- `atomic-json` 先校验对象再写入临时文件并原子替换，拒绝符号链接、路径越界与特殊文件；短目录锁（`.control` / `.write-<host>`）串行化控制写操作。
- 兼容线规则：发布版本遵循 `package.json` 的 `MAJOR.MINOR.PATCH`，主版本为零时按次版本、之后按主版本判断控制记录兼容性，不引入自动迁移或存储版本计数器。

## 统一 CLI（`pbot`）

`bin/pbot.mjs` 直接委派给独立打包的 `lib/extension/cli.js`，由 `src/extension/cli/index.ts` 统一负责参数提取（`--workspace`、`--json`、`--help`）、本地探针（`--version`、`--at-least`）、工作区版本自动更新中间件与声明式命令分发：
- `pbot init|status` 初始化或查看工作区。`pbot doctor` 列出本机宿主的安装作用域和版本。`pbot history status|list|summary|migrate|search|read` 与 Pi/dsh 共用 `src/extension/history/command.ts`。根目录、精确版本和输出契约见[历史与 CLI 指南](../guides/history.md)。
- `pbot upgrade|update [--workspace <dir>] [--version <ver>] [--hosts <h1,h2>] [--dsh-profile <name>] [--force-plugins] [--json]` 使用同一目标版本更新全局 CLI 与所有选定宿主。正式版从 npm 和宿主市场更新，开发版默认将已安装的 CLI 包作为各宿主的安装来源。命令回读并核对实际安装版本。
- `pbot mcp [list|add|remove ...]`：无参数时运行独立打包的 `lib/extension/mcp.js` 供任意 MCP 客户端连接；带子命令时管理工作区 `.pbot/mcp.json`。
- `pbot plugin <host> hook|init|status`：经 `PluginHostRegistry` 运行轻插件宿主的无状态 hook 或工作区命令。
- `pbot install <host|all> [--workspace <dir>] [--dsh-profile <name>] [--json]`：经 `HostInstallerRegistry` 为指定宿主或本机已安装的各宿主统一安装插件。

## 构建与分发

`build` 编译测试所需的 `dist/` 后运行 `build:lib`。发布前的 `prepack` 也运行 `build:lib`。它清理 `lib/`，再按顺序构建两组产物。

1. `build:dsh` 编译 dsh Host，打包所用的 TypeBox 构造函数及许可证。Web 客户端由 esbuild 生成 `lib/client.js`，TypeScript 提供对应的类型声明。
2. `build:plugins` 为 npm 和 Antigravity 各提供一份独立可用的 CLI、MCP 和 ACP worker。同一次编译的文件用于两种交付。npm 包提供 `lib/claude.js` 兼容入口，Antigravity 安装目录保留原生 hooks、技能、MCP 和 worker 运行时。

宿主 SDK 与 TypeBox 均声明为 optional peer dependency，绝不进入 runtime dependencies；stdio MCP 服务仅用 Node 内置模块实现，插件缓存目录无 `node_modules` 亦可独立运行。详细脚本见[维护脚本](../../scripts/README.md)。
