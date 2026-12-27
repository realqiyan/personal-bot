---
name: tool-connections
description: 接入或排查 CLI 和 MCP，选择工作区或宿主配置，并更新工具手册。
---

# CLI 与 MCP 接入

沿用工作区现有的工具索引和手册，默认位置为 `tools/AGENTS.md` 和 `tools/<id>/GUIDE.md`。CLI 沿用现有登录和 profile，按已安装版本的子命令 `--help` 核对参数。

## 确定 MCP 放在哪里

先查工作区和宿主已配置的服务，复用已有接入。一个服务只登记一处。

- 给当前工作区的多个宿主和受派助手共用，写入 `.pbot/mcp.json`。适合能接受并发连接、通过 stdio 或 Streamable HTTP 提供工具调用的 MCP 服务。
- 跨项目通用的工具，或依赖宿主浏览器 OAuth、配套插件、MCP resources/prompts、主动通知或独占本地资源的服务，使用宿主原生配置。需要宿主按单个工具审批或用户明确要求绑定宿主时，也用原生入口。

范围明确就按该范围配置。两处都适用、用户意图不清时，先问要给当前工作区共用还是绑定宿主。

## 工作区共享 MCP

将 `<workspaceRoot>` 换成工作区根目录。`pbot mcp add` 新建或替换同名服务，`pbot` 是保留服务名。为 stdio 服务用 `--env` 显式转发所需变量，为 HTTP 服务用 `--header` 配置请求头。给命令参数加单引号，保留字面量 `${TOKEN}` 供连接时读取。

```sh
pbot mcp list --workspace "<workspaceRoot>"
pbot mcp add <name> --workspace "<workspaceRoot>" --env 'KEY=${TOKEN}' --cwd . -- <command> [args...]
pbot mcp add <name> --workspace "<workspaceRoot>" --url <url> --header 'Authorization=Bearer ${TOKEN}'
pbot mcp remove <name> --workspace "<workspaceRoot>"
```

终端没有 `pbot` 时，用 `npx --yes --ignore-scripts personal-bot` 运行相同子命令。服务改动在下次调用 `shared_tool_discover` 或 `shared_tool_call` 时生效。

需要限制受派助手时，在 `.pbot/mcp.json` 的 `mcpServers.<name>.workerTools` 中列出允许的工具原名。空数组表示只供主会话使用，省略时允许全部工具。

配置引用的环境变量要在启动宿主前设置。引用了新的变量后，Pi 执行 `/reload`，dsh 打开新会话。Codex 还要在用户配置或受信任项目的 `.codex/config.toml` 中按名称转发变量，然后重启 Codex。这项配置要求终端能直接运行 `pbot`，`env_vars` 填配置中实际引用的变量名：

```toml
[mcp_servers.pbot]
command = "pbot"
args = ["mcp"]
env = { PBOT_HOST = "codex" }
env_vars = ["TOKEN"]
```

## 宿主原生 MCP

- Pi 用 `pi mcp add <name> --local ...` 配置当前项目，全局配置省略 `--local`。用 `/reload` 重新加载，用 `/mcp` 查看状态。
- dsh 使用原生界面或 profile 配置，先确认该 profile 的使用范围。
- Claude Code 的项目级 HTTP 服务用 `claude mcp add --scope project --transport http <name> <url>`，在会话的 `/mcp` 中核对认证。
- Codex 用 `codex mcp add`、`codex mcp list` 和 `codex mcp remove` 管理服务。
- Antigravity 的全局服务用 `agy mcp add <name> <commandOrUrl> [args...]` 注册，用 `agy mcp list` 查看，删除用 `agy mcp remove <name>`。
- 其他宿主使用其原生 MCP 命令或配置入口。

用一个能覆盖本次需求的只读查询验证接入。在工具索引中登记能力和适用场景，在手册中更新接入位置、适用版本，以及原生帮助未说明的数据口径和限制。
