# 工具与执行能力

## 工作区共享 MCP 工具

在工作区运行 `pbot mcp list` 查看共享服务。使用 `pbot mcp add` 和 `pbot mcp remove` 更新清单。配置保存在 `.pbot/mcp.json`，凭据可以通过 `${ENV_VAR}` 从启动进程的环境读取。[配置示例与功能开关](workspace-configuration.md)

各宿主通过同一个 `pbot` 服务访问工作区共享工具。已知服务、工具和参数时，可以直接调用 `shared_tool_call`。需要查用法时，按下表选择查询范围。示例假设工作区有一个名为 `docs` 的文档服务。

| 需要 | 调用示例 | 结果 |
| --- | --- | --- |
| 查看工作区服务 | `shared_tool_discover({})` | `servers` 列出服务名、传输方式、启用状态和简介 |
| 查找工具 | `shared_tool_discover({server: "docs", query: "文档"})` | `tools` 列出匹配的工具名和简介 |
| 确认单个工具的参数 | `shared_tool_discover({server: "docs", tool: "read"})` | `tool.inputSchema` 给出完整参数定义 |
| 调用工具 | `shared_tool_call({server: "docs", tool: "read", arguments: {id: "42"}})` | 下游工具的内容、可选结构化结果和 `isError` |

列表支持 `query`，按名称或完整说明做不区分大小写的子串匹配。每页默认 20 条，`limit` 最多 50 条。返回 `nextOffset` 时保留原查询条件，将它作为 `offset` 传入。指定 `tool` 时只需 `server` 和精确工具名。

受派助手只能访问执行工作区允许的共享工具。配置范围见 [workerTools](workspace-configuration.md#统一工作区-mcp-配置pbotmcpjson)。如果 HTTP 会话过期，下次调用会重新连接。重试写入操作前先确认上一次的执行结果。

需要宿主交互式登录、原生资源或逐工具审批的服务，使用宿主自己的 MCP 配置。

## 任务、资料与权限

| 需要 | 使用入口 |
| --- | --- |
| 运行项目脚本或第三方 CLI | 使用宿主提供的 shell、项目解释器与原生 CLI profile |
| 搜索工作区文档与消息归档 | 通过统一工具 `workspace_search`（或 `pbot search`）分组检索文档与历史对话，文档按路径和行号读取原文，历史对话按需用 `workspace_thread` 沿真实分支回读。[搜索与消息归档指南](messages.md) |
| 委派给另一个 Harness | `worker_*` 工具。[跨 Harness 委派](cross-harness-workers.md) |
| 选择工具、查用法和数据口径 | 按 `tools/AGENTS.md` 选工具，在 `tools/<id>/GUIDE.md` 中维护用法和数据口径。工作区技能放在 `.pbot/skills/<name>/SKILL.md`。[模型上下文](../architecture/model-context.md) |
| 限定执行权限 | 在实际工具、服务端、凭据或宿主沙箱中设置权限，任务范围和需要的人工确认由用户与协调者决定 |
