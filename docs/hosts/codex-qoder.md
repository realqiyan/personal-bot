# Codex 与 Qoder

两个原生插件与 npm 包使用同一发布版本。启动器优先使用本机同版或更新的 `pbot`，缺少兼容版本时通过 `npx` 运行。下面的安装流程适用于 Linux 和 macOS 上的最新版 Node.js、npm 和宿主 CLI。

## 安装 Codex 插件

在目标工作区运行 `pbot install codex`。安装器登记市场与插件缓存后，会将 `~/.codex/config.toml` 中的全局启用设为 `false`，并在当前项目的 `.codex/config.toml` 中写入 `enabled = true`（便于 Git 管理）。

安装后，确认目标项目在 Codex 中为 trusted，并在 `/hooks` 中检查并信任 Personal Bot 的 `SessionStart`、`UserPromptSubmit` 和 `Stop` 命令。更新后若 hook 定义变化，需要重新检查。[Codex 插件 hook 说明](https://developers.openai.com/plugins/build/plugins)

```sh
pbot upgrade --hosts codex
```

本地开发可先用 `codex plugin marketplace add <本地仓库绝对路径>` 登记本地市场。`pbot install codex` 和 `pbot upgrade --hosts codex` 都沿用已登记的市场来源并保持项目级启用。

从旧本地市场 `pbot-local` 重新安装时，依次卸载旧插件、注销旧市场，再安装当前插件。旧市场目录已经删除时也可以执行这组命令。

```sh
codex plugin remove personal-bot@pbot-local
codex plugin marketplace remove pbot-local
pbot install codex
```

## 安装 Qoder 插件

在目标工作区默认安装到 `project` 作用域（写入 `.qoder/settings.json`，并在安装或更新前卸载其他作用域的旧安装）：

```sh
pbot install qoder
pbot update --hosts qoder
```

首次安装会在 `project` 作用域登记 Git 仓库 `realqiyan/personal-bot` 并安装 `personal-bot@personal-bot`。`pbot update --hosts qoder` 将全局 CLI 和 Qoder 市场插件更新到同一版本。可用 `qodercli plugin list --json` 查看插件来源和钩子。[Qoder CLI 插件参考](https://docs.qoder.com/cli/plugins-reference)

也可以用 Qoder 原生命令完成同一项市场安装：

```sh
qodercli plugin marketplace add realqiyan/personal-bot --scope project
qodercli plugin install personal-bot@personal-bot --scope project
```

从按目录安装的插件切换时，在原工作区用 `qodercli plugin list --json` 核对旧插件 ID 和作用域，执行 `qodercli plugin uninstall <旧插件ID> --scope <原作用域> --keep-data` 后运行 `pbot install qoder`。

本地开发可将第一条命令中的仓库名替换为干净检出的仓库根目录绝对路径。市场仍从 `plugin/` 安装同一个插件 ID。

### Qoder 桌面应用与 IDE

在本仓库运行 `npm run pack:qoder`（需要 `zip`），然后在 Qoder 的「扩展 → 插件 → 添加插件 → 导入插件」选择 `lib/personal-bot-qoder.zip`。Qoder IDE 的「设置 → 插件 → 导入」选择 **Project** 作用域并导入本仓库的 `plugin` 目录。若在桌面应用 UI 中添加用户级 `pbot mcp`，仅在宿主经环境变量或 MCP `roots/list` 绑定唯一已启用根目录时暴露工具，否则返回空工具列表。

## 工作区与工具

在目标工作区根目录执行：

```sh
pbot init
pbot status
```

两个宿主共用一份 `.pbot/config.json`，同一目录初始化一次即可。Codex hook 使用事件的 `cwd`，插件 MCP 使用 Codex 会话的工作目录。Qoder 的 hook 与管理命令共用 `QODER_PROJECT_DIR`，缺失时依次使用 `PBOT_WORKSPACE_ROOT` 与工作目录；Qoder CLI（`QODER_CLI=1`）的插件 MCP 在 `QODER_PROJECT_DIR` 和 `PBOT_WORKSPACE_ROOT` 缺失时绑定会话工作目录，Qoder 桌面应用与 IDE 则依赖 MCP `roots/list`（不回退工作目录）。

主会话在 `SessionStart`（包括新建、恢复与压缩）按配置加载协调者上下文，以及 `.pbot/skills/` 和内置专业技能的索引。Codex 的技能选择器和 Qoder 的 `qodercli skills list` 均列出 `personal-bot:design-discussion`、`personal-bot:project-maintenance`、`personal-bot:tool-connections` 和 `personal-bot:workspace-maintenance`。入口从当前会话的索引读取同名方法。在已有会话中执行 `init`、升级插件或修改角色文件后，新开或恢复会话即可加载。

启用搜索后，启动时会提示尚未迁移的旧版 `.pbot/history/raw/` 归档。可在工作区执行 `pbot message migrate --dry-run` 预览迁移，并用 `pbot message migrate` 执行。`UserPromptSubmit` 和 `Stop` 记录主会话问答到 `.pbot/messages/<yyyy>/<mm>/<宿主>-<dd>-<sessionId>.yaml`（YAML 格式）。Codex 按会话和回合 ID 关联追加输入及回复。消息记录的来源分别为 `codex` 和 `qoder`。通过 MCP 工具 `workspace_search` 统一分组检索工作区文档与消息归档，并可用 `workspace_thread` 按真实分支回读历史对话。

宿主原生发现根 `AGENTS.md` 与 `.agents/skills/`。包内方法按 `features.skills` 提供。

插件清单通过 `mcp/codex.json` 或 `mcp/qoder.json` 启动 `pbot mcp`。用 `worker_list` 查成员、后端和任务，`worker_send` 可指定模板、后端或两者派发，或凭 `taskId` 追问。`@host` 使用当前宿主类型。把返回的 `{taskId, turn}` 传给 `worker_result` 收取该轮报告。原生子代理由宿主管理。[派发与收取](../guides/cross-harness-workers.md#派发排队和收取)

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

将示例变量名替换为工作区实际引用的名称，值留在宿主环境中。重启 Codex 后，可用 `codex mcp list --json` 核对 `pbot.transport.env_vars`，并用 `shared_tool_discover` 指定服务名验证连接。同一环境也供 ACP worker 解析共享 MCP 配置。详见 [Codex MCP 配置](https://developers.openai.com/codex/mcp)。
