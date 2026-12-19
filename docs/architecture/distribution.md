# 构建与分发

本模块把源码和资源制成宿主可加载的入口。发布版本和 npm 文件清单由 [package.json](../../package.json) 管理。工作区中的安装来源、作用域和版本诊断见 [CLI 与安装管理](cli.md)。

## 从入口到产物

| 消费方 | 安装的内容 | 实际加载入口 |
| --- | --- | --- |
| 终端或通用 MCP 客户端 | npm 包中的 CLI、MCP 和 ACP 运行时 | `bin/pbot.mjs` 导入 `lib/extension/cli.js`。`pbot mcp` 启动 `lib/extension/mcp.js`，worker 由独立的 `lib/extension/acp-worker.js` 执行 |
| Pi | npm 包的 TypeScript 源码与资源 | Pi 读取清单的 `pi.extensions` 并加载 `src/pbot.ts` |
| dsh | npm 包的 Host、Web 客户端、类型声明及 Cordis patch | 根导出和 `./dsh` 指向 `lib/dsh.js`，`./client` 指向 `lib/client.js` |
| Claude Code、Codex、Qoder CLI | Git 市场清单指向受版本控制的 `plugin/`。npm 包也携带市场与对应的宿主清单 | 宿主读取各自的 hook、技能及 MCP 声明，市场插件通过启动器调用兼容的 CLI。直接加载 npm 包根的 Claude 插件时，MCP 使用包内入口 |
| Antigravity | 自包含的 `lib/antigravity-plugin/` | hook 调用插件内的 `lib/plugin.js antigravity hook`，MCP 使用插件内的 `lib/extension/mcp.js` |
| Qoder 桌面 | `pack:qoder` 从 `plugin/` 生成独立 ZIP | 导入后从归档根读取 Qoder 清单、hooks、技能、MCP 配置及其启动器 |

`npm run build` 先为测试编译 `dist/`，再调用 `build:lib` 生成发布文件。`prepack` 先检查版本、类型与依赖边界，再执行相同的 `build:lib`。发布构建清理 `lib/`，先生成 dsh 产物，再编译插件运行时、打包协议进程并组装各宿主插件。单项构建命令见[维护脚本](../../scripts/README.md)。

## 依赖与资源归属

宿主提供自己的 SDK。npm 清单将宿主依赖声明为可选 peer。dsh 构建将所需的 TypeBox 构造函数与许可证放在包内。MCP 传输使用 Node 内置模块，ACP worker 的独立 bundle 包含 ACP SDK。npm 包与 Antigravity 插件还包含自包含的 `lib/extension/search-refresh.js`，用于会话启动时后台更新语义索引。插件技能元数据解析器及其 YAML 库打包到插件运行时，缓存目录中的 hook 可直接解析工作区技能；包内同时附带该库的许可证。

`resources/skills/` 保存方法正文。`build:plugins` 使用同一份元数据和入口模板生成 `plugin/skills/`，再将原生入口、方法正文以及所需提示和角色复制到 Antigravity 插件。Git 市场消费已提交的 `plugin/`。更新资源和生成器时同步提交受影响的市场文件。宿主加载索引与选择方法的规则见[模型上下文](model-context.md)。

## 版本与启动器

`bump-version.mjs` 从包清单同步版本、锁文件、宿主清单、`plugin/min-cli-version` 及 Codex/Qoder MCP 环境中的最低版本。Claude 市场插件从安装目录读取最低版本。Codex 与 Qoder 的 MCP 配置嵌入相同的 shell 启动逻辑。启动器先以 `pbot --at-least` 探测当前 PATH，版本满足要求就执行该 CLI，否则通过 npx 查找满足范围的包并再次检查版本。

正式 tarball 保留仓库版本。`pack:dev` 在临时目录中为开发包生成 `<仓库版本>-dev.YYYYMMDDTHHmmss`，时间取打包时的 UTC。CLI、插件清单、最低 CLI 版本和 tarball 文件名使用同一版本。`dev:install` 安装本次打包返回的文件，并核对已安装 CLI 的版本。Qoder ZIP 按需独立生成。CI 使用同一候选 tarball 验证各宿主，发布任务消费已验证的归档。[发布与验收](../maintainers/release.md)
