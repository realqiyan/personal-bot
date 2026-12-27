# MCP 服务与工具桥接

每个连接到 Personal Bot 的 MCP 客户端拥有一个 stdio 服务进程。宿主和 CLI 均启动同一构建入口 `lib/extension/mcp.js`。`src/mcp.ts` 将标准输入交给 [stdio 传输层](../../src/extension/mcp/stdio.ts)。传输层读取按行分隔的 JSON-RPC 请求，按请求 ID 返回结果，同时允许其他调用、取消通知和根目录查询通过同一连接。

## 工作区绑定与发现

固定挂载使用宿主适配器提供的根目录或 `PBOT_WORKSPACE_ROOT`。依赖客户端提供根目录的挂载，在客户端声明 roots 能力并完成初始化后，每次列出或调用工具都会请求 `roots/list`。只有唯一的本地文件 URI 可以绑定。根目录变更通知会使未完成的根查询失效，并通知客户端重新发现工具。独立客户端可通过 `pbot mcp --standalone` 开启显式选择工作区的模式。

[运行时](../../src/extension/mcp/runtime.ts) 在固定或动态绑定的根读取启用状态与功能开关。无法绑定或工作区未启用时返回空工具列表。独立模式公布可选工具，每次执行时校验选定的工作区。绑定模式下显式指定其他工作区时，协调者工作区和实际控制工作区均须允许该功能。Pi 和 dsh 设置 `PBOT_NATIVE_WORKSPACE_MCP`，仅隐藏由宿主直接挂载的共享服务桥接工具。搜索和委派工具由 `pbot` 统一提供，互相独立。[工作区配置](../guides/workspace-configuration.md)

| 工具 | 消费方与数据归属 |
| --- | --- |
| `worker_*` | `WorkerSessions` 将调用交给 `AgentService`，按控制工作区和协调者会话查找实例。Pi/dsh 将会话 ID 和控制目录同时传给聊天命令及 MCP 挂载。实例和任务输出由 worker 模块持久化。[worker 操作](../guides/cross-harness-workers.md) |
| `shared_tool_discover`、`shared_tool_call` | 桥接层读取工作区所有的 `.pbot/mcp.json`，连接指定服务。下游工具的数据和副作用归下游服务。 |
| `workspace_search`、`workspace_thread` | 统一搜索门面并行调度工作区文档检索（词法 + 可选内置向量 RRF 融合，默认附更新日期）与跨宿主消息归档检索（同分支上下文、省略区间及回读参数），与 CLI 共用分组预览和 `full` 完整结果。`workspace_thread` 随 `features.search` 启用，按真实分支时间线回读单场对话。[搜索与消息归档](../guides/messages.md) |

[工具契约](../../src/extension/mcp/tool-contract.ts) 定义发现时公布的参数和运行时接受的字段。绑定模式下，主工作区与目标工作区都启用搜索时才可检索或回读对话。语义查询可访问外部嵌入服务，分支回读只访问本地归档。显式选择工作区时，搜索与回读的 `read` 和 `next` 携带解析后的 `workspace`，续读仍执行工作区开关校验。调用层将业务结果编码为 MCP 的文本内容；工具参数、配置、执行错误以及下游工具报告的失败通过 `isError: true` 返回。JSON 解析、无效 JSON-RPC 请求和不支持的协议方法通过 JSON-RPC 错误返回。

## 下游服务与连接归属

[桥接层](../../src/extension/mcp/bridge.ts) 负责创建和释放连接。列服务只读取清单。指定服务名后，桥接层按配置展开环境变量，完成握手并读取各页工具和服务说明。调用结果包含服务名、工具名、`content`、`isError` 以及下游提供的 `structuredContent`。

- **stdio** 按服务配置启动子进程，以独立序号匹配响应，处理下游 ping。子进程退出时结束所有挂起的调用。
- **Streamable HTTP** 通过 POST 发送 JSON-RPC，读取 JSON 或 SSE 事件。在请求流中处理下游 ping，并在收到匹配的结果后结束该次读取。服务发放的会话 ID 随后续请求发送。会话返回 404 后，本次调用报告失败，下次调用建立新会话。对有副作用的工具是否重试由调用方决定。
- 相同工作区、服务名和解析后配置共享握手与连接。并发调用各自持有连接至完成。配置变更时，新调用建立新连接，旧调用在原连接上完成。发现操作回收已删除或停用的服务。
- 请求取消结束相应的下游等待。worker 已收到的消息由 worker 生命周期管理。正常输入结束时，stdio 服务允许有限时长的调用完成，并结束默认的无期限 worker 等待。输入中断或服务关闭时回收下游 stdio 子进程，并尝试以 HTTP DELETE 关闭下游 HTTP 会话。
- 独立 stdio 服务退出时清理自己会话的 worker。Pi/dsh 的 stdio 挂载借用宿主会话，挂载断开后实例可供宿主继续使用。原生主会话最终退出时负责回收所属 worker。[ACP 实例所有权](acp.md#实例所有权和持久化)

Pi 和 dsh 的主会话与受管 ACP 成员由宿主原生挂载共享服务。Pi 的两个入口共用 [MCP 配置转换](../../src/integrations/hosts/pi/mcp.ts)，HTTP 和 stdio 均沿用 Pi 默认的 `codemode`。主会话单独以 `direct` 注册 `pbot`。其他 ACP worker 按对端支持的传输接收 `mcpServers`。[共享工具的使用入口](../guides/capabilities.md)
