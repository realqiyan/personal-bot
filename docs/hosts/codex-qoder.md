# Codex 与 Qoder

两个原生插件共用 npm 包提供的 `pbot` 命令。启动器优先使用满足 `pluginMinCliVersion` 的本机 CLI，缺少兼容版本时通过 `npx` 运行符合该要求的 npm 包。下面的安装流程适用于 Linux 和 macOS 上的最新版 Node.js、npm 和宿主 CLI。

## 安装 Codex 插件

在目标工作区运行以下命令。也可以运行 `pbot install codex` 完成注册和安装。

```sh
codex plugin marketplace add realqiyan/personal-bot
codex plugin add personal-bot@personal-bot
```

市场从仓库的 `plugin/` 加载插件。管理技能只接受显式调用。安装后，在 Codex 的 `/hooks` 中检查并信任 Personal Bot 的 `SessionStart`、`UserPromptSubmit` 和 `Stop` 命令。更新后若 hook 定义变化，需要重新检查。[Codex 插件 hook 说明](https://developers.openai.com/plugins/build/plugins)

```sh
codex plugin marketplace upgrade personal-bot
```

本地开发可把安装命令中的 GitHub 仓库名换成仓库根目录的绝对路径。`pbot install codex` 和 `pbot upgrade --hosts codex` 都使用已登记的市场来源。

从旧本地市场 `pbot-local` 重新安装时，依次卸载旧插件、注销旧市场，再安装当前插件。旧市场目录已经删除时也可以执行这组命令。

```sh
codex plugin remove personal-bot@pbot-local
codex plugin marketplace remove pbot-local
pbot install codex
```

## 安装 Qoder 插件

默认安装到用户级（在任意目录执行）：

```sh
pbot install qoder
pbot update --hosts qoder
```

首次安装会登记 Git 仓库 `realqiyan/personal-bot` 的市场，并以 `user` 作用域安装 `personal-bot@personal-bot`。日常升级只需更新本机全局 `pbot` CLI；如需刷新薄壳，执行 `pbot update --hosts qoder --force-plugins`。可用 `qodercli plugin list --json` 查看插件来源、技能和钩子。[Qoder CLI 插件参考](https://docs.qoder.com/cli/plugins-reference)

也可以用 Qoder 原生命令完成同一项市场安装：

```sh
qodercli plugin marketplace add realqiyan/personal-bot --scope user
qodercli plugin install personal-bot@personal-bot --scope user
```

从按目录安装的插件切换时，在原工作区用 `qodercli plugin list --json` 核对旧插件 ID 和作用域，执行 `qodercli plugin uninstall <旧插件ID> --scope <原作用域> --keep-data` 后运行 `pbot install qoder`。

本地开发可将第一条命令中的仓库名替换为干净检出的仓库根目录绝对路径。市场仍从 `plugin/` 安装同一个插件 ID。

### Qoder 桌面应用与 IDE

在本仓库运行 `npm run pack:qoder`（需要 `zip`），然后在 Qoder 的「扩展 → 插件 → 添加插件 → 导入插件」选择 `lib/personal-bot-qoder.zip`。Qoder IDE 的「设置 → 插件 → 导入」支持直接选择本仓库的 `plugin` 目录。两种方式使用与 CLI 市场相同的技能、钩子和 MCP 配置。公开市场通过 Qoder 发布中心提交 ZIP 并审核。[桌面导入](https://docs.qoder.com/zh/qoder/plugins) · [IDE 导入](https://docs.qoder.com/zh/extensions/plugins) · [插件发布](https://docs.qoder.com/developers/publishing/overview)

## 工作区与工具

在目标工作区根目录执行下列命令，或在宿主中调用插件的 `pbot` 管理技能，传入 `init`、`status` 或 `history` 子命令。

```sh
pbot plugin codex init
pbot plugin codex status
# Qoder CLI
pbot plugin qoder init
pbot plugin qoder status
```

两个宿主共用一份 `.pbot/config.json`，同一目录初始化一次即可。Codex hook 使用事件的 `cwd`，插件 MCP 使用 Codex 会话的工作目录。Qoder 的 hook、管理命令和 MCP 共用 `QODER_PROJECT_DIR`，缺失时依次使用 `PBOT_WORKSPACE_ROOT` 与工作目录。

新主会话在 `SessionStart` 按配置加载协调者上下文和包内方法技能索引。在已有会话中执行 `init` 或修改角色文件后，新开会话即可加载。

启用历史后，启动时还会提示旧布局或待更新的摘要。可在工作区执行 `pbot history migrate --dry-run` 预览迁移，或用 `pbot history summary` 生成摘要。`UserPromptSubmit` 和 `Stop` 记录主会话问答。Codex 按会话和回合 ID 关联追加输入及回复。原始记录的来源分别为 `codex` 和 `qoder`。

宿主原生发现根 `AGENTS.md` 与 `.agents/skills/`。包内方法按 `features.skills` 提供，管理技能可由用户显式调用。

插件清单通过 `mcp/codex.json` 或 `mcp/qoder.json` 启动 `pbot mcp`。在启用的工作区可通过 `worker_discover` 查询后端、使用 `worker_create` 指定目标，并通过 `worker_request` 派发任务。调用时使用上下文给出的 `workspaceRoot` 作为 `workspace`。原生子代理由宿主管理。

作为 ACP 目标使用时，`codex` 需要单独安装 `@agentclientprotocol/codex-acp`，`qoder` 使用 `qodercli --acp`（也接受 `qodercli` 和 `qoder-cli` 后端别名）。模型调用沿用目标程序的登录配置。安装原生宿主插件和配置 ACP 后端可以分别进行。

## Codex 转发工作区 MCP 所需的环境变量

如果 `.pbot/mcp.json` 使用 `${INTERNAL_MCP_TOKEN}` 等变量，先在启动 Codex 的环境中设置值，再在 Codex 的用户配置或受信任项目的 `.codex/config.toml` 中按名称转发。以下同名服务配置覆盖插件的默认启动配置。

```toml
[mcp_servers.pbot]
command = "pbot"
args = ["mcp"]
env = { PBOT_HOST = "codex" }
env_vars = ["INTERNAL_MCP_TOKEN"]
```

将示例变量名替换为工作区实际引用的名称，值留在宿主环境中。重启 Codex 后，可用 `codex mcp list --json` 核对 `pbot.transport.env_vars`，并用 `workspace_mcp_discover` 指定服务名验证连接。同一环境也供 ACP worker 解析共享 MCP 配置。详见 [Codex MCP 配置](https://developers.openai.com/codex/mcp)。
