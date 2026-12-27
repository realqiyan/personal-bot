# 工具与执行能力

## 工作区共享 MCP 工具

在工作区运行 `pbot mcp list` 查看共享服务。使用 `pbot mcp add` 和 `pbot mcp remove` 更新清单。配置保存在 `.pbot/mcp.json`，凭据可以通过 `${ENV_VAR}` 从启动进程的环境读取。[配置示例与功能开关](workspace-configuration.md)

- **Pi** 原生挂载共享服务，默认通过 `codemode` 的 `api("服务名")` 发现工具，用 `tools` 调用。主会话的 `pbot` 搜索和委派工具保持 `direct`。[Pi 工具入口](../hosts/pi.md#原生-mcp统一-mcp-与技能)
- **dsh** 原生挂载共享服务，可直接调用对应工具。
- **插件宿主和其他 MCP 客户端** 调用 `shared_tool_discover` 列出服务，再传入 `server` 读取服务说明和工具参数。将所选的 `server`、`tool` 和 `arguments` 交给 `shared_tool_call`。工具失败时检查返回的 `isError` 与内容。HTTP 会话过期后，下次调用会重新连接；重试前先确认前次操作的结果。
- **ACP worker** 从执行工作区取得启用的服务。通用 ACP 程序按声明的传输能力接收服务描述，Pi 和 dsh 的受管成员使用原生挂载。

宿主专用或需要交互式认证的服务可直接在宿主的 MCP 配置中管理。将同一服务配置在一个位置即可。外部系统的接入方法见 [tool-connections](../../resources/skills/tool-connections/SKILL.md)。

## 任务、资料与权限

| 需要 | 使用入口 |
| --- | --- |
| 运行项目脚本或第三方 CLI | 使用宿主提供的 shell、项目解释器与原生 CLI profile |
| 搜索工作区文档与消息归档 | 通过统一工具 `workspace_search`（或 `pbot search`）分组检索文档与历史对话，文档按路径和行号读取原文，历史对话按需用 `workspace_thread` 沿真实分支回读。[搜索与消息归档指南](messages.md) |
| 委派给另一个 Harness | `worker_*` 工具。[跨 Harness 委派](cross-harness-workers.md) |
| 选择工具、查用法和数据口径 | 按 `tools/AGENTS.md` 选工具，在 `tools/<id>/GUIDE.md` 中维护用法和数据口径。工作区技能放在 `.pbot/skills/<name>/SKILL.md`。[模型上下文](../architecture/model-context.md) |
| 限定执行权限 | 在实际工具、服务端、凭据或宿主沙箱中设置权限，任务范围和需要的人工确认由用户与协调者决定 |
