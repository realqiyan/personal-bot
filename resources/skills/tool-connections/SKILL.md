---
name: tool-connections
description: 接入或排查 CLI 和 MCP，维护工作区工具索引与手册时使用。
---

# CLI 与 MCP 接入

CLI 用已安装版本的子命令 `--help` 核对参数，沿用已有登录和 profile。下文 `pbot` 命令在终端未安装时，均可用 `npx --yes --ignore-scripts personal-bot` 替代。

## 选择 MCP 接入位置

在工作区根目录运行 `pbot mcp list`，同时查看宿主原生配置。复用已有接入，每个服务只登记一处。

- 当前工作区的多个宿主或受派助手共用，且服务支持并发连接（stdio 或 Streamable HTTP 工具调用）时，选工作区共享 MCP。
- 跨项目共用、绑定单一宿主，或依赖宿主登录、逐工具审批、配套插件、MCP 资源/提示词、主动通知或独占本地资源时，选宿主原生 MCP。

两者都适用且范围不明时，先问用户希望在哪些工作区和宿主使用。

## 工作区共享 MCP

先用 `pbot status` 核对工作区已启用且 `features.mcp` 开启（默认开启）。`pbot` 为保留服务名；`add` 会替换同名服务并保留原有 `workerTools`，其他需保留的选项要一并传入。

按传输类型选一条命令，用 `--description` 写明用途方便筛选；需先配置再启用时加 `--disabled`。凭据用单引号保留 `${TOKEN}` 变量引用，不写明文：

```sh
pbot mcp add <name> --description '<用途>' --env 'API_KEY=${TOKEN}' -- <command> [args...]
pbot mcp add <name> --description '<用途>' --url <url> --header 'Authorization=Bearer ${TOKEN}'
```

移除服务用 `pbot mcp remove <name>`。

### 转发环境变量

所有宿主都需在启动前于环境中设置配置引用的变量；若变量当时未设置，导出后重启宿主。受派助手的共享 MCP 环境变量由发起方宿主环境自动转发，无需单独为目标后端配置。

变量已在宿主环境中、仅在 `.pbot/mcp.json` 新增了变量引用时：

- Claude Code、Qoder CLI、Antigravity：下次调用自动读取，无需重启。
- Pi：执行 `/reload`；dsh：打开新会话。
- Codex：在受信任项目的 `.codex/config.toml`（项目独用；未受信任项目不生效）或 `~/.codex/config.toml`（跨项目共用）中，将变量名加入 `[mcp_servers.pbot]` 的 `env_vars` 后重启。若尚无该段，先用 `codex plugin list -m personal-bot --json` 核对插件版本并确保终端可运行同版 `pbot`（否则先安装或升级全局 `personal-bot`），再用下方配置覆盖插件入口；重启后用 `codex mcp list --json` 核对 `env_vars`：

```toml
[mcp_servers.pbot]
command = "pbot"
args = ["mcp"]
env = { PBOT_HOST = "codex" }
env_vars = ["TOKEN"]
tool_timeout_sec = 86400
```

### 限制受派助手

在助手执行工作区的 `.pbot/mcp.json` 中设置 `mcpServers.<name>.workerTools`（省略允许全部工具，空数组 `[]` 仅主会话可用，数组内填允许的工具原名）。

新服务需限制工具时，先用 `--disabled` 登记并完成上方环境变量转发：

- 已知工具原名：写入 `mcpServers.<name>.workerTools` 后将 `enabled` 改为 `true`。
- 未知工具原名：先设 `workerTools: []` 并将 `enabled` 改为 `true`，在主会话用 `shared_tool_discover` 查出原名后再填入名单。

## 宿主原生 MCP

- Pi：`pi mcp add <name> --local ...`（全局省略 `--local`），`/reload` 重载，`/mcp` 查状态。
- dsh：在原生界面或 profile 中配置，先确认 profile 作用域。
- Claude Code、Codex、Qoder CLI、Antigravity：分别用 `claude mcp`、`codex mcp`、`qodercli mcp`、`agy mcp`，按 `add --help` 核对传输方式与作用域；Claude Code 可在会话内用 `/mcp` 核对认证。

## 验证与维护手册

共享服务修改后，在主会话用 `shared_tool_discover` 指定 `server` 验证连接，再用 `shared_tool_call` 做一次只读查询。主会话不受 `workerTools` 限制，能看到全部工具属正常现象；需核实白名单生效时，可派受派助手调 `shared_tool_discover` 检查可见工具。若只有受派助手看不到，核对助手的执行工作区和 `workerTools`。此前工作区没有向助手开放任何共享服务、首次开放后，需新建任务（或待旧任务空闲重启后再追问）才会挂载。

最后更新工具索引（默认 `tools/AGENTS.md`）记录能力与适用场景，并在工具手册（默认 `tools/<id>/GUIDE.md`，`<id>` 为索引中的工具或服务名）补充接入位置、适用版本以及原生帮助未说明的数据口径与限制。
