# 架构治理工作台

## 范围与验证入口

完整依赖图由源码导入生成。执行下列命令可取得包含类型边的 Graphviz 文件。日常用 `npm run check` 检查环、不可达模块、解析失败与越层依赖。源码权责见[技术设计](../architecture/design.md)，工作区、控制记录及历史文件的路径以该文的存储表为准。

```sh
mkdir -p dist/architecture
npm exec -- depcruise --include-only '^src/' --config .dependency-cruiser.cjs -T dot src > dist/architecture/dependencies.dot
```

| 概念 | 状态所有者与流向 | 变更或验证入口 |
| --- | --- | --- |
| 宿主装配与上下文 | Pi Lifecycle、dsh DshWorkspaces 随会话持有实例；无状态 hook 每次解析绑定根和配置 | hosts 适配器、plugin-registry、各宿主集成测试 |
| Web 与 TUI | dsh 管理页持有显示状态，经 Typert 调用宿主；Pi 原生通知和确认队列绑定当前实例 | ui/dsh、ui/pi、tests/dsh、tests/ui |
| 工具与协议 | 模型工具输入经适配器校验，服务实施查询和控制。MCP stdio 负责请求、响应与等待取消 | tools/history、extension/mcp、tests/tools、tests/mcp |
| 工作区配置 | workspace-config 校验 opt-in、功能、摘要和 ACP 配置；workspace-mcp 校验、展开并写共享服务定义 | tests/workspace/config、tests/integration/workspace-config |
| 原始历史与派生状态 | 宿主采集 → history-capture → HistoryFiles；维度规划、锁、指纹与摘要执行由 summary-runner 协调 | tests/history、tests/storage、tests/dsh/history |
| Worker 与交互 | AgentService 管理 owner、生命周期和请求；AgentFiles 管理 generation 与队列；ACP 子进程交换模型选择、权限、表单及输出 | services/agents、integrations/acp、extension/acp、tests/agents |
| 连接与缓存 | WorkerSessions 按控制工作区持有 AgentService，WorkspaceMcpBridge 持有下游握手与连接。协调者退出时释放两者。原生挂载随宿主会话释放 | extension/mcp/bridge、Pi、dsh、tests/mcp/workspace-bridge |
| 权限与凭据 | 工作区外写入交宿主确认，worker 的权限和 elicitation 由 ACP 会话处理，环境与认证由接入方提供 | workspace-files、ui/pi/confirmation、integrations/acp/input |
| 异常、重试与观测 | 存储写锁返回可辨识的 busy 错误；协议边界把异常转成相应传输结果；宿主负责日志、进度与取消 | storage、services/history、extension/mcp、各宿主边界 |
| 命名与公共设施 | model 声明数据与能力契约，common 提供独立的 JSON、路径、校验与 CLI 参数操作，integrations 按宿主和协议命名适配器 | TypeScript、依赖规则、宿主注册表与 CLI 参数测试 |
| 安装与分发 | package.json 管理发布版本；锁文件固定依赖；CLI、dsh、插件构建按序生成消费者产物 | scripts、smoke、CI 的 npm 包消费者检查 |

## 依赖图

下图表示主要装配路径。直接依赖的逐层清单见[技术设计](../architecture/design.md#模块与依赖)。上方的 depcruise 命令可生成当前提交的完整文件级依赖图。

```mermaid
flowchart TD
  host["Pi / dsh / hook / CLI / MCP 入口"] --> ext["extension 装配与生命周期"]
  ext --> tools["tools 输入与输出"]
  ext --> ui["ui 宿主交互"]
  ext --> adapters["integrations 外部协议与宿主"]
  ext --> services["services 业务规则"]
  tools --> services
  services --> storage["storage 文件与锁"]
  adapters --> storage
  storage --> data["model 契约 / common 基础设施"]
  ui --> data
```

## 当前进度与优化任务池

以 `1b4bd35` 为本轮基线。源码图由 146 个模块、545 条内部依赖演进为 151 个模块、567 条内部依赖。全部模块可从生产入口到达，环与违反分层的边均为零。

| 范围 | 发现与验证入口 | 进度 |
| --- | --- | --- |
| 功能配置与调度 | `features.workers` 贯穿 MCP 发现及执行、原生挂载、聊天命令和成员模板。默认配置保留四个原有序列化键。 | 已迁移 |
| MCP 协议与功能执行 | stdio 持有 JSON-RPC 请求、取消句柄和进程信号监听器，输入结束或报错时释放资源。runtime 管理绑定工作区和请求权限，WorkerSessions 持有委派实例、等待与释放，history 将只读查询映射到历史服务。原生命令与已发布的 workers 模块导出保留。 | 已迁移 |
| CLI 配置与重放 | CLI 主入口和已发布的 `updateForCommand` 共用工作区重放策略。安装、升级、诊断共用参数读取，独立解析接口保留目标、版本和错误处理契约。 | 已治理 |
| 宿主注册 | 安装、升级和 hook 的公开注册表共用 HostRegistry 的有序替换、注销、查找和枚举，各自保留适配器类型和注册顺序。ACP 继续管理后端别名和通用回退。 | 已治理 |
| dsh Web 状态 | Remote 快照提供历史可用性，Web 历史页和键盘导航按快照更新。宿主继续独立检查直接查询。 | 已治理 |
| dsh 宿主依赖 | 委派由 ACP 成员入口处理。删除失去调用方的原生子会话启动、恢复和报告读取逻辑。角色按开关加载。独立 Cordis 作用域负责技能提供者的装卸，精简 profile 缺少 skills 时工作区保护、提示和历史照常挂载。 | 已迁移 |
| MCP 协议测试 | 委派和下游桥接测试共用真实子进程客户端，保留各自的请求、关闭期限与通知检查。 | 已治理 |
| 架构约束 | 逐模块检查宿主、CLI、ACP 进程和 Web 入口的可达性。模型包、工具装配及命令访问存储的方向与设计表一致。可达性规则在删除前检出 dsh 旧模块，五个反向导入样例分别触发预期规则，包含分派器直接访问 worker 服务的情形。 | 已治理 |

## 已建立的约束

| 状态 | 证据与行动 |
| --- | --- |
| 已治理 | Pi、dsh 和独立 CLI 共用 `src/extension/history/command.ts` 执行历史命令。dsh 聊天命令直接使用已验证的工作区，Web 继续通过 Typert。宿主持有取消信号和进度展示。 |
| 已治理 | MCP 调用字段从 tool-contract 的公开 schema 提取，十份手写字段表已删除。工具名联合类型使执行分派具备编译期穷尽检查。 |
| 已治理 | bridge 以同一记录持有握手与就绪连接。新配置立即建立连接；旧配置的调用完成后释放旧会话。双 HTTP 端点测试在握手期间切换配置并验证各自的身份与清理。 |
| 已治理 | runtime.nativeServer 从已创建实例取得 worker 控制目录与会话 ID，生成 Pi/dsh 的挂载参数；两个宿主各自管理 SDK 注册、超时单位与环境继承。 |
| 已治理 | 工作区 MCP 配置写入在文件锁内读取最新值并原子发布，仅更新 mcpServers，保留用户顶层扩展字段和未展开的模板。CLI 并发新增与删除均由真实进程覆盖。 |
| 已治理 | AgentHost 与安装器能力类型在 model 定义。服务与适配器都依赖这些类型，dependency-cruiser 同时检查类型边和运行时边，限制 Pi/dsh SDK 的直接导入位置。 |
| 已治理 | historyPageLimits 与历史标识语法供服务、原生工具、MCP 和 Web 使用。MCP 编排无需再从存储模块导入标识校验。 |
| 已治理 | 历史列表、全文检索和节点回读使用同一摘要身份，Web 可使用返回的 host 打开跨宿主月度摘要。 |
| 已治理 | 工作区历史访问统一解析布局。状态与启动提醒共用只读维度规划，提醒继续在历史较新时提前返回；三个宿主入口共用启动通知。 |
| 已治理 | 历史迁移对两类文件使用同一条路径生成和报告流程。存储检查预览与实际目的路径，在删除原文件前同步目标目录。 |
| 已治理 | dsh Web 的历史与工作区两页保留正在使用的输入、来源标记与布局；已移除旧 worker 面板的状态映射、控件和样式。 |
| 已治理 | Pi 只暴露一个原生历史工具。其注册函数随实例返回隐藏操作，已删除通用工具注册表及历史工具用不到的文件写入权限接口。 |
| 已治理 | 工作区权限、历史布局、worker 状态和回复动作由数据契约声明可选值；配置和控制记录按实际 JSON 类型校验。摘要默认并发数与上限由模型常量提供。 |
| 已治理 | MCP 完成配置读取后再次检查运行时是否关闭。历史与外部服务请求独立执行，只有 worker 调用建立 AgentService。同一实例的重复关闭共用清理结果。 |
| 已治理 | Pi/dsh 主会话与 ACP 成员共用原生 MCP 加载流程，个别服务失败只影响该项；ACP 协议透传继续严格校验整份配置。 |
| 已治理 | build:plugins 编译一次独立运行时，再将同一份文件放入 npm 与 Antigravity 包。三个构建入口共用锁定的 TypeScript 编译器。 |
| 已治理 | 摘要在锁外生成，锁内核对规划时的产物。并发任务使用相同来源时复用已发布结果，来源冲突进入该项失败报告；下游月度任务读取已发布的会话摘要。 |
| 已治理 | worker 命令直接解析公开工具名和短名。AgentService 在一次状态读取中匹配代次、请求与周期；MCP 轮询只负责等待和呈现，私有字段阻止其再访问消息存储。 |

## 决策记录

| 主题 | 采用的方案与取舍 | 防回归入口 |
| --- | --- | --- |
| 工作区功能 | 模型定义开关、默认值和 init 的持久化格式。委派有独立开关，历史摘要用 ACP 作为后端时遵循历史开关。已有客户端严格校验 features，因此新开关由用户显式写入。 | 五个开关的 32 种组合覆盖真实 hook、历史文件及 MCP 工具发现。三组 MCP 工具另有跨工作区直接调用测试，Pi/dsh 测试覆盖原生挂载 |
| MCP 职责 | stdio 管理请求和进程监听器，runtime 检查工作区与功能权限，WorkerSessions 管理控制根、ACP 会话、等待与释放。历史查询和下游连接各自拥有独立入口。继续在同一类内实现所有工具会把会话状态引入每次协议修改。 | stdio 层与分派层的依赖规则、EOF 和输入错误的进程测试、协议差分 |
| 宿主依赖 | dsh 根作用域安置会话和文件保护，技能提供者在单独的 Cordis 作用域随服务装卸。在根上等待技能服务会推迟历史工具及提示的注册。旧原生子会话源码没有生产入口或编译产物，现行委派走 ACP。 | 精简 profile 中动态添加和卸载真实技能服务，原生保护与 ACP 成员测试 |
| 注册与 CLI 参数 | hook、安装器、升级器共用有序注册表，ACP 单独处理别名与默认回退。四个 CLI 解析入口共用参数消费，安装目标、更新策略与原始错误分别由具体命令负责。 | 动态注册与替换测试、安装升级测试、已发布 CLI 输入差分 |
| 历史命令 | 共用编排函数解析和执行。Pi 与 dsh 各自保留会话校验、取消及结果展示。将 SDK 调用下沉到服务会引入宿主依赖，各宿主独立执行则需要同步修改业务分支。 | 宿主集成测试、services 依赖规则 |
| 工具契约 | 工具定义提供字段名和公开描述，执行层检查具体值、授权与功能开关。服务端可以独立分发。原生工具的 TypeBox 与 MCP 的 JSON Schema 各自满足其宿主加载约定。 | 工具契约与 stdio 测试、TypeScript 穷尽检查、安装包检查 |
| 下游连接 | 一个运行时管理握手、已就绪连接和仍被请求使用的旧连接。切换配置时为新调用建立新连接，完成旧请求后释放。全局串行会让一个慢服务阻塞其他请求。 | 双 HTTP 端点测试、关闭时仍在读取配置的请求测试 |
| 配置发布 | 进程在短目录锁内重读并原子替换 JSON。原子替换单独只能保证文件完整，无法保留并发编辑。锁超时提示操作者核实持有进程。 | 12 个独立 CLI 进程增删、用户元数据回读、原子文件测试 |
| 摘要发布 | 模型工作在锁外进行，发布时核对同一产物的规划基线。相同来源复用先发布的结果，来源冲突保留当前文件并报告任务失败。长时间持锁会阻塞同维度的无关摘要。 | 两次相互交叠的真实文件写入、增量和强制重建测试 |
| 原生挂载 | 共享工作区服务的解析和逐项加载，Pi 与 dsh 各自持有 SDK 注册和释放。ACP 透传以整份会话配置为单位校验。三种接口的超时单位、错误范围和生命周期仍由各自契约规定。 | 原生 Pi/dsh 工具发现、ACP 成员与传输测试 |
| 分发 | 在独立临时目录编译一次插件运行时，再分别组装 npm 与 Antigravity 产物。从整个 lib 复制会把同目录的 dsh 和 CLI 专用产物带入插件。 | 包内真实宿主加载、解包后独立执行、原生清单校验 |

## 技术方案与保留边界

- Pi 原生扩展、dsh Cordis 与 Typert、无 SDK 的轻插件 hook 分别对应三类宿主加载契约。Pi 使用原生 TUI，dsh Web 使用宿主组件与样式。新增轻插件通过 PluginHostRegistry 扩展。
- 跨宿主调度采用 stdio MCP 与 ACP v1。下游 MCP 同时支持 stdio 和 Streamable HTTP，各自负责进程或 HTTP 会话。模型选择、环境变量及身份凭据由接入方提供。
- 工作区配置的环境绑定由宿主适配器解析，ACP 子进程由启动器组装环境。模型凭据由接入方持有，宿主原生工具的授权由各宿主处理。
- JSON 文件承担工作区与进程间的持久化。原始历史是摘要输入，摘要按来源指纹派生。原始记录、worker 控制代次、跨宿主历史标识、平铺读取和显式迁移分别有现行消费者。
- 开发与发布使用锁定的 TypeScript、esbuild、Node 测试与原生插件校验器。维护脚本说明运行版本、命令和独立安装检查。详见[维护脚本](../../scripts/README.md)。

## 待确认事项

| 事项 | 当前行为与再次开启的条件 |
| --- | --- |
| 写入进程异常退出后的遗留锁 | 超时后报告锁路径，由操作者核实。跨进程自动接管需要先确定如何可靠识别仍存活的持有者。 |

## 验收记录

| 检查 | 本轮结果 |
| --- | --- |
| 锁定依赖与全量回归 | 从锁文件安装并构建后，基线通过 137 项，含 Codex 市场修复的合并版本通过 143 项，跳过数均为零。`npm run check` 和 `git diff --check` 均通过。 |
| 对外契约 | 80 个 JSON-RPC 响应中，76 个与基线一致，其余 4 个覆盖绑定到停用工作区的两种宿主模式，两者均返回空的初始化说明和工具列表。2,955 个全局参数输入和 84 个安装、升级参数输入得到相同结果或错误。合并版本保留基线的 259 个编译产物路径及 91 份类型声明的顶层导出。 |
| 宿主与界面 | 真实进程验证五个开关的全部 32 种组合。Chrome 在两个 dsh 工作区检查鼠标、键盘导航与历史查询。Antigravity、Qoder、Claude 插件及 Claude 市场原生校验通过。 |
| 真实模型委派 | `npm run test:e2e:acp` 的 7 项全部通过。Pi、dsh、Codex、Qoder 和 Claude 各自读取随机输入、写回正确结果并返回报告。Claude 另测显式 `low` 和 `sonnet` 配合 `low`，逐条核对原生请求的实际模型与思考档位。 |
| npm 候选包 | 同一 tarball 在 Node 22.19.0 通过 Pi 与 Claude 安装、加载及 CLI 检查，在 Node 24.22.2 和 pnpm 12.18.0 通过 dsh 原生插件安装与导入检查。 |

常规验收入口为 `npm run check` 和 `npm test`。分发验证使用 [维护脚本](../../scripts/README.md) 和 [发布指南](release.md)。
