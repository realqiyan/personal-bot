# MCP 服务与工具桥接

每个连接到 Personal Bot 的 MCP 客户端拥有一个 stdio 服务进程。宿主和 CLI 均启动同一构建入口 `lib/extension/mcp.js`。`src/mcp.ts` 将标准输入交给 [stdio 传输层](../../src/extension/mcp/stdio.ts)。传输层读取按行分隔的 JSON-RPC 请求，按请求 ID 返回结果，同时允许其他调用、取消通知和根目录查询通过同一连接。

## 工作区绑定与发现

固定挂载使用宿主适配器提供的根目录或 `PBOT_WORKSPACE_ROOT`。依赖客户端提供根目录的挂载，在客户端声明 roots 能力并完成初始化后，每次列出或调用工具都会请求 `roots/list`。只有唯一的本地文件 URI 可以绑定。根目录变更通知会使未完成的根查询失效，并通知客户端重新发现工具。独立客户端可通过 `pbot mcp --standalone` 开启显式选择工作区的模式。

`@host` 优先采用宿主挂载提供的身份。没有宿主标识时，服务将初始化请求中的 `clientInfo.name` 与已注册的 ACP 后端及别名匹配。无法匹配时，使用 `@host` 的请求会提示显式指定后端。身份解析不改变工作区绑定和功能开关。

[运行时](../../src/extension/mcp/runtime.ts) 在绑定的根读取启用状态与功能开关。无法绑定或工作区未启用时返回空工具列表。独立模式公布可选工具，每次执行时校验选定的工作区。主会话显式指定其他工作区时，协调者工作区和实际控制工作区均须允许该功能。[工作区配置](../guides/workspace-configuration.md)

[工具契约](../../src/extension/mcp/tool-contract.ts) 汇总三组能力，用各组的工具定义检查调用字段。`initialize` 的 `instructions` 在一行中概括当前启用的能力和工具名。[Codex 0.180.0 的延迟加载摘要](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/context/world_state/tools.rs#L30-L154) 只取服务说明首行，每个命名空间最多 250 个字符，所有命名空间共用 4 KiB。工具自身也说明适用场景和关键参数，供直接声明工具的宿主使用。

| 能力和开关 | 对外工具 | 职责 |
| --- | --- | --- |
| [Worker](../../src/extension/mcp/worker-tools.ts) · `workers` | `worker_list`、`worker_send`、`worker_result`、`worker_reply`、`worker_cancel` | [输入边界](../../src/extension/mcp/worker-input.ts)校验创建与追问的参数组合。`WorkerSessions` 从当前清单选模板，确定任务的 `workspace`、后端和固定模型设置。`AgentService` 按会话管理任务、按轮次收取报告。[委派设计](acp.md) |
| [Tools](../../src/extension/mcp/shared-tools.ts) · `mcp` | `shared_tool_discover`、`shared_tool_call` | 分层查询工作区共享服务，按服务名、工具名和参数调用。下游工具的数据和副作用归下游服务。 |
| [Search](../../src/extension/mcp/search.ts) · `search` | `workspace_search`、`workspace_thread` | 统一检索工作区文档和跨宿主消息归档，与 CLI 共用分组预览和 `full` 完整结果。按真实分支时间线回读单场对话。[搜索与消息归档](../guides/messages.md) |

`tools/list` 根据当前工作区与调用身份返回各组的工具定义。语义查询可访问外部嵌入服务，分支回读只访问本地归档。显式选择工作区时，搜索与回读的 `read` 和 `next` 携带解析后的 `workspace`，续读仍执行工作区开关校验。工具参数、配置、执行错误以及下游工具报告的失败通过 `isError: true` 返回。JSON 解析、无效 JSON-RPC 请求和不支持的协议方法通过 JSON-RPC 错误返回。

## 下游服务与连接归属

[桥接层](../../src/extension/mcp/bridge.ts) 持有下游连接。列服务时只读 `.pbot/mcp.json`，展示服务名、简介、传输方式与状态。指定服务后才展开环境变量、握手并发起请求。已知用法的调用直接发送 `tools/call`，返回服务名、工具名、`content`、`isError` 以及下游提供的 `structuredContent`。

[工具目录](../../src/extension/mcp/catalog.ts) 逐页读取下游 `tools/list`，按权限和关键词筛选后分页。列表只返回名称和简介，读到下一条匹配项即可返回 `nextOffset`。精确查询找到指定工具便返回其完整定义。服务配置和工具定义分别在读取配置与下游响应时校验。[调用契约](../guides/capabilities.md#工作区共享-mcp-工具)

受派助手的挂载仅提供 Tools，执行入口拒绝其他组和显式 `workspace`。桥接层每次读取服务项的 `workerTools`，在连接前检查指定工具的权限，列工具时也应用同一白名单。受限列表省略可能提及其他工具的下游服务指令。[ACP 成员挂载](acp.md#受派助手的共享工具)

- **stdio** 以基础系统环境和该服务显式声明的 `env` 启动子进程，避免共享挂载中的其他服务凭据随环境传入。以独立序号匹配响应，处理下游 ping。子进程退出时结束所有挂起的调用。
- **Streamable HTTP** 通过 POST 发送 JSON-RPC，读取 JSON 或 SSE 事件。在请求流中处理下游 ping，并在收到匹配的结果后结束该次读取。服务发放的会话 ID 随后续请求发送。会话返回 404 后，本次调用报告失败，下次调用建立新会话。对有副作用的工具是否重试由调用方决定。
- 相同工作区、服务名和解析后配置共享握手与连接。并发调用各自持有连接至完成。配置变化时，新调用建立新连接，旧调用在原连接上完成。发现和调用都会回收已删除、停用或当前身份无法访问的服务。
- 请求取消结束相应的下游等待。worker 已收到的消息由 worker 生命周期管理。正常输入结束时，stdio 服务允许有限时长的调用完成，并结束默认的无期限 worker 等待。输入中断或服务关闭时回收下游 stdio 子进程，并尝试以 HTTP DELETE 关闭下游 HTTP 会话。
- 独立 stdio 服务退出时清理所属任务和执行进程。Pi/dsh 的 stdio 挂载借用宿主会话，挂载断开后任务可供宿主继续使用。原生主会话最终退出时负责回收所属任务和进程。[任务归属](acp.md#任务归属和持久化)

宿主原生配置的 MCP 独立于工作区共享清单。Pi、dsh 的主会话和各插件宿主通过同一组 `shared_tool_*` 入口访问工作区工具。[宿主接入](extensibility.md)
