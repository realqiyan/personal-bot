# 维护脚本

## 构建

| 命令 | 作用 |
| --- | --- |
| `node bump-version.mjs patch` | 同步更新 npm 包、锁文件、各宿主插件清单和启动器的最低 CLI 版本，也支持 `minor`、`major` 和显式版本号 |
| `node bump-version.mjs --check` | 只读检查各宿主发布配置是否与 `package.json` 一致，`--sync` 用当前版本修复差异 |
| `npm run build` | 清理 `dist`，编译测试模块，再执行 `build:lib` |
| `npm run build:lib` | 清理 `lib`，依次执行 `build:dsh` 和 `build:plugins`，生成发布包所需产物 |
| `npm run build:cli` | 清理 `lib`，单独构建 `lib/extension/cli.js` |
| `npm run build:dsh` | 编译 Host，打包所用的 TypeBox 构造函数及许可证，生成 Web 客户端和类型声明 |
| `npm run build:plugins`（`build:claude` 别名） | 构建 npm 和 Antigravity 共用的 CLI、插件运行时、MCP/ACP 入口和后台索引进程 `lib/extension/search-refresh.js`，同步 Git 市场目录，将任务历史提示 `resources/prompts/task-history.md` 等资源复制到自包含的 `lib/antigravity-plugin/` |
| `npm run pack:qoder` | 用 Info-ZIP 将 `plugin/` 中的 Qoder 资产打包为桌面应用可导入的 `lib/personal-bot-qoder.zip` |

构建目录与宿主实际加载的入口见[构建与分发](../docs/architecture/distribution.md)。在仓库根目录执行这些命令。

## 安装本地开发版 CLI

在仓库根目录运行 `npm run dev:install`，再用 `pbot --version` 查看实际安装的开发版。版本号使用打包时的 UTC 时间，精确到秒。例如 `0.4.13-dev.20261201T083045` 表示该包构建于 2026 年 12 月 1 日 UTC 08:30:45。开发包、包内插件和最低 CLI 版本共用这一版本号。普通 `npm pack` 使用仓库的正式版本。

要单独生成 tarball，运行 `npm run pack:dev`，默认输出到当前仓库目录。同一基础版本的开发包按打包时间排序，均低于同号正式版。调试要求同号正式版的宿主启动器时，加载开发包内匹配的插件。例如 Claude 可用 `claude --plugin-dir "$(npm root -g)/personal-bot/plugin"`。

用 `command -v pbot` 确认终端使用脚本输出的路径。使用同一全局 CLI 的宿主在下次启动时会用到开发包。npm 发布同号或更高的正式版后，在目标工作区运行 `pbot update` 即可升级 CLI 和已安装的插件。也可显式指定目标，例如 `pbot update --version 0.4.13`。测试宿主安装和升级时，使用独立的宿主配置和工作区。

- `install pi` 和 `install dsh` 从 npm 安装。Claude、Codex、Qoder 使用宿主市场。Antigravity 使用当前 CLI 包内的 `lib/antigravity-plugin/`。部分宿主在项目级安装时也会移除其他作用域的旧安装或调整用户配置。
- 要用当前开发包更新插件，在目标工作区运行 `pbot update --version "$(pbot --version)"`。要从同一份开发包再次刷新插件，可加 `--force-plugins`。Pi 和 dsh 记录本机 npm 包路径，Antigravity 安装包内插件，Codex 在本次安装中使用本地市场。Claude 和 Qoder 登记本地市场，项目安装将该来源写入个人的 `local` 设置。
- 要把项目插件也切回官方来源，在原工作区用 `claude plugin marketplace add realqiyan/personal-bot --scope local` 和 `qodercli plugin marketplace add realqiyan/personal-bot --scope local` 切回 Git 市场，再用官方 CLI 对需要恢复的宿主运行 `pbot install <宿主>`。用户级市场安装使用 `--scope user`。

## 插件校验与安装包检查

在仓库根运行 `npm pack`，把生成的同一个 tarball 传给三个消费检查脚本。脚本使用独立的工作区和宿主配置。

| 命令 | 检查内容 |
| --- | --- |
| `qodercli plugin validate --strict ./plugin --json` | 校验 Qoder 市场插件、hooks、MCP 与原生技能入口 |
| `agy plugin validate --strict ./lib/antigravity-plugin --json` | 按 Antigravity 原生加载器严格校验 `plugin.json`、`hooks.json`、`mcp_config.json` 与 `skills/` |
| `claude plugin validate --json ./plugin` | 校验 Claude 市场插件的清单、hooks、MCP 与技能 |
| `claude plugin validate --json ./.claude-plugin/marketplace.json` | 校验 Git 市场与 `plugin/` 的原生插件清单 |
| `node scripts/check-consumer.mjs <tarball>` | 独立 CLI、Pi 扩展、内置技能清单、工具与资料初始化（确认不连带安装宿主 SDK） |
| `node scripts/check-dsh-consumer.mjs <tarball>` | dsh 原生插件安装、独立 CLI 与 Host 导入 |
| `node scripts/check-claude-consumer.mjs <tarball>` | 安装实际 tarball 并校验市场插件、技能入口及对应正文，在无 `node_modules` 的解包目录执行 CLI、插件 hooks 和 MCP 工具发现 |

## 本地测试与真实模型验收

在本机 Ollama 启动且已安装 `qwen3-embedding:4b` 时，运行 `npm run test:e2e:search`。独立验收只把临时工作区中的自编样本发给 `127.0.0.1:11434`，使用隔离缓存。测试覆盖文档和对话的共同召回、增量同步、类型切换、时间窗、失效向量与降级，并报告近义词首条命中、无答案查询的返回数和文本量。日常 `npm test` 不依赖嵌入模型。

- `npm test` 运行全量本地测试，覆盖 `PluginHostRegistry` 与 `AcpHarnessRegistry` 动态扩展、隔离无 `node_modules` 的 Claude/Antigravity hooks 与 MCP `worker_*` → ACP v1（含模板与宿主组合、工作区解析、任务配置固定与轮次归属、进程回收、原生恢复与上下文重建、权限与 `elicitation` 交互）真实进程互调，以及 Pi/dsh 的单一 `pbot` 挂载、共享工具发现与权限校验、历史与 E2E 测试。
- 真实模型环境下各宿主的首次上下文、技能选择与跨宿主实测调用（含 `npm run test:e2e:acp`）在明确批准且不含个人凭据的专用环境单独验收。

### Pi 与 Codex 真实委派

分别为 Pi 和 Codex 准备隔离的主目录和可用模型，确认 `pi`、`pi-acp`、`codex` 和 `codex-acp` 位于当前 `PATH`。以下命令只运行这两个宿主。测试会调用模型，并允许助手在临时工作区使用工具。

```sh
npm run build
node --test --test-concurrency=1 --test-name-pattern='^real ACP E2E: (pi|codex) ' tests/e2e/acp-defaults.e2e.mjs tests/e2e/acp-followups.e2e.mjs
```

`acp-defaults` 校验随机输入、文件交付和可核实的模型配置。后端未公开思考等级时，额外探测配置清单核对。单独运行 `npm run test:e2e:acp` 会执行该文件中的全部宿主。额外的 `acp-followups` 通过仓库 stdio 服务使用 `@host` 派发，等进程回收后追问，以随机校验码核实会话延续，同时核实历史结果和任务配置的一致性。

可用 `PBOT_ACP_E2E_OUTPUT_DIR` 指定验收输出目录，用 `PBOT_ACP_E2E_PI_COMMAND` 和 `PBOT_ACP_E2E_CODEX_COMMAND` 指定 ACP 程序。原生 CLI 路径分别由 `PI_ACP_PI_COMMAND`、`CODEX_PATH` 控制。
