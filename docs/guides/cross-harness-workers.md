# 跨 Harness 委派（`worker_*`）

主会话用 `worker_send` 把消息交给通用助手、专业成员、指定宿主或已有任务。**每项任务都可以追问。** 第一次派发时无需决定会协作几轮，执行进程由系统按需启动和释放。

## 选择收件人

`worker_list({})` 查看成员、可用宿主和最近任务。已知收件人时可以直接派发。每次都要提供 `message`。

| 目的 | `worker_send` 参数 |
| --- | --- |
| 使用通用助手 | `templateId: "general"`，无需创建模板文件 |
| 点名成员 | `templateId`，使用该模板提供的默认设置 |
| 指定宿主 | `backend`，例如 `"codex"` 或代表当前宿主的 `"@host"` |
| 让指定宿主执行模板任务 | 同时传 `templateId` 和 `backend`，请求中的后端优先 |
| 继续已有任务 | 只传 `taskId` 和 `message`，沿用原工作区、宿主和模型设置 |

### 从通用助手开始

```js
worker_send({ "templateId": "general", "message": "只读审查 src/refunds/ 的未提交改动，列出重复退款的触发条件。" })
```

假设回执是 `{"taskId":"T1","turn":1}`，把它原样传给 `worker_result`。下文的 `T1` 代表实际回执中的完整 ID。

```js
worker_result({ "taskId": "T1", "turn": 1 })
```

### 看完报告再追问

```js
worker_send({ "taskId": "T1", "message": "哪些测试覆盖了这些风险？" })
worker_result({ "taskId": "T1", "turn": 2 })
```

### 另请其他宿主独立复核

```js
worker_send({ "backend": "codex", "workspace": "./projects/payments", "message": "只读复核退款重试路径，列出证据。" })
```

如果已配置[支付审查员模板](#自定义-worker-模板)，可保留模板设置并指定另一个后端。

```js
worker_send({ "templateId": "payments-review", "backend": "codex", "message": "独立复核退款幂等性。" })
```

新任务至少要指定模板或后端。每次指定模板或后端都会创建一个独立任务。不同任务可并行执行，同一任务按轮次顺序执行。

## 选择工作区和模型

`workspace` 是任务实际工作的目录。请求中的值优先于模板路径。两处都省略时，使用当前会话目录。两处都支持绝对路径、`~`、`~/…` 和相对路径。相对路径总是从当前会话目录解析。若通过符号链接打开工作区，路径以链接指向的真实目录为基准。例如会话位于 `/work`，模板指定 `./projects/payments`，请求指定 `./orders` 时，任务在 `/work/orders` 工作。传 `"."` 则回到 `/work`。

模板来自当前会话的清单。独立模式 `pbot mcp --standalone` 使用显式指定的工作区，省略时使用启动目录。即使指定的目录里有同名模板，所选成员也不会改变。目录须已存在。已启用 Personal Bot 的目录使用自己的设置和权限。普通目录沿用发起会话允许使用的后端配置。显式停用或配置无效时拒绝派发。

新任务优先使用请求中的 `backend`，随后依次使用模板的后端、[工作区默认后端](workspace-configuration.md#worker-默认设置)和 `@host`。`@host` 在当前宿主类型上启动独立的 ACP 会话。若无法识别当前宿主或对应程序不可用，请显式选择可用后端。

**需要指定模型、思考等级或上下文窗口时，选用对应的[助手模板](#自定义-worker-模板)。** 任务创建后沿用同一套配置。要更换配置，请使用合适的模板新建任务，在首条消息里交接必要的背景和已有成果。

配置模板前，可用 `worker_list({"kind":"models","backend":"codex"})` 查看模型及可用设置。加上 `model` 可探测指定模型。只有支持调节上下文窗口的后端才会返回 `contextWindows`。任务配置不兼容时，查看 `worker_result` 返回的 `error`。用 `selection` 核实后端确认的设置，未公开的字段会省略。

## 派发、排队和收取

`worker_send` 在入队后返回 `{taskId, turn}`。`taskId` 在任务存续期间保持稳定，`turn` 从 1 开始递增。每次发送都新增一轮。只有 `worker_result` 等待结果。宿主取消等待或等待到期时，用原回执续等，避免重复执行。

| 目的 | 调用方式 |
| --- | --- |
| 等指定轮次结束或需要答复 | `worker_result({"taskId":"T1","turn":1})` |
| 等最新一轮 | `worker_result({"taskId":"T1"})` 在查询开始时固定轮次，随后追加的消息不改变这次等待的目标 |
| 立即查看 | `worker_result({"taskId":"T1","turn":1,"waitMs":0})` |
| 最多等 30 秒 | `worker_result({"taskId":"T1","turn":1,"waitMs":30000})`。上限为 600000 毫秒 |
| 续读长报告 | 将 `next` 原样传给 `worker_result`，其中包含 `taskId`、`turn` 和下一页的 `offset`。每页最多 16000 个 UTF-16 单元 |
| 找回回执 | `worker_list({"kind":"tasks"})` 列任务。`worker_list({"taskId":"T1"})` 查看最新轮次、执行中的 `activeTurn` 和排队的 `queuedTurns` |

### 按本轮状态处理

| `status` | 含义与下一步 |
| --- | --- |
| `queued` | 已入队，等待启动或领取。用原回执续等 |
| `running` | 正在执行，可查看 `activity`。用原回执续等 |
| `needs_reply` | 本轮等待用户答复，处理 `pendingRequests` |
| `blocked` | 前一轮等待答复。`pendingRequests` 指向实际被阻塞的交互，答复后继续收取各轮的结果 |
| `completed` | 本轮完成。阅读 `report` 和续页，按交付要求验收 |
| `failed` | 启动或执行失败，查看 `error` 并核对已发生的操作 |
| `cancelled` | 本轮已取消，任务仍可追问 |
| `interrupted` | 进程异常退出或入队中断。核实文件和外部操作的实际状态后，再决定是否追加新请求 |

参数错误、目标不可用或会话归属错误会返回工具错误。已有回执时，后续执行失败通过该轮的状态返回。即使结果带有部分正文，也应以 `status` 判断是否完成。

### 交互与取消

先向用户展示原始请求和选项，再用 `worker_reply` 提交决定。**从同一条待答项复制 `taskId`、`turn` 和 `requestId`。** 假设第 1 轮等授权、第 2 轮已排队，查第 2 轮会返回 `blocked`，其中的待答项属于第 1 轮。

```js
worker_reply({
  "taskId": "T1",
  "turn": 1,
  "requestId": "<待答项的 requestId>",
  "action": "select",
  "optionId": "<用户选中的 optionId>"
})
worker_result({ "taskId": "T1", "turn": 2 })
```

`worker_reply` 返回交互所属轮次的回执。答复本身不增加轮次。上例中第 2 轮已经入队，无需重发。

| 用户决定 | 操作 |
| --- | --- |
| 允许或拒绝权限 | `action: "select"` 并传入用户选择的准确 `optionId`。注意区分一次性选项和长期选项 |
| 提交表单 | `action: "accept"` 并提供符合 `schema` 的 `content` 对象 |
| 确认链接 | `action: "accept"` |
| 拒绝表单或链接 | `action: "decline"` |
| 只取消当前交互 | `worker_reply` 使用 `action: "cancel"` |
| 取消任务中所有尚未结束的轮次 | `worker_cancel({"taskId":"T1"})`。返回的 `cancelRequested` 列出收到取消请求的轮次。用 `worker_result` 核实最终状态 |

取消保留已发布的结果。之后仍可用相同的 `taskId` 追问，新消息会获得新的轮次。若只想退出等待，取消当前 `worker_result` 调用即可。

## 查找与续接

默认概况列出成员、可用程序及最近任务。通过 `worker_list` 的 `kind` 缩小返回范围。

| `kind` | 查询内容 |
| --- | --- |
| `templates` | 模板 ID、名称和已配置的可选字段。清单损坏时仍可查任务或直接指定后端 |
| `backends` | 全部内置和自定义程序的可用性、路径、权限策略及 CLI 版本 |
| `models` | 必填 `backend`，可加 `model` 查询该模型的思考等级和窗口选项 |
| `tasks` | 当前协调者会话可访问的任务，`turn` 和 `status` 对应最近提交的一轮。指定 `taskId` 时自动选择此项 |

概况和任务列表可传 `activeOnly: true`，只看仍有未结束轮次的任务。`limit` 默认 20，最大 100。将 `next` 原样传回即可续页。默认列出本会话可访问的全部任务，`workspace` 可按实际工作目录过滤。单查任务时省略分页和活动筛选。旧记录缺少可核实的轮次信息时，列表显示 `unavailable`。

执行进程空闲后自动释放。后续追问优先续接原生会话。原生恢复成功时，该轮结果带有 `context: "resumed"`。后端不支持恢复或明确报告该会话已经丢失时，系统使用最近已完成轮次的输入和报告重建上下文，结果带有 `context: "rebuilt"`。重建历史有长度限制，涉及重要决定时应重新核对原始材料。旧操作和审批决定不会自动重放。

任务与报告由当前主会话持有。Pi 重载后可以在相同会话中继续。结束主会话时系统清理任务和报告，需要长期使用的结论和交付物应保存到项目中。

## 自定义 worker 模板

在当前工作区的 `.pbot/worker/templates.json` 中配置助手。顶层键是模板 ID，使用 1–64 个小写英文字母、数字或连字符，首位为字母或数字。省略名称时使用 ID。内置 `general` 无需配置，工作区可以定义同名模板。

```json
{
  "helper": { "name": "项目助手" },
  "payments-review": {
    "name": "支付审查员",
    "description": "复核扣款、退款与幂等性",
    "create": {
      "workspace": "./projects/payments",
      "thinking": "high"
    }
  },
  "architect": {
    "name": "架构师",
    "create": {
      "backend": "claude",
      "model": "opus"
    }
  }
}
```

`description` 帮助主会话选择成员。`create` 可按需填写 `backend`、`workspace`、`model`、`thinking` 和 `contextWindow`。窗口大小为后端支持的正整数 token 数。修改模板只影响新任务。[模板与任务的设计](../architecture/acp.md)

## 与宿主原生 Subagent 互补

同宿主子任务与团队协作可直接使用 Claude 原生 `Agent` 和团队、Antigravity 的 `invoke_subagent` 和 `/swarm`、dsh 的 `subagent`。需要另一个 Harness 的能力或点名工作区成员时，用 `worker_send` 派发。指定成员也可与主会话使用同一个 Harness，在自己的执行目录工作。

不同任务应优先交给哪个 Harness，可在主工作区的 `AGENTS.md` 或 `agents/coordinator.md` 中约定。

需要多方权衡设计或核实关键分歧时，主会话可用内置技能 [`design-discussion`](../../resources/skills/design-discussion/SKILL.md) 选择伙伴、交接材料并验证建议。它随 `features.skills` 启用。关闭委派时，主会话仍可按此方法自行核对证据。普通问答直接处理。

## 多宿主统一挂载方式

当前会话的 `features.workers` 控制下表中的委派工具。省略时默认开启。任务的 `workspace` 有 Personal Bot 配置时也须允许委派。[工作区开关](workspace-configuration.md)

| 宿主 | 挂载方式 | 工具名 |
| --- | --- | --- |
| Pi | 扩展启用时通过 `pi.registerMcpServer("pbot", ...)` 自动挂载 | `mcp__pbot__worker_*`（及 `/pbot worker`） |
| dsh | 插件启用时通过 `@deepseek-ai/dsh-mcp-client` 自动挂载 | `mcp__pbot__worker_*`（及 `/pbot worker`） |
| Claude Code | Git 插件的 `.mcp.json` 通过随附启动脚本运行 `pbot mcp` | `worker_*` |
| Antigravity | 插件 `mcp_config.json` 自动挂载 `./lib/extension/mcp.js` | `worker_*` |
| Codex / Qoder CLI | 插件的 `mcp/codex.json` 或 `mcp/qoder.json` 启动 `pbot mcp` | `worker_*` |
| Cursor / 其他 MCP 宿主 | 手动配置 stdio MCP 命令 `npx personal-bot@latest mcp`（或 `pbot mcp`），使用客户端提供的单一工作区或设置 `PBOT_WORKSPACE_ROOT` | `worker_*` |

Pi 和 dsh 的聊天命令与挂载的 MCP 管理同一组任务。可直接使用去掉 `worker_` 前缀的工具名和相同的 JSON 参数，也支持以下简写。请将示例中的 `T1` 换成派发返回的任务 ID。

```text
/pbot worker templates
/pbot worker send {"templateId":"payments-review","message":"只读复核退款重试路径。"}
/pbot worker result T1 1
/pbot worker send {"taskId":"T1","message":"哪些用例覆盖了这些风险？"}
/pbot worker status T1
/pbot worker result T1 2
```

用 `/pbot worker status` 查看任务列表，`/pbot worker cancel T1` 取消该任务所有尚未结束的轮次。

## 内置预设与任意自定义 ACP Harness

后端名支持常见别名并忽略大小写。工作区自定义名称优先于内置别名。可以在 `.pbot/config.json` 的 `acp` 中覆盖命令或调整权限策略。[工作区配置](workspace-configuration.md#acp-harness-配置acp)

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

用 `worker_list({"kind":"backends"})` 或 Pi、dsh 中的 `/pbot worker backends` 查看新建 worker 会使用的程序。`resolvedCommand` 是 ACP 服务入口，`cli.path` 和 `cli.version` 是目标 CLI 的路径和版本。查询会优先读取包清单，只有工作区配置能定位的程序不会被执行。无法确认的路径或版本会省略。默认的 `overview` 只查路径和来源，跳过版本查询。

`cli.source` 为 `workspace` 时使用工作区指定的程序，为 `environment` 时使用宿主环境变量，为 `path` 时通过 `PATH` 找到程序，为 `bundled` 时交给适配器使用自带版本。缺少必需的 CLI 或显式路径无效时查看 `cli.error`。[选择规则和变量名](workspace-configuration.md#选择目标-cli)

如果终端和 worker 列出的模型或思考等级不同，先核对上述 CLI 路径和版本。更新启动宿主的 `PATH` 后重启宿主，再用 `worker_list({"kind":"models","backend":"codex"})` 查看模型和思考等级。

## 执行与权限

目标 Harness 使用自己的认证、模型、工具和技能。模型可用精确 ID、显示名、唯一简名或多提供方的 `provider/model` 指定。后端是否可执行、能否登录和支持哪些思考等级是不同条件。先查 `backends` 确认程序来源，需要选定模型和思考等级时再探测 `models`。

ACP 后端声明 `sessionCapabilities.systemPrompt` 时，建会话阶段追加公共约定与专家职责。其他标准后端在首条消息前接收一次上下文。Pi 和 dsh 的受管成员由各自的原生入口加载上下文。

工作区可按目标配置 `acp.<name>.permission`。默认 `ask` 转发目标程序发起的权限请求，`allow` 或 `deny` 按配置选择权限选项。表单和 URL 确认由主会话转交用户。工作区共享工具的 `workerTools` 白名单单独生效。[共享工具配置](workspace-configuration.md#统一工作区-mcp-配置pbotmcpjson)
