# 跨 Harness 专家调度（`worker_*`）

Personal Bot 将跨 Harness 专家调度统一为单一的 stdio MCP 服务（`lib/extension/mcp.js` / `pbot mcp`），对外暴露 6 个职责清晰、读写分离的 **`worker_*`** 工具，并在 Pi/dsh 中提供对应的 **`/pbot worker`** 命令。

## 与宿主原生 Subagent 互补

- **同宿主子任务与团队协作**：完全交给当前宿主的原生能力（例如 Claude 原生 `Agent`/团队、Antigravity 原生 `invoke_subagent`/`/swarm`、dsh 原生 `subagent`）。Personal Bot 不拦截、不覆盖、也不复制宿主原生 subagent 工具。
- **跨 Harness 专业分工**：当需要调用**另一个 Harness** 发挥其特长（例如在 Antigravity 中委派 Claude/Codex 编码，或在 Pi/dsh 中委派 Antigravity 探索、Claude 审查）时，通过 MCP 的 `worker_*` 工具经标准 ACP v1 协议创建并管理目标 Harness 的独立 worker。
- **路由分工偏好**：哪些任务优先交给哪个 Harness，由用户在工作区 `AGENTS.md` 或 `agents/coordinator.md` 中自然约定，由主会话协调者自主决策，不在代码中硬编码工作流引擎。

需要多方权衡设计或核实关键分歧时，主会话可用内置技能 [`design-discussion`](../../resources/skills/design-discussion/SKILL.md) 选择伙伴、交接材料并验证建议。它随 `features.skills` 启用。关闭委派时，主会话仍可按此方法自行核对证据。普通问答直接处理。

## 多宿主统一挂载方式

主工作区的 `features.workers` 控制下表中的委派工具。省略时默认开启。执行目录有 Personal Bot 配置时也须允许委派。[工作区开关](workspace-configuration.md)

| 宿主 | 挂载方式 | 工具名 |
| --- | --- | --- |
| Pi | 扩展启用时通过 `pi.registerMcpServer("pbot", ...)` 自动挂载 | `mcp__pbot__worker_*`（及 `/pbot worker`） |
| dsh | 插件启用时通过 `@deepseek-ai/dsh-mcp-client` 自动挂载 | `mcp__pbot__worker_*`（及 `/pbot worker`） |
| Claude Code | Git 插件的 `.mcp.json` 通过随附启动脚本运行 `pbot mcp` | `worker_*` |
| Antigravity | 插件 `mcp_config.json` 自动挂载 `./lib/extension/mcp.js` | `worker_*` |
| Codex / Qoder CLI | 插件的 `mcp/codex.json` 或 `mcp/qoder.json` 启动 `pbot mcp` | `worker_*` |
| Cursor / 其他 MCP 宿主 | 手动配置 stdio MCP 命令 `npx personal-bot@latest mcp`（或 `pbot mcp`），使用客户端提供的单一工作区或设置 `PBOT_WORKSPACE_ROOT` | `worker_*` |

## 自定义 worker 模板

在主工作区的 `.pbot/worker/templates.json` 中配置可复用的助手模板。每个顶层键是稳定的模板 ID，由 1–64 个小写英文字母、数字或连字符组成，首位为字母或数字。例如，下面的模板可以通过「让支付审查员复核这次退款改动」来选用。

```json
{
  "payments-review": {
    "name": "支付审查员",
    "description": "复核扣款、退款与幂等性",
    "create": {
      "backend": "claude",
      "workspace": "../payments",
      "model": "sonnet",
      "thinking": "high"
    }
  }
}
```

`description` 和 `create.backend` 必填。省略 `name` 时使用 ID，省略模型或思考深度时使用目标 Harness 的默认设置。`workspace` 省略或写为 `.` 时使用主工作区，普通相对路径从主工作区根展开，`~` 和 `~/…` 从本机用户目录展开，也可填写绝对路径。执行目录必须存在。显式停用或无效的配置会阻止启动。已启用 Personal Bot 的目录使用自己的 ACP 配置和工作区资源；普通目录使用主工作区的 ACP 后端和权限设置，直接启动 worker。

工作区开启提示和委派时，协调者会看到成员名称、ID 和职责。用户或工作区分工指定成员时，主 Agent 用 `worker_discover({"target":"templates"})` 查询主工作区，把匹配项的 `create` 原样交给 `worker_create`，再用返回的 `workerId` 调用 `worker_send`。Pi 和 dsh 用户可输入 `/pbot worker discover {"target":"templates"}` 查看当前启动设置。

普通执行目录的实例由主工作区管理。实例数据默认位于 `.pbot/worker/runtime/<workerId>/`。升级后需要重新创建原先位于 `.pbot/subagents/` 的实例。旧目录中的文件保留原位。[模板与实例的设计](../architecture/acp.md)

## 6 个 MCP 工具契约

宿主绑定的 MCP 服务按协调者工作区的开关列出工具。工作区缺少配置、已停用或配置无效时，工具列表为空。关闭委派同样会隐藏 worker 工具，主会话退出时清理所属实例。使用 `pbot mcp --standalone` 时，服务列出各类工具，再按每次调用指定的工作区检查开关。

`worker_create` 的 `backend` 参数列出当前可用的程序标识。用 `worker_discover` 查 `backends` 可以查看各程序的名称、别名、可用状态和[目标 CLI](#检查实际使用的-cli)。

| 工具 | 读写属性 | 必填参数 | 可选参数 | 职责与行为 |
| --- | --- | --- | --- | --- |
| `worker_create` | 写 | `backend` | `model`, `thinking`, `workspace` | 创建并启动新 ACP worker（在 `workspace` 目录执行），通常在握手和模型配置完成后返回 `idle` 与 `capabilities.resume`，配置错误时报告失败。超过 45 秒的就绪等待后返回当前状态 |
| `worker_close` | 销毁写 | `workerId` | 无 | 停止并关闭 worker，释放进程并清理瞬时记录（目标支持恢复时后续仍可由 `worker_send` 自动恢复；会话关闭时删除目录） |
| `worker_send` | 写，可修改文件 | `workerId`, `message` | `waitMs` | 派发任务或追问。首条消息写清目标、材料位置与版本、操作范围、交付物和验收依据。已关闭的可恢复会话会先启动，再执行任务 |
| `worker_reply` | 写，可批准修改 | `workerId`, `action` | `requestId`, `optionId`, `content`, `waitMs` | 用 `accept`、`decline` 或 `cancel` 答复挂起的请求，然后继续等待。权限审批可用 `optionId` 指定选项，表单用 `content` 提交答案，URL 确认直接用 `action` |
| `worker_result` | **只读** | `workerId` | `cycleId`, `offset`, `waitMs` | 等待或读取最新任务的结果，查看待答请求或续读长报告 |
| `worker_discover` | **只读** | 无 | `target`, `workerId`, `backend`, `model`, `workspace` | `overview`（默认）列出后端与当前会话的实例，`workers` 列出实例或按 `workerId` 查状态和待答请求，`backends` 查目标与权限，`models` 探测模型与思考深度，`templates` 读取工作区模板。查模板时只接受 `target` 和可选的绝对路径 `workspace` |

### 派发、排队和收取

省略 `waitMs` 时，`worker_send` 和 `worker_reply` 等待各自对应的任务结束或需要答复。`worker_send` 传 `waitMs: 0` 时不等待任务结果。恢复已关闭的会话时仍要等待启动，也可能收到待答请求。`worker_result` 默认等最新任务，传 `waitMs: 0` 可立即查看。限时等待可传 1–600000 毫秒，到期仍未结束会返回 `timedOut: true`。宿主也可能限制等待时间。超时或取消等待后，先用原 `workerId` 查结果，避免重复派发。

同一实例按序执行。需要分别收取多个后台报告时，使用不同实例，或在同一实例收完报告再追问。短报告默认只保留最新一份。长报告每页最多 16000 个 UTF-16 单元，返回 `nextOffset` 时，将它作为 `offset`，同时传上页的 `cycleId`。这样即使下一轮已经完成，也能续读原报告。

| 查询时看到的情况 | 下一步 |
| --- | --- |
| A 已完成，B 已提交。立即查询返回 `settled: false`、`timedOut: true`，实例仍是 `idle`，活动为“等待领取”，没有 `cycle` 和 `report` | 继续等待 B。列表只用于定位实例，判断任务结果要核对对应的周期和报告 |
| A 等待权限、表单或 URL 确认，B 已排队 | 默认等待 B 的调用会返回 `settled: false` 和 `blockedByPriorRequest: true`。B 已入队，勿重新派发。用 `worker_result` 查该实例。收到 `needsResponse: true` 时，向用户展示 `pendingRequests`，按用户决定用对应的 `requestId` 调 `worker_reply`。这次答复等待 A，之后再收取 B |
| `worker_close` 后实例已停止，最新输入尚未领取就被取消 | 默认查询返回 `cycle.state: "cancelled"`，报告正文为空。恢复只执行新提交的输入。没有排队输入时，停止后仍可查询最近结果。已有长报告可用原 `cycleId` 续读 |
| `settled: true` | 本次等待已结束。新建未派工的实例也会返回此值。先核对 `cycle.state`，再按验收要求检查交付物。遇到 `interrupted` 先核实实际执行结果 |

典型调用示例

```js
// 1. 发现可用后端与当前会话 worker（本地即时）
worker_discover({})
// 查询实际 CLI 的来源、路径和版本
worker_discover({ "target": "backends" })
// 探测目标可选模型与思考力度
worker_discover({ "target": "models", "backend": "claude" })

// 2. 创建 worker（实时创建，返回 workerId 与生效 selection）
worker_create({ "backend": "codex" })
worker_create({ "backend": "claude", "model": "opus", "thinking": "high" })

// 3. 派发任务 / 多轮追问（已关闭自动恢复）
worker_send({ "workerId": "<workerId>", "message": "在当前检出版本中只读检查 src/ 中的退款重试逻辑。给出可能重复扣款的调用路径和对应测试，我会按路径复现。" })

// 4. 收取后台任务、超时续等或长报告翻页
worker_result({ "workerId": "<workerId>" })
worker_result({ "workerId": "<workerId>", "cycleId": "<上页的 cycleId>", "offset": 16000 })

// 5. 提交用户选定的权限或表单答案
worker_reply({ "workerId": "<workerId>", "action": "accept", "optionId": "<用户所选权限的 ID>" })
worker_reply({ "workerId": "<workerId>", "action": "accept", "content": { "question_0": "方案 B" } })

// 6. 关闭释放
worker_close({ "workerId": "<workerId>" })
```

在 Pi 与 dsh 聊天框中，也可直接以 `/pbot worker overview`、`/pbot worker status`、`/pbot worker backends`、`/pbot worker models claude`、`/pbot worker close <workerId>` 或 `/pbot worker create {"backend":"codex"}` 等命令操作当前会话的 worker（与该会话自动挂载的 MCP 服务共享同一会话归属）。

## 内置预设与任意自定义 ACP Harness

内置预设开箱即用，支持忽略大小写与常见别名（如 `Claude Code`→`claude`、`OpenAI Codex`→`codex`、`agy`→`antigravity`；工作区自定义同名项优先于内置别名），也可通过 `.pbot/config.json` 的 `acp` 字段覆盖命令或调整权限策略（详见[工作区配置](workspace-configuration.md#acp-harness-配置acp)）：

| 预设 `backend` | 常用名称 / 别名 | 默认入口 | 安装与认证 |
| --- | --- | --- | --- |
| `pi` | Pi | `pi-acp` | `npm install -g pi-acp`（另需 Pi）；运行 `pi` 完成登录与默认模型配置 |
| `dsh` | DeepSeek dsh | `dsh --profile acp` | `npm install -g @deepseek-ai/dsh@latest`；按 dsh 原生方式配置 profile |
| `claude` | Claude Code (`claude-code`) | `claude-agent-acp` | `npm install -g @agentclientprotocol/claude-agent-acp`；在 Claude Code 完成登录或 API 配置 |
| `antigravity` | Google Antigravity (`agy`) | `agy acp` | 安装 Google Antigravity CLI（`agy`）并完成登录 |
| `qoder` | Qoder CLI (`qodercli`, `qoder-cli`) | `qodercli --acp` | 安装 Qoder CLI 并运行 `qodercli login` |
| `codex` | OpenAI Codex (`openai-codex`, `codex-cli`) | `codex-acp` | `npm install -g @agentclientprotocol/codex-acp`；在 Codex 完成登录或 API 配置 |
| 自定义名 | `.pbot/config.json` `acp.<name>` | 自定义命令 | 任意符合 ACP v1 的 stdio 程序，无需修改 Personal Bot 代码 |

从旧版 Codex 适配器迁移时，先执行 `npm uninstall -g @zed-industries/codex-acp`，再安装 `@agentclientprotocol/codex-acp`。两个包都提供 `codex-acp` 命令。

### 检查实际使用的 CLI

用 `worker_discover({"target":"backends"})` 或 Pi、dsh 中的 `/pbot worker backends` 查看新建 worker 会使用的程序。`resolvedCommand` 是 ACP 服务入口，`cli.path` 和 `cli.version` 是目标 CLI 的路径和版本。查询会优先读取包清单，只有工作区配置能定位的程序不会被执行。无法确认的路径或版本会省略。默认的 `overview` 只查路径和来源，跳过版本查询。

`cli.source` 为 `workspace` 时使用工作区指定的程序，为 `environment` 时使用宿主环境变量，为 `path` 时通过 `PATH` 找到程序，为 `bundled` 时交给适配器使用自带版本。缺少必需的 CLI 或显式路径无效时查看 `cli.error`。[选择规则和变量名](workspace-configuration.md#选择目标-cli)

如果终端和 worker 列出的模型或思考等级不同，先核对上述 CLI 路径和版本。更新启动宿主的 `PATH` 后重启宿主，再用 `worker_discover({"target":"models","backend":"codex"})` 查看模型和思考等级。

## 执行与安全边界

- **模型与配置独立**：ACP worker 使用目标 Harness 自己的认证、模型、工具与技能，不继承父宿主默认模型；省略 `model`/`thinking` 时沿用目标默认配置；显式指定时支持精确值、忽略大小写的显示名、唯一简名或多提供方格式 `provider/model`，非法值在 `worker_create` 阶段即时报错并列出可用值。
- **上下文注入**：对于标准 ACP v1 目标，若对端声明 `sessionCapabilities.systemPrompt` 则在建会话时 append 公共约定与 `general-purpose` 职责；否则在首轮消息前自动前置一次，后续轮次不重复。
- **权限与中途交互转发**：未配置 `acp.<name>.permission` 时默认沿用目标 Harness 原生权限策略，遇到 `session/request_permission` 时以 `ask` 转发给主会话；同时向对端声明 ACP `elicitation`（`form` 与 `url`）能力，使 Claude Code `AskUserQuestion`、MCP 表单采集与 URL 确认均通过统一的 `needsResponse: true` 与 `pendingRequests[]` 转发给主会话，确认后由 `worker_reply` 回复。可在 `.pbot/config.json` 按目标配置 `"permission": "ask" | "allow" | "deny"`。
- **进程生命周期**：每个 worker 运行在独立进程组中；MCP 服务或宿主会话关闭时自动停止并回收所属 worker 进程组。
