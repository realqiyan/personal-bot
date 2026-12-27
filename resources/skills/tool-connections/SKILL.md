---
name: tool-connections
description: 接入或排查 CLI 和 MCP，维护工作区工具手册。
---

# CLI 与 MCP 接入

CLI 沿用已有登录和 profile，用已安装版本的子命令 `--help` 核对参数。

## 选择 MCP 接入位置

在工作区根目录运行 `pbot mcp list`，并查看宿主配置。复用已有接入，每个服务只登记一处。终端没有 `pbot` 时，用 `npx --yes --ignore-scripts personal-bot` 运行相同子命令。

- 当前工作区的多个宿主或受派助手共用时，选工作区共享 MCP。服务需支持并发连接，通过 stdio 或 Streamable HTTP 提供工具。
- 跨项目使用或指定宿主时，选宿主原生 MCP。依赖宿主登录、逐工具审批、配套插件、MCP 资源或提示词、主动通知，或需独占本地资源的服务也用原生配置。

两种方式都适用且范围不明时，问用户希望在哪些工作区和宿主使用。

## 工作区共享 MCP

用 `pbot status` 核对工作区和 `features.mcp`（默认开启）。`pbot` 是保留服务名。`add` 会替换同名服务，保留原有的 `workerTools`，其他要保留的设置需一并传入。

按服务类型选一条命令，用 `--description` 写明用途，方便按关键词查找。需要凭据时，stdio 用 `--env` 转发变量，HTTP 用 `--header` 设置请求头。单引号保留 `${TOKEN}` 这样的变量引用。

```sh
pbot mcp add <name> --description '<用途>' --env 'API_KEY=${TOKEN}' -- <command> [args...]
pbot mcp add <name> --description '<用途>' --url <url> --header 'Authorization=Bearer ${TOKEN}'
```

移除服务用 `pbot mcp remove <name>`。

### 限制受派助手

在助手执行工作区的 `.pbot/mcp.json` 中设置 `mcpServers.<name>.workerTools`，列出允许的工具原名。空数组只允许主会话使用，省略时允许全部工具。新服务需要限制时，先用 `--disabled` 登记，设好名单再将 `enabled` 改为 `true`。

### 转发环境变量

启动宿主前设置配置引用的变量。新增变量引用后，Pi 执行 `/reload`，dsh 打开新会话。

Codex 在用户配置或受信任项目的 `.codex/config.toml` 中，将实际变量名加入 `[mcp_servers.pbot]` 的 `env_vars`，然后重启。没有该配置段时，用下面的完整配置覆盖插件入口，确保终端能直接运行与插件匹配的 `pbot`。

```toml
[mcp_servers.pbot]
command = "pbot"
args = ["mcp"]
env = { PBOT_HOST = "codex" }
env_vars = ["TOKEN"]
tool_timeout_sec = 86400
```

## 宿主原生 MCP

- Pi 用 `pi mcp add <name> --local ...` 配置当前项目，全局配置省略 `--local`。用 `/reload` 重新加载，用 `/mcp` 查看状态。
- dsh 用原生界面或 profile 配置，先确认 profile 的使用范围。
- Claude Code 的项目级 HTTP 服务用 `claude mcp add --scope project --transport http <name> <url>`，在会话的 `/mcp` 中核对认证。
- Codex、Qoder CLI 和 Antigravity 分别用 `codex mcp`、`qodercli mcp` 和 `agy mcp`，按 `add --help` 核对参数和作用域。

## 验证接入

共享服务修改后，用 `shared_tool_discover` 指定 `server` 验证连接。只有受派助手看不到时，核对执行工作区和 `workerTools`。首次为助手启用共享服务后，新建或恢复助手会话。

从实际使用的入口做一次符合需求的只读查询，共享工具用 `shared_tool_call`。在工具索引中登记能力和适用场景，在手册中更新接入位置、适用版本，以及原生帮助未说明的数据口径和限制。
