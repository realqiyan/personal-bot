# ACP worker 设计

主会话通过 `worker_*` 或 Pi/dsh 的 `/pbot worker` 发起委派。[MCP 运行时](mcp.md)负责工作区门控和工具分派。[WorkerSessions](../../src/extension/mcp/worker-sessions.ts)持有协调者会话 ID、各控制工作区的服务和等待中的工具调用。[AgentService](../../src/services/agents/agent-service.ts)管理实例所有权、投递与恢复，独立 [ACP 子进程](../../src/extension/acp/worker.ts)与目标 harness 通信。

## 发现模板与选择后端

主工作区拥有 `.pbot/worker/templates.json`。文件按稳定 ID 保存助手职责以及用于创建实例的参数。读取时逐项校验，返回按 ID 排序的有效模板和无效项的错误。缺少清单时返回空列表，整份清单无法解析时发现调用返回工具错误。协调者角色仅使用可读的成员摘要，派发时重新发现并将 `create` 传给创建工具。[模板格式与示例](../guides/cross-harness-workers.md#自定义-worker-模板)

创建操作要求执行目录存在。已启用的执行目录提供自己的 ACP 配置。普通目录从主工作区取得启动配置，自身的显式停用或无效配置会阻止启动。实例记录保存解析后的可执行程序、参数、环境覆盖、权限策略以及模型选项，恢复使用同一启动设置。模型认证和原生会话文件归目标 harness。[工作区与模型上下文](model-context.md)

标准 ACP v1 程序可通过工作区的 `acp` 配置接入。后端名称和别名通过 [AcpHarnessRegistry](../../src/integrations/acp/registry.ts) 解析。需要声明原生能力或定制启动、模型选择和回答提取时，实现 [AcpHarnessAdapter](../../src/model/acp.ts) 并在注册表登记。自行加载根目录 `AGENTS.md` 的适配器声明 `nativeRootAgents`，其余标准后端在执行目录启用提示时从 worker 上下文取得根文件。Pi/dsh 使用自己的受管成员入口。Claude 的适配器解析原生配置，其余标准预设可复用通用适配器。

### CLI 解析与发现

`AcpHarnessAdapter.cli` 声明目标是原生 ACP 程序，或给出适配器调用的 CLI 名称、路径变量和可选的自带程序定位方法。无此声明的自定义后端沿用自己的启动命令。[启动参数解析](../../src/integrations/acp/launch.ts)在模型探测和实例创建中共用[同一选择规则](../../src/integrations/acp/cli.ts)。选择外部 CLI 后，仅把它的绝对路径合入已有的环境覆盖。恢复时复用该路径，未记录路径的实例按相同规则解析。Pi 的受管入口将实际 CLI 传给启动脚本，模型探测直接使用该 CLI。

只有 `worker_discover` 的 `backends` 查询会读取 CLI 版本。Node 脚本与 npm 包的 `bin` 入口匹配时读取该包版本。需要执行 `--version` 时，pbot 独立地从宿主环境和默认适配器定位 CLI，核对路径一致且在工作区之外，再用受限环境查询。工作区单独指定的程序不会因版本查询而执行。自带程序的路径由适配器按其安装布局定位，仅供诊断。诊断失败不改变启动选择。[使用说明](../guides/workspace-configuration.md#选择目标-cli)

## 受派助手的共享工具

[ACP worker](../../src/extension/acp/worker.ts) 根据执行工作区的 `features.mcp` 和共享服务清单准备工具。验证启动、工作区未启用或助手没有可用服务时，跳过挂载。标准 ACP 对端在新建、恢复或加载会话时通过 `mcpServers` 收到一个 `pbot` stdio 入口。该入口在本地连接下游 stdio 和 Streamable HTTP 服务。对端只需要支持 stdio。

由成员扩展负责挂载的适配器声明 `mountsPbotMcp`，避免在 ACP 会话重复注册。Pi 通过[成员入口](../../src/extension/hosts/pi/acp-member.ts)注册，dsh 使用标准 ACP 挂载。两种路径共用[挂载参数](../../src/extension/mcp/mount.ts)，以 `PBOT_SUBAGENT_RUN_ID` 标识助手、`PBOT_WORKSPACE_ROOT` 绑定执行目录。工具白名单由 [MCP 桥接层](mcp.md#下游服务与连接归属)按请求执行，独立于 ACP 权限请求的 `permission` 策略。

## 实例所有权和持久化

| 标识或文件 | 用途 |
| --- | --- |
| `workerId` | 指向控制目录内的实例。服务同时核对控制工作区、父会话 ID 和发布兼容线 |
| `generation` | 每次启动分配。收件、运行状态、交互和最终回答按代次校验 |
| `worker.json`、`state.json` | 前者保存所有权、实际执行目录、启动配置、进程身份、投递序号及停止标志。后者记录握手结果、原生会话 ID、模型选择、活动和领取状态 |
| 消息 ID 与周期 ID | 每条入队消息有自己的 `requestId`。执行周期以 `cycleId` 标识所消费的消息，周期完成时发布回答与最终状态 |
| 交互 ID | 每个权限、表单或 URL 请求有独立 ID。工具结果在 `pendingRequests[].requestId` 中返回它，`worker_reply` 用它选择要答复的交互 |
| `output.json` | 默认读取的最近一轮输出。活跃的同步调用在实例目录临时登记所等的消息，完成时取得该消息的报告，调用返回或取消时释放登记。可分页的长报告还按周期保留到实例清理，供后续页使用 |

控制文件默认位于控制工作区的 `.pbot/worker/runtime/<workerId>/`。执行目录没有配置时，控制记录保存在主工作区，记录中的 `workspace` 指向实际执行位置。原生宿主向 MCP 传递控制目录与会话 ID。旧记录省略 `ownerWorkspace` 时按记录中的 `workspace` 解释归属。原生两端可以从共享控制目录中按会话和兼容线重新定位实例的控制工作区，用对应目录的当前配置校验操作。默认发现列出本会话仍允许访问的实例，显式指定工作区时只查该工作区。

## 从派发到完成

1. 创建实例时，服务在短控制锁内分配标识和启动代次。子进程在执行目录启动 ACP 对端，完成协议握手、新建会话和可选的模型、思考深度配置。
2. `worker_send` 把消息排入实例收件箱。子进程按序领取后执行，原生 Pi/dsh 成员按代次及消息 ID 写回最终回答，其他 harness 从 ACP 输出收集回答。
3. 工作区的 `ask` 策略将 ACP 权限选项转发给协调者。显式配置的 `allow`、`deny` 由子进程应用。表单和 URL 确认也经交互文件交换。回复校验选项或内容，再恢复对应任务。
4. 派发和答复默认等待本次任务的终态或待答交互。并发调用按消息归属匹配结果。显式后台派发与超时后的查询通过 `worker_result` 读取最新任务。取消 MCP 调用会结束观察，已入队的工作继续执行。
5. `worker_close` 请求停止，子进程取消在途工作并释放 ACP 连接。具备恢复能力的会话在后续派发时先校验原生会话，再开始新代次。前代已领取且结果未知的输入记为中断，恢复只投递新输入。主会话退出时关闭进程组并清理所属控制记录。Pi 重载可保留实例供同一会话重新连接。原生挂载的 stdio 连接退出时把实例留给宿主，主会话最终退出时按控制目录和会话 ID 回收，包括重载后尚未再次调用的实例。

工具参数、等待时间与分页示例见[跨 Harness 专家调度](../guides/cross-harness-workers.md)。
