# CLI 与安装管理

终端、市场插件启动器和宿主命令可使用同一套工作区服务。`bin/pbot.mjs` 将原始参数交给 [CLI 路由](../../src/extension/cli/index.ts)，运行版本取自该入口所属包的 `package.json`。工作区保存启用状态、资料和共享服务清单，宿主各自保存扩展的来源、安装范围和版本。

## 命令分派

| 入口 | 处理流程与结果 |
| --- | --- |
| `--version`、`--at-least <版本>`、`help [命令]` | 在当前 CLI 完成本地探测。最低版本检查用退出码表示比较结果 |
| `init`、`status` | 使用显式 `--workspace` 或启动目录解析根路径。`init` 创建缺少的目录和材料并启用配置，`status` 读取配置和适用的最低版本。[工作区设计](model-context.md) |
| `message` | 在根目录检查启用状态，检索与分支回读另检查搜索开关，转换参数后调用与 Pi/dsh 共用的消息归档命令，进度写入 stderr。[消息归档与搜索设计](messages.md) |
| `search` | 在根目录检查启用状态和搜索开关，与 MCP 共用工作区文档和消息归档的分组结果，`--full` 附完整定位字段，`--json` 控制单行输出，通过 `search setup` 预览或显式试连后保存配置，通过 `search index` 维护仓外语义向量索引。[消息归档与搜索设计](messages.md) |
| `mcp` | 无子命令时启动打包的 stdio 服务。`--standalone` 启用显式跨工作区访问。`list/add/remove` 管理工作区共享 MCP 清单，`--` 后的参数原样传给登记的下游命令。[MCP 设计](mcp.md) |
| `plugin <宿主> hook/init/status` | 按注册表取适配器，从宿主事件或适配器的目录绑定运行 hook 或工作区命令。[宿主设计](extensibility.md) |
| `install`、`upgrade`（别名 `update`）、`doctor` | 调用宿主安装器、升级器或只读诊断，汇总工作区与各宿主的结果 |

命令处理器声明别名、通用参数支持情况和版本重放策略。路由提取工作区、帮助和 JSON 标志时保留命令后的首个原始参数。`search` 据此识别 `index` 和 `setup`，版本重放前和实际执行时共用解析规则。工作区管理结果支持 `--json` 单行输出，安装、升级和诊断使用结构化汇总并设置退出码。

`search index --rebuild` 在获取索引锁前通过终端确认，提示写入 stderr。确认后如果搜索配置发生变化，本次重建终止。非交互调用必须显式传入 `--yes`。

## 版本选择与重放

[最低版本探测](../../src/integrations/installation/cli-update.ts) 比较目标根下 `node_modules/personal-bot/package.json`、`.pi/npm/node_modules/personal-bot/package.json` 和环境变量 `PBOT_PLUGIN_VERSION`，取其中最高版本。工作区命令在启用的目录检查该要求，显式初始化也可以对尚未启用的目录检查。停用工作区的状态查询在本机完成。消息命令先校验消息开关，hook 在取得实际事件的工作区后检查版本。

达到要求时当前进程执行操作。版本不足时，受 npm 管理的全局安装通过前缀锁升级，再用原命令、参数、执行目录及所需的 hook 输入启动新版 CLI。项目依赖、链接安装，以及全局前缀被锁定或只读的情形使用 `npx` 请求该版本。版本回读与环境标识可检测未升级成功的重放。

用户执行 `upgrade` 时，默认查询 npm 的 `latest` 稳定版，仅支持单向升级。开发版按 SemVer 与其比较，同号正式版及更高的正式版都可升级。本机开发版领先时使用本机包，npm 查询失败时开发版也可使用本机包并在 stderr 说明原因。若更新了全局 CLI，由新 CLI 按已选定的版本接续宿主更新。[操作说明](../guides/workspace-configuration.md#安装与统一升级多宿主插件)

## 安装、升级与诊断

[安装服务](../../src/services/installation/install-service.ts) 根据单个目标或 `all` 遍历安装注册表。[升级服务](../../src/services/installation/upgrade-service.ts) 接收统一的目标版本及宿主列表。服务通过 `HostInstaller` 和 `HostUpgrader` 契约调用适配器，由适配器决定宿主命令、来源和作用域，失败结果按宿主返回。新增宿主时在 `integrations/installation/installers/`、`upgraders/` 实现并注册相应契约，同时提供相应的诊断入口。

| 宿主 | 默认安装位置与状态依据 |
| --- | --- |
| Pi | 工作区 `.pi/settings.json` 登记包来源，用户范围使用 Pi agent 目录。诊断查看 npm 安装清单或设置中登记的本地包目录的清单 |
| dsh | 调用宿主的插件命令，由指定 profile（默认 `pbot`）管理依赖，读取依赖列表或本地包清单核对版本 |
| Claude Code | 通过宿主市场安装到项目，按插件列表中的 ID、作用域和项目路径选择当前安装 |
| Antigravity | 项目持有自包含插件目录 `.agents/plugins/personal-bot/`。用户级安装由 agy 管理。诊断和升级只根据项目插件清单与 agy 用户插件列表判断安装状态。切换作用域前只校验已有的 `.agents/plugins.json` 格式 |
| Codex | 宿主管理市场和缓存。项目安装设置用户默认停用、项目启用。安装器按 TOML 键更新对应配置。诊断和升级优先使用项目显式开关，其次使用用户设置，再参考宿主列表 |
| Qoder CLI | 市场来源和插件按作用域登记。升级按插件 ID 与当前项目选择安装，通过列表回读版本 |

安装可以先于工作区初始化。指定安装目标但找不到宿主命令时报告失败，`install all` 跳过未找到的宿主。升级逐项核对目标版本，再结合 CLI 版本返回总结果。[诊断](../../src/integrations/installation/doctor.ts) 分别检查工作区配置、各宿主 CLI、安装清单和作用域，版本过期、配置或查询出错时以非零状态结束。宿主接入产物的生成见[构建与分发](distribution.md)。
