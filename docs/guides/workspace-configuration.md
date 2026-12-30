# 工作区配置

Pi、dsh、Claude Code、Antigravity、Codex、Qoder CLI 和独立 MCP 服务读取已绑定根目录的 `.pbot/config.json`。父目录中的配置只对绑定到该父目录的会话生效。工作区可分别启用提示词、技能、MCP、消息归档、搜索和 worker 委派。[工作区与模型上下文设计](../architecture/model-context.md)

使用内置通用助手无需创建文件。常用的后端、工作区和模型设置可写入 `.pbot/worker/templates.json`。[配置和选用 worker 模板](cross-harness-workers.md#自定义-worker-模板)

## 初始化与状态

| 宿主 | 初始化 | 状态 |
| --- | --- | --- |
| 所有宿主 / 终端 | `pbot init [--workspace <目录>]` | `pbot status [--workspace <目录>]` |
| Pi | `/pbot init`（或 `pbot init`） | `/pbot status`（或 `pbot status`） |
| dsh | `/pbot init` 或 Web 工作区页按钮 | `/pbot status` 或 Web 工作区页 |
| Claude Code / Antigravity / Codex / Qoder | `pbot init` | `pbot status` |

`init` 补建资料目录（`areas/`、`projects/`、`knowledge/`、`tools/`、`scratch/`、`agents/`）。工作区根目录缺少 `AGENTS.md` 时，用导航模板创建。已有的 `AGENTS.md`、`CLAUDE.md` 和工作区资料原样保留。

初始化在 `.pbot/config.json` 中将 `enabled` 设为 `true`，补齐 `features`（`prompts`、`skills`、`mcp`、`messages` 默认 `true`；`workers` 与 `search` 省略时同样默认为 `true`）。已有设置和其他配置字段原样保留。配置文件损坏时，初始化会报错。

## 维护工作区上下文

在工作区根目录的 `AGENTS.md` 中登记项目入口。如果已有条目保存在 `.pbot/AGENTS.md`，可将需要的条目合入根文件，并将链接改为相对工作区根目录的路径。

主会话的职责写在 `agents/coordinator.md`，worker 的职责写在其执行目录的 `agents/general-purpose.md`。开启 `features.prompts` 后，宿主将职责补充与包内角色和工作区约定一起加载。

将受管技能放在 `.pbot/skills/<技能名>/SKILL.md`，在文件开头写入 YAML 元数据，随后编写技能正文。例如：

```markdown
---
name: report-review
description: 核对月报中的统计口径、单位和来源。
---

按项目口径逐项核对报告数据，记录差异。
```

开启 `features.skills` 后，Pi/dsh 注册技能，插件宿主提供包含名称、说明和正文路径的索引。宿主原生发现的 `.agents/skills/` 归工作区自行维护。各宿主的具体加载时机见[模型上下文](../architecture/model-context.md)。

## 安装与统一升级多宿主插件

在目标工作区执行以下命令。也可用 `--workspace <目录>` 指定根目录。安装后用 `pbot doctor` 查看当前作用域、宿主插件版本和 CLI 版本。

```bash
pbot install <pi|dsh|claude|antigravity|codex|qoder|all> [--workspace <目录>] [--scope <project|local|user>] [--dsh-profile <名称>] [--json]
pbot upgrade [--workspace <目录>] [--hosts <h1,h2>] [--scope <project|local|user>] [--dsh-profile <名称>] [--force-plugins] [--json]
# 等价别名
pbot update [--workspace <目录>]
```

- 支持项目作用域的宿主默认安装与升级到 `project` 作用域（便于 Git 管理），并在安装或更新前自动卸载其他作用域的旧安装：
  - **Claude Code**：`.claude/settings.json`（`--scope project`）；
  - **Qoder CLI**：`.qoder/settings.json`（`--scope project`）；
  - **Codex**：在用户配置中关闭默认启用，在项目 `.codex/config.toml` 中启用。若用户级插件已启用而项目显式关闭，普通升级会跳过该项目。要重新启用，可显式指定 `--scope project` 或 `--scope user`。
  - **Antigravity**：插件安装到项目 `.agents/plugins/personal-bot/`，同时卸载用户级插件；
  - **Pi**：项目级安装到 `.pi/settings.json`（`--local`）并移除用户级旧包；
  - **dsh**：按 `--dsh-profile` 安装到指定 profile（默认 `pbot`），运行时按工作区目录动态启停。
- `pbot update` 仅支持单向升级，默认查询 npm 最新稳定版。例如，发布 `0.4.13` 后，`0.4.13-dev.20261201T083045` 会升级到 `0.4.13`。开发版领先于 npm 稳定版或无法查询 npm 时，使用本机开发包。`--force-plugins` 可刷新已达目标版本的市场插件和本地开发插件。
- 更新后回读实际安装版本。市场返回其他版本、已安装版本高于目标或选定的 npm 版本无法安装时，命令以非零状态报告结果。项目依赖和 `npm link` 的 CLI 保留原有来源。Pi 的本地目录扩展由该目录的维护者更新。[命令与版本选择](../architecture/cli.md)

## 启用、模块开关（`features`）与停用规则

```json
{
  "enabled": true,
  "features": {
    "prompts": true,
    "skills": true,
    "mcp": true,
    "messages": true,
    "workers": true
  }
}
```

| 配置状态 | 行为 |
| --- | --- |
| `enabled: true` | 启用工作区，各模块开关省略时默认为 `true` |
| `features.prompts: false` | 关闭工作区提示词与角色上下文注入 |
| `features.skills: false` | 关闭 Personal Bot 的工作区与内置方法索引及 Pi/dsh 技能注册。插件宿主仍可显示原生入口 |
| `features.mcp: false` | 关闭主会话和受派助手的共享工具发现与调用。搜索和委派由各自的开关控制 |
| `features.workers: false` | 关闭跨宿主委派工具、聊天命令执行和角色中的成员模板 |
| `features.messages: false` | 停止自动归档新消息。已有对话仍可检索、回读和建库 |
| `features.search: false` | 关闭搜索、回读、手动建库和启动刷新，保留消息采集、状态查询、索引清理和迁移 |
| 文件不存在、缺少 `enabled` 或 `enabled: false` | 工作区保持停用。CLI 可查询状态和初始化。已安装的插件可显示技能入口，新会话的 Personal Bot 方法索引为空 |
| JSON 损坏、字段类型错误或不可读 | 保持未启用并报告具体错误，修复后重新启用 |

仅使用委派时，将 `prompts`、`skills`、`mcp`、`messages`、`search` 设为 `false` 并保留 `workers` 的默认值。为兼容严格校验开关的旧客户端，`init` 仅在配置中已有 `workers` 时写回此项。显式使用新开关的工作区需要支持它的客户端。

已绑定宿主的 MCP 调用受主工作区与目标工作区的开关共同约束。委派到普通目录时使用主工作区的设置。独立 MCP 可通过 `workspace` 指定工作区。

## 统一工作区 MCP 配置（`.pbot/mcp.json`）

在工作区根目录 `.pbot/mcp.json` 中统一注册跨宿主共享的 stdio 或 Streamable HTTP MCP 服务（不保存明文凭据，支持 `${ENV_VAR}` 运行时展开，保留名 `pbot` 不可占用）：

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "cwd": ".",
      "description": "工作区文件访问",
      "workerTools": ["list_directory", "read_text_file"]
    },
    "internal-api": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${INTERNAL_MCP_TOKEN}" },
      "timeout": 60
    }
  }
}
```

`pbot mcp list` 读取配置。`add` 与 `remove` 使用短时目录锁 `.pbot/mcp.json.lock` 串行更新服务项。若进程异常退出并遗留锁，先确认操作该文件的命令都已结束，再用 `rmdir .pbot/mcp.json.lock` 清理空锁目录。

启用 `features.mcp` 后，各宿主通过 `pbot` 的 `shared_tool_discover` 和 `shared_tool_call` 访问共享服务。服务在选定后才连接，已知参数时可以直接调用。[发现、分页和调用示例](capabilities.md#工作区共享-mcp-工具)

每项服务可用 `workerTools` 限定受派助手的权限。省略时允许该服务的全部工具，空数组仅允许主会话使用该服务。数组中的名称要与下游工具原名精确匹配。上例允许受派助手列目录和读文本。主会话仍可使用该服务的其他工具。`pbot mcp add` 替换同名服务时保留现有白名单，调整或取消限制请直接编辑该字段。此限制适用于 `pbot` 的共享工具调用，宿主上的其他执行权限由宿主和服务端管理。

stdio 子进程继承路径、用户目录、语言和临时目录等基础环境。工具需要的其他变量请在该服务的 `env` 中明确转发。例如 `"env": {"API_KEY": "${INTERNAL_MCP_TOKEN}"}` 会把宿主变量的值传给这个进程的 `API_KEY`。HTTP 服务使用各自的 `headers`。

服务清单和白名单在下一次发现或调用时生效。引入新的环境变量时，确保启动宿主的环境已包含该变量，重新加载挂载。Pi 可执行 `/reload`，dsh 可打开新会话，Codex 还需[按名称转发变量](../hosts/codex-qoder.md#codex-转发工作区-mcp-所需的环境变量)。首次给受派助手启用共享服务时，新建或恢复助手会话。

## Worker 默认设置

`.pbot/config.json` 中的 `features.workers` 控制是否允许委派。顶层 `workers` 为新任务提供默认值，两者可以分别设置。下面的配置让没有指定后端的模板优先使用 Pi。

```json
{
  "enabled": true,
  "workers": {
    "defaultBackend": "pi"
  }
}
```

| 可选字段 | 含义 |
| --- | --- |
| `defaultBackend` | ACP 后端 ID 或 `@host`。省略时采用 `@host`，即当前宿主类型 |
| `defaultModel` | 模型 ID、名称或 `provider/model` |
| `defaultThinking` | 目标模型支持的思考等级 |
| `defaultContextWindow` | 后端支持的窗口大小，单位为 token，取正整数 |

新建任务时，显式传入的 `backend` 和 `workspace` 优先于模板的对应设置。模型、思考等级和上下文窗口优先使用模板设置，未指定的字段依次使用工作区默认值和宿主设置。工作区有独立配置时，使用该目录的默认值、ACP 命令和权限。普通目录沿用当前会话允许使用的启动配置。修改默认值只影响新任务。[派发和追问](cross-harness-workers.md#选择工作区和模型)

## ACP Harness 配置（`acp`）

通常只需把 ACP 程序和目标 CLI 加入启动宿主的 `PATH`。工作区可省略 `acp`。需要指定程序、环境变量或权限时按后端配置。自定义后端的键名须匹配 `^[a-z0-9][a-z0-9-]{0,63}$`。

```json
{
  "enabled": true,
  "acp": {
    "codex": { "permission": "ask" },
    "my-harness": {
      "command": "/absolute/path/to/my-acp",
      "args": ["--stdio"],
      "env": { "MY_HARNESS_MODE": "headless" },
      "permission": "ask"
    }
  }
}
```

- 自定义目标需提供非空 `command`（以及可选字符串数组 `args`，省略时为 `[]`）；已注册内置目标若只需调整 `env` 或 `permission`，可省略 `command` 和 `args` 以沿用默认启动命令。
- `permission` 可选值为 `"ask"`（默认）、`"allow"`、`"deny"`：未配置或为 `"ask"` 时保持目标 Harness 自身默认权限策略，遇到 `session/request_permission` 时转发给主会话确认；`"allow"` 自动放行；`"deny"` 自动拒绝。
- 命令直接执行，参数中的相对路径从任务的 `workspace` 解析。凭据与模型认证由目标宿主自行管理。
- 新建任务时固定可执行路径、参数和权限策略。修改配置后，`worker_list` 和新任务按当前工作区设置解析目标。追问已有任务时复用原来的启动设置。

### 选择目标 CLI

`command` 指定提供 ACP 服务的程序。dsh、Antigravity 和 Qoder CLI 自身提供 ACP 服务。下列适配器还需要启动一个 CLI。

| 后端 | ACP 程序 | 查找的 CLI | 可选的路径变量 | 找不到 CLI 时 |
| --- | --- | --- | --- | --- |
| `codex` | `codex-acp` | `codex` | `CODEX_PATH` | 使用适配器自带的 Codex |
| `claude` | `claude-agent-acp` | `claude` | `CLAUDE_CODE_EXECUTABLE` | 使用 Claude Agent SDK 自带的 Claude Code |
| `pi` | `pi-acp` | `pi` | `PI_ACP_PI_COMMAND` | 报告缺少 Pi |

pbot 先读取 `acp.<后端>.env` 中的路径变量，再读取宿主环境中的同名变量。两处都省略时，按 `PATH` 顺序选择第一个可执行文件。默认继承宿主的 `PATH`，可在后端的 `env` 中覆盖。CLI 相对路径和 `PATH` 中的相对目录均以提供配置的工作区根目录为准。只有自动查找未命中时才使用自带版本。显式指定的文件不可执行、CLI 启动失败、认证或模型配置出错时，pbot 直接报告错误。

模型探测与新建 worker 使用相同规则。恢复 worker 时优先复用已保存的 CLI 路径。更换 CLI 后可[查询来源和版本](cross-harness-workers.md#检查实际使用的-cli)，再新建 worker。

## 工作区搜索配置（`search`）

在终端运行 `pbot search setup` 预览设置，或在 Pi、dsh 聊天框输入 `/pbot search setup`。在终端加 `--apply` 后，CLI 试连并仅更新当前工作区的 `search` 字段。省略 `search` 即可使用本地词法检索和分支回读。[启用步骤与索引管理](messages.md#可选语义检索)

### 选择文档范围与类型

`search.extensions`、`search.include` 和 `search.exclude` 同时控制文档浏览、关键词搜索和语义索引。修改后新范围立即用于查询，下次刷新同步索引。`pbot search setup --apply` 保留这些字段。

- `search.extensions`：默认扩展名为 `md`、`markdown`、`mdx`、`txt`、`rst`、`adoc`、`asciidoc`、`org`。数组完整替换默认列表，忽略大小写，前导点可省略。空数组只保留对话来源。
- `search.include`：可选的工作区相对路径白名单。省略时扫描整个工作区；设置后仅扫描匹配的目录或文件。空数组关闭文档来源。
- `search.exclude`：工作区相对路径黑名单，默认为 `["scratch"]`，数组完整替换该默认列表。同时配置 `include` 和 `exclude` 时，`exclude` 优先于 `include`。需要包含 `scratch/` 时可设为 `[]`。

例如，仅索引 `projects/` 和 `knowledge/` 下的 Markdown 与文本文件，并排除 `projects/archive` 时，将下列字段合并到现有配置。

```json
{
  "search": {
    "extensions": ["md", "txt"],
    "include": ["projects", "knowledge"],
    "exclude": ["scratch", "projects/archive"]
  }
}
```

扫描范围是工作区内不超过 1 MiB 的 UTF-8 文本。隐藏文件和目录、符号链接，以及名为 `node_modules`、`venv`、`__pycache__`、`dist`、`build`、`lib`、`coverage` 的目录始终跳过，不受 `search.exclude` 影响。两种扫描方式都忽略 `.gitignore` 和 `.rgignore` 规则。启用远程嵌入前，请核对所选范围是否包含私密资料。`.pbot/messages/` 中的归档由对话搜索独立读取。

### 嵌入服务

以下是本机 Ollama 示例。手动编辑时将 `search` 合并到现有 `.pbot/config.json`，保留其他字段。

```json
{
  "enabled": true,
  "search": {
    "engine": "auto",
    "refreshOnStart": true,
    "embedding": {
      "url": "http://127.0.0.1:11434/v1",
      "model": "qwen3-embedding:4b"
    }
  }
}
```

- `engine` 默认为 `auto`，索引就绪后使用混合检索。设为 `lexical` 时仅在本地搜索并停止自动刷新。
- `refreshOnStart` 控制会话启动时的后台刷新。直接编辑配置时省略此项默认关闭。`setup --apply` 默认开启，加 `--manual` 关闭。
- `embedding` 接受 OpenAI 兼容的嵌入服务。用 `--url` 指定服务地址，`--model` 指定模型。如果需要认证，使用 `--api-key-env EMBEDDING_API_KEY` 保存环境变量引用 `${EMBEDDING_API_KEY}`，并确保终端和宿主可以读取该变量。

切换地址或模型后，下次刷新将全量重建。在配置外部服务前请核对传输范围，索引会发送所选文档和已有对话归档片段，查询会发送搜索文本。

## 手工修改生效方式

| 宿主 | 应用方式 |
| --- | --- |
| Pi | 执行 `/reload` 或重启 Pi |
| dsh | 重启 dsh 服务或桌面应用 |
| Claude Code、Codex、Qoder CLI | 主会话在 `SessionStart`（含恢复与压缩）加载角色提示和技能索引。消息采集 hook 与 CLI/MCP 调用各自读取当前配置 |
| Antigravity | 原生技能入口随插件加载。新会话 `SessionStart` 按当前配置提供可调用的方法，CLI/MCP 调用各自读取配置 |
