# 维护脚本

## 构建

| 命令 | 作用 |
| --- | --- |
| `node bump-version.mjs patch` | 更新 npm 包版本和锁文件 |
| `node bump-version.mjs --plugin` | 将 Git 插件版本升至当前包版本，并同步三个宿主的清单和启动器 |
| `node bump-version.mjs --check` | 只读检查各宿主发布配置是否与 `package.json` 一致，`--sync` 用当前版本修复差异 |
| `npm run build` | 清理 `dist`，编译测试模块，再执行 `build:lib` |
| `npm run build:lib` | 清理 `lib`，依次执行 `build:dsh` 和 `build:plugins`，生成发布包所需产物 |
| `npm run build:cli` | 清理 `lib`，单独构建 `lib/extension/cli.js` |
| `npm run build:dsh` | 编译 Host，打包所用的 TypeBox 构造函数及许可证，生成 Web 客户端和类型声明 |
| `npm run build:plugins`（`build:claude` 别名） | 构建 npm 和 Antigravity 共用的 CLI、插件运行时及 MCP/ACP 入口，同步 Git 市场目录，生成自包含的 `lib/antigravity-plugin/` |
| `npm run pack:qoder` | 用 Info-ZIP 将 `plugin/` 中的 Qoder 资产打包为桌面应用可导入的 `lib/personal-bot-qoder.zip` |

完整构建与 `prepack` 共用 `build:lib`。宿主 SDK 保持 optional peer，Pi 直接加载 `src`。在 Linux 或 macOS 上使用最新版 Node.js 和宿主 CLI。

## 插件校验与安装包检查

先 `npm pack`，使用生成的实际 tarball 检查交付路径；开发用 `npm-shrinkwrap.json` 不进入发布包。

| 命令 | 检查内容 |
| --- | --- |
| `qodercli plugin validate --strict ./plugin --json` | 校验 Qoder 市场插件、hooks、MCP 与管理技能 |
| `agy plugin validate --strict ./lib/antigravity-plugin --json` | 按 Antigravity 原生加载器严格校验 `plugin.json`、`hooks.json`、`mcp_config.json` 与 `skills/` |
| `claude plugin validate --json ./plugin` | 校验 Claude 市场插件的清单、hooks、MCP 与技能 |
| `claude plugin validate --json ./.claude-plugin/marketplace.json` | 校验 Git 市场与 `plugin/` 的原生插件清单 |
| `node scripts/check-consumer.mjs <tarball>` | 独立 CLI、Pi 扩展、技能、工具与资料初始化（确认不连带安装宿主 SDK） |
| `node scripts/check-dsh-consumer.mjs <tarball>` | dsh 原生插件安装、独立 CLI 与 Host 导入 |
| `node scripts/check-claude-consumer.mjs <tarball>` | 安装实际 tarball 并校验市场插件，在无 `node_modules` 的解包目录执行 CLI、插件 hooks 和 MCP 工具发现 |

## 本地测试与真实模型验收

- `npm test` 运行全量本地测试，覆盖 `PluginHostRegistry` 与 `AcpHarnessRegistry` 动态扩展、隔离无 `node_modules` 的 Claude/Antigravity hooks 与 MCP `worker_*` → ACP v1（含权限与 `elicitation` 交互）真实进程互调，以及 Pi/dsh 原生 MCP 挂载、历史与 E2E 测试。
- 真实模型环境下各宿主的首次上下文、技能选择与跨宿主实测调用（含 `npm run test:e2e:acp`）在明确批准且不含个人凭据的专用环境单独验收。
