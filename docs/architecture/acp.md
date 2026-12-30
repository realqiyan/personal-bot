# ACP worker 设计

主会话通过 `worker_*` 或 Pi/dsh 的 `/pbot worker` 发起委派。[MCP 运行时](mcp.md)负责工作区门控和工具分派。[WorkerSessions](../../src/extension/mcp/worker-sessions.ts)持有协调者会话 ID、各控制工作区的服务和等待中的工具调用。[AgentService](../../src/services/agents/agent-service.ts)管理任务归属、投递与恢复，独立 [ACP 子进程](../../src/extension/acp/worker.ts)与目标 harness 通信。

## 模板与任务配置

[输入边界](../../src/extension/mcp/worker-input.ts)要求 `worker_send` 提供非空 `message`。新建任务指定 `templateId`、`backend` 或两者，可附 `workspace`。追问只接受 `taskId` 和 `message`。不支持的字段在入队前被拒绝。

[模板读取](../../src/services/workspace/worker-templates.ts)只查询当前会话的 `.pbot/worker/templates.json`。键为模板 ID，各字段均可选，名称默认为 ID。清单中已有的执行设置可以放在 `create` 内，也可以直接写在模板条目中。同一条目只能使用一种写法，读取时不改写文件。用户定义的模板按 ID 排序，清单未声明 `general` 时在末尾补入内置模板。单项错误列在 `errors`。整份清单无法解析时，概况报告 `templateError`，单查模板和点名派发返回工具错误。直接传后端或继续已有任务无需读取模板。[模板示例](../guides/cross-harness-workers.md#自定义-worker-模板)

1. 先选模板，再按请求、模板、当前会话目录的顺序确定唯一的 `workspace`。先对绑定目录执行 `realpath`，模板、请求和列表筛选中的相对路径都以这个真实目录为基准，支持 `~` 和绝对路径。派发前核实目录存在并解析真实路径。改变工作区不会触发同名模板的二次查找。未绑定宿主的独立模式使用显式工作区或启动目录查找模板。
2. 工作区有独立配置时使用其后端命令、权限和默认设置。普通目录沿用发起方允许的启动配置。发起会话和显式配置的工作区均须允许委派。设置损坏、显式停用或目录无效时拒绝启动。
3. 后端按请求、模板、`workers.defaultBackend`、`@host` 的顺序解析。`@host` 在新建任务时解析为主会话的宿主类型，并通过 ACP 创建独立会话。身份未知或程序不可用时明确报错。不能将调用端凭据、模型或原生会话 ID 当作宿主标识。
4. 模型、思考等级和上下文窗口按字段从模板、工作区默认值、宿主设置依次解析。新建时显式指定后端和工作区可以覆盖模板的对应字段。记录设置来源，向后端核实最终组合。任务固定启动程序、参数、环境覆盖和权限，认证和原生会话文件归目标 harness。

`worker_list` 默认提供模板、可用后端和最近任务。指定 `kind` 可单查模板、后端、模型或任务。模型探测需要显式 `backend`，可选 `model` 用于查询对应的思考等级和窗口选项。任务筛选和返回值中的 `workspace` 都指任务实际工作的目录。[工作区与模型上下文](model-context.md)

启动 ACP 子进程或模型探测时，`AcpWorkerHost` 从继承环境移除协调者的 `PBOT_HOST`、`PBOT_WORKSPACE_ROOT`、`PBOT_MCP_SESSION_ID`、`PBOT_MCP_AGENT_DIR` 和 `PBOT_MCP_STANDALONE`。成员启动时按执行目录设置自己的工作区根和 `PBOT_SUBAGENT_*` 身份。这样成员在目标目录启动的程序不会继承协调者的控制目录和会话归属。

标准 ACP v1 程序可通过工作区的 `acp` 配置接入。后端名称和别名通过 [AcpHarnessRegistry](../../src/integrations/acp/registry.ts) 解析。需要声明原生能力或定制启动、模型选择和回答提取时，实现 [AcpHarnessAdapter](../../src/model/acp.ts) 并在注册表登记。自行加载根目录 `AGENTS.md` 的适配器声明 `nativeRootAgents`，其余标准后端在执行目录启用提示时从 worker 上下文取得根文件。Pi/dsh 使用自己的受管成员入口。Claude 的适配器解析原生配置，其余标准预设可复用通用适配器。

### CLI 解析与发现

`AcpHarnessAdapter.cli` 声明目标是原生 ACP 程序，或给出适配器调用的 CLI 名称、路径变量和可选的自带程序定位方法。无此声明的自定义后端沿用自己的启动命令。[启动参数解析](../../src/integrations/acp/launch.ts)在模型探测和任务创建中共用[同一选择规则](../../src/integrations/acp/cli.ts)。选择外部 CLI 后，仅把它的绝对路径合入已有的环境覆盖。恢复时复用该路径，未记录路径的任务按相同规则解析。Pi 的受管入口将实际 CLI 传给启动脚本，模型探测直接使用该 CLI。

只有 `worker_list` 的 `backends` 查询会读取 CLI 版本。Node 脚本与 npm 包的 `bin` 入口匹配时读取该包版本。需要执行 `--version` 时，pbot 独立地从宿主环境和默认适配器定位 CLI，核对路径一致且在工作区之外，再用受限环境查询。工作区单独指定的程序不会因版本查询而执行。自带程序的路径由适配器按其安装布局定位，仅供诊断。诊断失败不改变启动选择。[使用说明](../guides/workspace-configuration.md#选择目标-cli)

## 任务配置与实际选择

[ACP 连接](../../src/integrations/acp/connection.ts)在执行进程启动时按模型、思考等级、上下文窗口的顺序应用设置。模型选择会影响后续选项，每一步都以最新的 `configOptions` 为准。[选项解析](../../src/integrations/acp/model-selection.ts)从后端公开的 `select` 中读取可用值。窗口选择器支持 `context_window`、`contextWindow` 和 `_context_window`，按十进制正整数匹配 token 数。缺少所需能力、值不可用或读回不一致时，任务报告配置错误，不向模型发送请求。

首次配置成功后，将后端确认的原始选项保存到 `worker.json`，包括提供方限定的模型 ID 和宿主原生默认值。执行进程重新启动时复用这些值。每次追问只追加输入，已有任务不重新读取模板或模型默认设置。各轮报告保存可核实的 `selection`，历史读取和翻页从对应报告取值。

## 受派助手的共享工具

[ACP worker](../../src/extension/acp/worker.ts) 根据执行工作区的 `features.mcp` 和共享服务清单准备工具。模型探测、工作区未启用或助手没有可用服务时，跳过挂载。标准 ACP 对端在新建、恢复或加载会话时通过 `mcpServers` 收到一个 `pbot` stdio 入口。该入口在本地连接下游 stdio 和 Streamable HTTP 服务。对端只需要支持 stdio。

由成员扩展负责挂载的适配器声明 `mountsPbotMcp`，避免在 ACP 会话重复注册。Pi 通过[成员入口](../../src/extension/hosts/pi/acp-member.ts)注册，dsh 使用标准 ACP 挂载。两种路径共用[挂载参数](../../src/extension/mcp/mount.ts)，以 `PBOT_SUBAGENT_RUN_ID` 标识助手、`PBOT_WORKSPACE_ROOT` 绑定执行目录。工具白名单由 [MCP 桥接层](mcp.md#下游服务与连接归属)按请求执行，独立于 ACP 权限请求的 `permission` 策略。

## 任务归属和持久化

| 对象 | 标识和生命周期 |
| --- | --- |
| Template | 可选的启动配置。新任务读取当前配置，修改或删除模板不影响已有任务 |
| Task | 主会话持有的工作及其历史。稳定的 `taskId` 对应一个控制目录。每次访问核对控制工作区、父会话 ID 和发布兼容线 |
| Worker | 执行任务的进程。每次启动分配新的 `generation`。同一任务同一时间最多由一个进程接收消息 |
| Turn | 同一任务的一次派发，编号 `turn` 从 1 开始，跨进程递增。输入的消息 ID 串联收件箱与报告 |
| Interaction | 一个轮次内的权限、表单或 URL 请求，按 `taskId`、`turn` 和交互 `requestId` 定位 |

控制目录默认为 `.pbot/worker/runtime/<taskId>/`。内部的 `agentId` 即任务 ID。`worker.json` 保存执行目录 `workspace`、控制工作区 `ownerWorkspace`、父会话、启动选项、进程身份、轮次序号和停止标志。控制工作区与执行目录相同时省略 `ownerWorkspace`，普通执行目录由主工作区管理。`state.json` 记录握手、原生会话 ID、模型选择、活动和领取状态。

Pi 和 dsh 的聊天命令与 MCP 以同一父会话 ID 和共享控制目录定位任务。独立 stdio 连接从当前连接已打开的服务定位任务。默认列表覆盖本会话仍可访问的控制工作区，显式指定 `workspace` 时按任务工作目录过滤。列表按最近一次进程启动时间排序，摘要的状态与 `selection` 取自同一轮。终态取该轮报告，执行中只展示当前轮次已核实的配置。排队、阻塞和未完成配置就失败的轮次省略 `selection`。单查任务还列出执行中和排队的轮次。

## 派发和收取

1. `AgentService` 在控制锁内检查进程状态，决定直接追加或启动进程。同一临界区内完成入队和 PID 登记，其他挂载读取未登记 PID 的新记录时先等待控制锁。每个控制工作区内同一父会话最多运行 50 个执行进程。
2. `AgentFiles.enqueue()` 将原始输入写入 `turns/<turn>.json`，在 `inbox/` 按消息 ID 建硬链接，最后更新 `worker.json` 的 `sequence` 和 `latestRequestId`。执行者只读取序号已提交的输入。写入中断时，下一次派发会将遗留输入记为 `interrupted`，避免重用序号或重复执行。
3. `worker_send` 返回 `{taskId, turn}`。ACP 子进程在执行目录握手，建立或恢复原生会话，按序领取输入。Pi 和 dsh 的受管成员按代次和消息 ID 写回最终回答，其他 harness 从 ACP 输出收集回答。
4. `AgentFiles.publishOutput()` 原子替换 `output.json`，在 `reports/` 按消息 ID 建硬链接，长报告同时保留按执行周期 `cycleId` 建立的链接。多个未领取的输入可共用一条取消或中断记录。新报告发布后仍能按轮次回读旧报告。
5. `worker_result` 省略轮次时只在调用开始时解析一次最新轮次。等待、快照和续页都锁定同一输入。续页的 `next` 包含任务、轮次和偏移量。限时等待到期或客户端取消等待时，已提交的工作继续执行。MCP 输入结束时中止无限等待，有限等待可继续到期。

[AgentService](../../src/services/agents/agent-service.ts) 先查收件箱，再按消息 ID 查输出。已发布的结果优先于运行状态。未领取的输入为 `queued`，进入对应周期后为 `running`。完成、失败、取消或中断由该输入对应的结果决定。旧记录缺少轮次索引时，只采信对应的收件记录、已保存的明确关联或唯一可核实的首轮记录。关联不明的任务在列表中显示 `unavailable`，直接读取该轮时返回错误，避免把较早的输出当作最新结果。

## 交互和取消

交互只在有效代次的活动周期内接收。若第 1 轮等待交互，第 2 轮仍在排队，查前者返回 `needs_reply`，查后者返回 `blocked`。两者都立即返回第 1 轮的 `pendingRequests`。`worker_reply` 在控制锁内复核活动轮次、交互 ID 和动作，写入答复后返回第 1 轮的回执。权限选择要求精确的 `optionId`，表单和 URL 依照 ACP 的接受、拒绝和取消动作处理。显式配置的 `allow` 或 `deny` 权限策略由执行端应用。

`worker_cancel` 在控制锁内对当前执行中和已排队的输入发出取消请求，返回这些轮次的编号。进入停止状态后拒绝迟到的交互。执行端在同一把锁内复核代次和停止标志、发布在途结果。启动时取消会中止握手。`AgentRun.close()` 为未领取的输入发布 `cancelled`，启动失败时发布 `failed` 和明确原因。已完成的报告保留，后续发送建立新轮次。

## 进程释放和上下文恢复

队列空闲 2 秒后，执行端在控制锁内重新检查当前代次、在途消息、收件箱和交互。确认空闲后设置停止标志。新输入先到则继续执行，进程先进入退出流程则等待退出再启动。等待超过 15 秒时明确告知本轮尚未入队。进程释放后，任务和轮次仍由主会话持有。

检查进程时分别确认执行进程身份和进程组是否仍存在。执行进程退出后，残留的 ACP 对端只能等待回收。新消息等旧进程组退出后再入队，关闭主会话时仍须回收进程组。

异常退出时，`cyclesFor()` 核对已发布输出、活动周期、领取记录和同代收件箱。尚无终态的输入标为 `interrupted`。再次派发前，服务保存可核实的旧输入、补全未完成的报告链接，归档中断结果并清空旧队列。新进程只执行新输入。

[ACP 连接](../../src/integrations/acp/connection.ts)优先使用原生 `session/resume` 或 `session/load`。缺少可恢复会话、对端不支持恢复，或对端明确返回与该会话 ID 一致的资源缺失错误时，建立新会话并重新配置模型。通用路径要求 `-32002` 和准确的 `data.sessionId`。Pi 和 Codex 适配器分别识别指向相同 ID 的未知会话和缺失线程记录错误。认证、其他资源缺失及其余恢复错误按失败返回。

新进程首次续接时，原生恢复的结果标记为 `context: "resumed"`。重建路径在首条新请求之前加入[历史提示](../../resources/prompts/task-history.md)和[有限历史](../../src/services/agents/task-history.ts)，结果标记为 `context: "rebuilt"`。优先保留最近的记录，历史 JSON 合计最多 32000 个 UTF-16 单元，已完成轮次的输入和报告分别按 JSON 转义后的长度截取前 12000 个单元，保留完整字符并标明截断。其他轮次只记录编号和状态。历史只作参考，不重发旧请求或审批答复。

主会话退出时负责关闭进程组并清理所属任务和报告。Pi 重载时可保留任务。借用原生会话的 MCP 挂载断开后，宿主仍负责最终清理，包括重载后尚未调用过的任务。

工具参数、等待时间与分页示例见[跨 Harness 委派](../guides/cross-harness-workers.md)。
