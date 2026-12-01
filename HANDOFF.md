# Personal Bot 分模块代码审查与文档整理任务

审查当前检出的完整工程，修复在受支持的使用场景中能够确认的 bug。按同一组功能模块整理技术设计，使维护者能从架构总览找到各模块的当前方案，使用者能从 README 和指南找到准确的操作说明。

## 审查分工

每个模块启动一名专属 agent，负责审查、修复和更新模块文档。下表“独立复核”列指定另一模块的 agent，由其从调用方或集成方的角度复核。协调者可按可用并发分批启动。审查基线包括当前工作区已有的未提交改动，开始时记录工作树状态，保留已有工作。

| 主审模块 | 审查范围 | 独立复核 |
| --- | --- | --- |
| 工作区与模型上下文 | 工作区根绑定、配置开关和默认值、材料、角色、技能，以及主会话和 worker 加载上下文的时机 | ACP worker 模块 agent |
| 宿主接入 | Pi、dsh 的原生入口、命令和 UI；Claude Code、Antigravity、Codex、Qoder 的适配器、hooks、上下文注入和宿主生命周期 | 构建与分发模块 agent |
| MCP 服务与工具桥接 | stdio 服务、工具发现和执行、工作区共享 MCP、参数与结果、错误传递及连接关闭 | 历史模块 agent |
| ACP worker | 模板发现、harness 选择、执行目录与会话归属、创建与恢复、请求与授权、结果回传、取消与关闭 | MCP 服务与工具桥接模块 agent |
| 历史 | 宿主事件进入历史服务的链路、记录归属、持久化、检索、读取、摘要，以及对应的工具入口 | 宿主接入模块 agent |
| CLI 与安装管理 | CLI 命令分派、工作区管理、各宿主安装与升级、状态检查和诊断 | 工作区与模型上下文模块 agent |
| 构建与分发 | 构建及打包脚本、npm 包入口、插件清单、启动器、生成资源，以及宿主实际加载的产物 | CLI 与安装管理模块 agent |

按功能从入口追到可观察结果。模型、存储、公共辅助函数、提示资源和测试随对应功能一起审查。跨模块接口由双方核对，例如 MCP 和 ACP 模块共同检查 worker 的请求标识与返回结果在同一会话中能否正确对应。协调者为共享文件指定一名修改者，并在合并后检查接口两端。

## 缺陷判定与复核

1. **主审确认。** 说明受支持的入口和触发条件、现有契约规定的行为，以及当前代码实际产生的结果。可重复的操作、失败的测试，或在给定条件下必然出错的完整调用链，均可作为证据。仅属推测或只在极端条件下发生的问题本轮暂缓。
2. **修复并验证。** 在负责该行为的模块修复根因，从原入口验证修复结果。现有测试无法覆盖已确认的回归时，补充针对该缺陷的测试。
3. **独立复核。** 复核 agent 检查模块覆盖范围和关键调用路径，确认缺陷判断、修复结果、受影响调用方及文档描述。对有复现步骤的缺陷，独立执行对应验证。即使主审未发现确定性 bug，仍需复核模块覆盖范围。发现遗漏时，由主审补齐，再交回复核。

## 文档交付

- **架构总览。** 在 [技术设计](docs/architecture/design.md) 集中说明系统职责、七个模块的边界与依赖、主要跨模块流程，并链接到各模块的设计入口。保留 [架构原则](docs/architecture/principles.md) 中的全局约束。
- **模块设计。** 为每个模块明确一个长期维护的设计入口，说明职责、入口、核心流程、对外契约和数据归属。优先整合已有的[扩展设计](docs/architecture/extensibility.md)和[模型上下文](docs/architecture/model-context.md)。同一项设计在负责模块维护，其他文档通过链接引用。后续变更随代码更新对应模块设计；模块关系变化时同步更新总览。
- **使用与维护说明。** 同步[中文 README](README.zh-CN.md)、[英文 README](README.md)、[文档索引](docs/README.md)及受影响的宿主、配置、功能和维护指南。README 保留快速上手和简短的架构导览。核对用户实际会用到的命令、配置、默认行为和文档链接，合并重复内容，清理过时说明。

## 完成标准

- 七个模块均有主审和独立复核结论，逐模块给出覆盖入口、已确认的缺陷及修复位置、验证结果和对应设计文档。确实无法验证的环节写明原因。
- 修复后的集成工作树通过 `npm run check`、`npm test` 和 `git diff --check`。CLI、MCP 和插件验证使用当前 checkout 构建的产物；安装与升级在隔离环境中验证。插件产物发生变化时，执行仓库规定的原生校验。具体命令见 [AGENTS.md](AGENTS.md) 和[维护脚本](scripts/README.md)。
- 从文档索引可以到达架构总览和每个模块的设计入口。复核所有改动文档的链接，确认使用说明与实际入口、配置和运行结果一致。

## 审查记录

审查从 `main@b6d638d` 开始。分支比 `origin/main` 多一个提交，工作树已有 17 个已修改文件和本任务单。基线包括依赖清单、宿主历史采集、历史写锁、共享 MCP 桥接、Codex 安装配置及其回归测试。这些改动与本轮修复一起验收。

| 模块与设计入口 | 主审覆盖、缺陷与修复 | 独立复核与验证入口 |
| --- | --- | --- |
| [工作区与模型上下文](docs/architecture/model-context.md) | 从根绑定和显式初始化追到五项开关、角色、技能和首次提示。Claude 的启动索引漏掉合法 YAML 换行说明。`workspace-skills.ts` 解析技能元数据并隔离损坏条目，插件构建携带解析器及许可证。 | ACP 主审复跑 26 项配置、上下文及受管成员测试。主审另在独立的 Antigravity 缓存执行了 SessionStart。 |
| [宿主接入](docs/architecture/extensibility.md) | 检查 Pi/dsh 的事件、命令、UI 和卸载，以及四个插件宿主的 hooks 和 MCP 注册。修复 Pi 纯图片输入漏记，以及 dsh 的 `session/flush` 在归档写锁释放前返回，分别位于 `extension/hosts/pi/history.ts` 和 `extension/hosts/dsh/history.ts`。 | 构建主审核对六宿主加载入口，在 Pi 和 dsh SDK 独立重跑两项回归。主审的 45 项宿主测试全部通过。 |
| [MCP 服务与工具桥接](docs/architecture/mcp.md) | 检查 stdio、客户端根目录、发现和执行、参数错误、并发握手、取消与关闭。修复 `bridge.ts` 等待 SSE 关闭而无法应答反向 ping 的问题。连同基线验证了双向请求 ID 冲突和 HTTP 404 后下次重连。 | 历史主审从调用方独立复跑 stdio、共享服务及模板的 14 项测试，包括在流仍打开时取得对应工具结果。 |
| [ACP worker](docs/architecture/acp.md) | 从模板、执行目录和会话归属追到 ACP 启动、恢复、授权、输出和关闭。`worker-sessions.ts`、`agent-service.ts` 和 `agent-files.ts` 按消息关联授权及结果，长报告可按周期续读。原生命令与挂载的 stdio 可定位同一会话在其他执行目录创建的实例。Pi 重载保留实例，最终退出时按会话回收。 | MCP 主审复跑 29 项测试并重跑两个独立复现。B 的后台回执不再混入 A 的授权，旧长报告可继续翻页。挂载断开后 worker 保留，Pi 重载后直接退出可清除本会话的进程与记录，另一会话仍在运行。 |
| [历史](docs/architecture/history.md) | 从六宿主的输入和回复追到写锁、分支归档、检索、节点读取和摘要。`history-files.ts` 修复引号和跨行内容漏搜，与 `history-query.ts` 一起修复损坏摘要妨碍原文读取的问题。`history-capture.ts` 和 Antigravity 适配器归并临时输入与完整 transcript。 | 宿主主审复跑 17 项历史测试和 5 项宿主调用方测试。另从打包 hook 和 CLI 回读验证当轮与隔轮补齐、重放和同文独立回合。遇到无法唯一对应的临时输入会保留原文。 |
| [CLI 与安装管理](docs/architecture/cli.md) | 检查命令路由、版本重放、六个宿主的安装、升级和诊断。Codex 通过 TOML 键操作保留相邻设置，并优先遵循项目显式停用。`pi-package.ts` 读取本地目录包的版本，升级器保留实际版本，错版时汇总返回非零。 | 工作区主审复跑 CLI 与安装测试。另在全新配置中用真实 Pi 和 Codex 确认旧包的来源、版本和退出码，以及项目停用时两份 TOML 均保持原样。 |
| [构建与分发](docs/architecture/distribution.md) | 从构建脚本追到 npm、Git 市场、独立运行时和 Qoder ZIP。候选包的 README 和总览链接到缺失的 `AGENTS.md`，已修正 `package.json` 的文件清单并增加 tarball 解包回归。 | CLI 主审独立打正式包和开发包，检查最低 CLI 版本、清单、启动器与 ZIP，并用同一正式 tarball 运行 Pi、dsh、Claude 三个消费检查。 |

## 集成验收

- **全量检查。** Node.js 24.22.2 下运行 `npm run check`，版本、TypeScript 与依赖边界检查均通过，覆盖 196 个模块和 827 条依赖。运行 `npm test` 重新构建并串行执行 167 项测试，167 项通过，失败、取消、跳过均为 0。`git diff --check` 通过。
- **工作区和协议入口。** 在临时 HOME 和工作区把 PATH 上的 `pbot` 指向本 checkout 的 `bin/pbot.mjs`，核对解析路径与版本 `0.4.12`。运行 `init`、`status`、`mcp list` 和 `history status`。以 `PBOT_WORKSPACE_ROOT` 绑定同一工作区，直接启动 `lib/extension/mcp.js`，通过 stdio 取得同一版本和默认启用的 10 个工具。
- **安装与升级。** 在隔离项目执行 `install antigravity`，读取项目插件清单，再用本 checkout 制作的 npm 包执行 `update --version 0.4.12 --hosts antigravity --force-plugins`。升级返回 `updated`，安装目录通过原生严格校验。Pi 的旧本地包与 Codex 的项目停用另在隔离配置验证。
- **插件产物。** `agy plugin validate --strict ./lib/antigravity-plugin --json`、`qodercli plugin validate --strict ./plugin --json`、`claude plugin validate --json ./plugin` 全部成功。Antigravity 提示使用通用图标，Claude 提示作者和图标元数据。
- **npm 包。** 对同一份 `personal-bot-0.4.12.tgz` 分别运行 `node scripts/check-consumer.mjs`、`node scripts/check-dsh-consumer.mjs` 和 `node scripts/check-claude-consumer.mjs`，三项通过。解包核对了七份设计文档及 `AGENTS.md`，并逐字节比对了包内与最终 checkout 的 MCP、ACP 和历史采集入口。
- **dsh Web。** 在隔离的 dsh 0.2.2-rc.5 profile 加载 checkout 包，通过 Chrome 打开原生 `/pbot` 工作台。工作区页显示正确路径和会话数。在历史页搜索由采集服务写入的一条测试问答，读取了完整正文及完成状态，随后切回工作区并关闭工作台。
- **文档。** 已核对两份 README 的首次启用步骤、工具名、宿主安装作用域与长报告续读参数。文档索引和技术设计总览均直达七个模块。26 份改动文档中的 198 个本地链接与锚点全部通过检查，外部 Pi 主页返回 HTTP 200。

仓库测试使用隔离环境，不使用个人凭据，本轮未执行需要账户认证的远程模型任务。系统和当前用户的应用目录中均未找到 Qoder 与 Antigravity 桌面应用。Qoder 验证覆盖真实 CLI 和桌面 ZIP 的清单及完整性，Antigravity 验证覆盖项目安装、原生 CLI 校验和打包后的 hooks、MCP 入口。
