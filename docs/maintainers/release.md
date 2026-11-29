# npm 发布与验收

发布配置以 `package.json` 为准：包名 `personal-bot`，registry 为 npmjs，稳定版本使用 `latest`。发布包包含 Pi 扩展源码、共享资源、独立 CLI（`install` / `upgrade` / `mcp` / `history`）、dsh Host/Web、Claude 插件、自包含 `lib/antigravity-plugin/` 以及独立打包的 `lib/extension/{mcp,acp-worker}.js`。

## 首次配置

| 位置 | 配置 |
| --- | --- |
| npm | 确认包名与发布账号权限 |
| GitHub Environment | 创建 `npm`，配置审核人，部署来源限制为 `v*` tag |
| GitHub ruleset | 限制发布 tag 的创建、修改和删除 |
| npm Trusted Publisher | 绑定 GitHub owner/repository、`publish.yml` 与 Environment `npm`（OIDC，无需保存 `NPM_TOKEN`） |

## 准备候选包

在 Linux 或 macOS 上使用最新版 Node.js、npm 和宿主 CLI。用 `patch`、`minor`、`major` 或稳定版本号更新 npm 包和锁文件。Git 插件有独立版本。变更插件清单、启动器、hooks 或技能时，在升版后运行 `node bump-version.mjs --plugin`。插件需要新的 CLI 能力时，同时更新 `config.pluginMinCliVersion`。`--check` 核对配置，`--sync` 按当前配置重新生成。

```bash
npm ci --ignore-scripts
node bump-version.mjs patch
node bump-version.mjs --check
npm run check
npm test
agy plugin validate --strict ./lib/antigravity-plugin --json
claude plugin validate --json ./plugin
claude plugin validate --json ./.claude-plugin/marketplace.json
qodercli plugin validate --strict ./plugin --json
git diff --check
npm pack --dry-run
npm pack
```

构建后将 `plugin/` 和仓库根目录的宿主清单一起提交，三个 Git 市场直接读取这些文件。用同一个 tarball 运行 Pi、dsh 和 Claude 消费检查。[维护脚本](../../scripts/README.md)

Git 市场随默认分支生效。发布插件前，确认 npm 已提供满足 `config.pluginMinCliVersion` 的运行时，供缺少兼容本机 CLI 的用户启动插件。

## 发布流程

### GitHub OIDC 发布（推荐）

推送到默认分支并通过 CI 后打 tag 触发 [publish.yml](../../.github/workflows/publish.yml)：

```bash
VERSION=$(node -p "require('./package.json').version")
git tag "v$VERSION"
git push origin "v$VERSION"
```

### 本机发布

```bash
npm whoami --registry=https://registry.npmjs.org
VERSION=$(node -p "require('./package.json').version")
npm publish "./personal-bot-$VERSION.tgz" --ignore-scripts --access public --tag latest --registry=https://registry.npmjs.org
```

## 发布后验收

1. 核对公开版本：`npm view personal-bot dist-tags --json --registry=https://registry.npmjs.org`。
2. Pi 消费检查：`node scripts/check-consumer.mjs npm:personal-bot@latest`。
3. dsh：在独立 profile 安装 `personal-bot@latest`，核对 `/pbot status`、Web 工作区/历史页与 `mcp__pbot__worker_*`。
4. Claude Code：通过 `/plugin install personal-bot --marketplace realqiyan/personal-bot` 安装，核对版本、`/personal-bot:pbot status` 与 `worker_*` MCP。
5. Antigravity：通过 `npx personal-bot@latest install antigravity` 安装，核对 `/pbot status` 与 `worker_*` MCP。
6. 真实模型环境下各宿主首轮上下文、技能选择与跨 Harness 实测调用（含 `npm run test:e2e:acp`）在独立批准环境单独验收。
