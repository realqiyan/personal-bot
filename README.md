# Personal Bot

English | [简体中文](README.zh-CN.md) | [Changelog and workspace migration prompt](CHANGELOG.md)

Personal Bot lets Pi, dsh, Claude Code, Antigravity, Codex, and Qoder CLI share a workspace. You can pick up a project in another host, find a decision from a previous conversation, or delegate a task to a named assistant.

## Install and enable a workspace

On Linux or macOS, install Node.js 22.19 or later, npm, and your target host. For dsh, use Node.js 24.9 or later and pnpm. For example, to use Pi, run the following from the root of the workspace you want to enable.

```sh
npm install -g personal-bot
pbot install pi
pbot init
pbot status
```

- Replace `pi` with your host name. Supported names are `pi`, `dsh`, `claude`, `antigravity`, `codex`, and `qoder`. Use `pbot install all` to install for all detected hosts. To run the CLI on demand, substitute `npx --yes personal-bot@latest` for `pbot`.
- `pbot init` enables the workspace in `.pbot/config.json`, creates missing material directories, and adds `AGENTS.md` at the workspace root if it is missing. All hosts share this setup.
- Open a new host session at this root. In an open Pi session, use `/reload`. For dsh, launch the default installation profile with `dsh --profile pbot` and select the workspace in the UI. In Codex, review and trust the plugin hooks in `/hooks`.
- For other MCP clients, register a stdio server named `pbot` with command `pbot` and argument `mcp`. Configure the client to send the enabled workspace as its single MCP root, or set the server environment variable `PBOT_WORKSPACE_ROOT` to that directory’s absolute path.

The host guides cover native installation, in-session commands, and desktop setup. Detailed guides are in Chinese. [Pi](docs/hosts/pi.md) · [dsh](docs/hosts/dsh.md) · [Claude Code](docs/hosts/claude-code.md) · [Antigravity](docs/hosts/antigravity.md) · [Codex and Qoder](docs/hosts/codex-qoder.md)

## Architecture

**Workspace integration.** The workspace holds project materials, skills, shared MCP server definitions, and conversation history. Pi and dsh integrate through native extensions. Claude Code, Antigravity, Codex, and Qoder CLI use plugin hooks. When you switch hosts, the new session can read the same project instructions and look up earlier conversations. [How hosts load workspace context](docs/architecture/model-context.md)

**Cross-host delegation.** The coordinating session delegates through the `worker_*` tools served by `pbot mcp`. Personal Bot uses ACP v1 to start an independent session in the target host and return its results. That session uses the target host's credentials, model, and tools. Each host manages its own native subagents and teams. [Module designs and cross-host flows](docs/architecture/design.md)

## Use an existing workspace

Run `pbot status` in the workspace root shown in your session context as `workspaceRoot`. From a subdirectory or another location, use `pbot status --workspace "/absolute/path/to/workspace"`. Use that same root for subsequent workspace commands.

| Task | Where to start |
| --- | --- |
| Resume a project | Look up the project name in `AGENTS.md` at the workspace root and open the linked project. If it has no entry, search by topic or deliverable name. |
| Search workspace knowledge and past conversations | Use the `pbot` MCP tool `workspace_search` in any host (or `pbot search "review decision"` from a terminal) to find documents and conversations. Review matches and nearby messages in branch order. Pass `read` to `workspace_thread` or `pbot message thread` to read the exchange around the match within the same time window. Use `full: true` or `--full` for archive paths and turn IDs. Run `pbot search setup` to preview semantic search and startup refresh settings. [Search and messages](docs/guides/messages.md) |
| Use a shared MCP tool | In Pi or dsh, call the tool listed by the host. In other hosts, use `shared_tool_discover` to list servers, specify `server` to see its tools and parameters, then use `shared_tool_call`. Run `pbot mcp list` to see which servers the workspace has registered. [Connect a shared MCP server](docs/guides/workspace-configuration.md#统一工作区-mcp-配置pbotmcpjson) |
| Share a reusable procedure | Save a Personal Bot workspace skill in `.pbot/skills/<name>/SKILL.md`. File deliverables under the linked project according to its instructions. [Workspace skills and tools](docs/guides/capabilities.md) |

### Delegate to a named assistant

Suppose the user asks Payments Reviewer to review a refund change. In the coordinating session, use the following MCP tools.

1. Call `worker_discover({"target":"templates"})`. Find Payments Reviewer by name and responsibility, then pass its `create` arguments to `worker_create`. If the user specifies a host directly, such as Codex, use `worker_create({"backend":"codex"})`.
2. Pass the returned `workerId` to `worker_send`. Include the context, paths, scope, and deliverable in `message`. For example, “Review the uncommitted changes in `src/refunds/` for duplicate refund risks. Report file locations and triggering conditions. Leave the files as they are.”
3. By default, the call waits quietly for the result or a request for input or authorization. When it returns `needsResponse`, show the request to the user and submit their decision with `worker_reply`. To work in parallel, dispatch with `waitMs: 0` and collect the result later with `worker_result`.
4. Read the report. If it includes `nextOffset`, pass the returned `cycleId` and use `nextOffset` as the `offset` in `worker_result` for the next page. Use `worker_send` for follow-up questions and `worker_close` when the task is complete.

Use `worker_discover({"target":"backends"})` to check local targets. To set up a new target, install its ACP program and configure the target host's authentication. Pi and dsh also accept `/pbot worker` commands in chat. [Backend setup, worker templates, and examples](docs/guides/cross-harness-workers.md)

## Configure, upgrade, or disable

- Set `prompts`, `skills`, `mcp`, `messages`, `workers`, or `search` under `features` in `.pbot/config.json` to turn individual features on or off. Each defaults to `true`. Set `"enabled": false` to disable Personal Bot in this workspace and keep its materials. [Workspace configuration](docs/guides/workspace-configuration.md)
- Run `pbot doctor` to inspect the workspace and host installations. Run `pbot upgrade` to update the CLI and installed plugins. Use `--hosts` to select which hosts to update, for example `pbot upgrade --hosts codex`. [Upgrade options](docs/guides/workspace-configuration.md#安装与统一升级多宿主插件)

For the default installation, run the removal commands from the same workspace. If you selected a different scope or dsh profile, use it for removal. Workspace materials and archived messages stay in the workspace.

| Component | Removal |
| --- | --- |
| Pi | `pi remove --local npm:personal-bot` |
| dsh | Stop the service, then run `dsh plugin --profile pbot remove personal-bot` |
| Claude Code | `claude plugin uninstall personal-bot@personal-bot --scope project` |
| Antigravity | Remove the project plugin directory `.agents/plugins/personal-bot/`. For a user installation, run `agy plugin uninstall personal-bot`. |
| Codex | `codex plugin remove personal-bot@personal-bot` |
| Qoder CLI | `qodercli plugin uninstall personal-bot@personal-bot --scope project` (add `--keep-data` to retain plugin data) |
| Other MCP clients | Remove the `pbot` server from the client configuration |
| Global CLI | `npm uninstall -g personal-bot` |

[Documentation index](docs/README.md) · [Contributor guide](AGENTS.md) · [MIT license](LICENSE) · [Disclaimer](DISCLAIMER.md#english)
