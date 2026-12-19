import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { packageRoot } from "../../../common/paths.js";
import { pluginMcpWorkspaceRoot } from "../../../integrations/hosts/plugin-registry.js";
import type { WorkspaceMcpServer } from "../../../model/workspace-mcp.js";
import {
  readWorkspaceMcpConfig,
  removeWorkspaceMcpServer,
  upsertWorkspaceMcpServer,
} from "../../../services/workspace/workspace-mcp.js";
import { CliError, parseKeyValue, printJson, resolveCliWorkspace } from "../args.js";
import type { CliCommand } from "../types.js";

const mcpUsage = `用法
  pbot mcp [--standalone]
  pbot mcp list
  pbot mcp add <name> --url <url> [--header K=V]... [--description <说明>] [--timeout <秒>] [--disabled]
  pbot mcp add <name> [--env K=V]... [--cwd <目录>] [--description <说明>] [--timeout <秒>] [--disabled] -- <command> [args...]
  pbot mcp remove <name>

服务启动
  pbot mcp                   启动 stdio MCP 服务，默认绑定宿主工作区（或 PBOT_WORKSPACE_ROOT）。
  --standalone               跨工作区独立模式，由工具参数的 workspace 指定工作区。

管理工作区 .pbot/mcp.json（list / add / remove 支持 --workspace <目录> 和 --json）
  list                       查看当前工作区已配置的共享 MCP 服务。
  add                        新增或覆盖同名服务（pbot 为保留名；--timeout 默认 60 秒；环境变量引用请加单引号如 '\${TOKEN}'）。
  remove                     移除指定名称的服务。`;

async function runMcpServer(standalone = false): Promise<number> {
  const entry = join(packageRoot, "lib/extension/mcp.js");
  if (!existsSync(entry)) {
    console.error("缺少 MCP 构建产物：" + entry + "。请先运行 npm run build。");
    return 1;
  }
  const child = spawnSync(process.execPath, [entry], {
    stdio: "inherit",
    ...(standalone ? { env: { ...process.env, PBOT_MCP_STANDALONE: "1" } } : {}),
  });
  if (child.error) {
    console.error(String(child.error));
    return 1;
  }
  return child.status ?? 0;
}

async function runMcpManage(args: string[], workspace: string | undefined, cwd: string, compact: boolean): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "list") {
    if (rest.length > 0) throw new CliError(`未知参数：${rest[0]}\n${mcpUsage}`, 2);
    const target = await resolveCliWorkspace(workspace, cwd);
    const configuration = await readWorkspaceMcpConfig(target);
    if (configuration.error) throw new CliError(configuration.error, 2);
    printJson({ workspaceRoot: target, path: configuration.path, mcpServers: configuration.servers }, compact);
    return 0;
  }
  if (sub === "remove") {
    const name = rest[0];
    if (!name || name.startsWith("-")) throw new CliError(`remove 需要服务名。\n${mcpUsage}`, 2);
    if (rest.length > 1) throw new CliError(`未知参数：${rest[1]}\n${mcpUsage}`, 2);
    const target = await resolveCliWorkspace(workspace, cwd);
    const result = await removeWorkspaceMcpServer(target, name);
    printJson({ workspaceRoot: target, path: result.configuration.path, removed: result.removed, name }, compact);
    return result.removed ? 0 : 1;
  }
  if (sub === "add") {
    const name = rest[0];
    if (!name || name.startsWith("-")) throw new CliError(`add 需要服务名。\n${mcpUsage}`, 2);
    let url: string | undefined;
    let serverCwd: string | undefined;
    let description: string | undefined;
    let timeout: number | undefined;
    let enabled: boolean | undefined;
    const env: Record<string, string> = {};
    const headers: Record<string, string> = {};
    let commandTokens: string[] = [];
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === "--") {
        commandTokens = rest.slice(i + 1);
        break;
      }
      if (arg === "--url") {
        url = rest[++i];
        if (!url) throw new CliError("--url 需要地址。", 2);
      } else if (arg === "--cwd") {
        serverCwd = rest[++i];
        if (!serverCwd) throw new CliError("--cwd 需要目录。", 2);
      } else if (arg === "--description") {
        description = rest[++i];
        if (description === undefined) throw new CliError("--description 需要说明文本。", 2);
      } else if (arg === "--timeout") {
        const raw = rest[++i];
        timeout = Number(raw);
        if (!raw || !Number.isInteger(timeout)) throw new CliError("--timeout 需要整数秒。", 2);
      } else if (arg === "--disabled") {
        enabled = false;
      } else if (arg === "--env") {
        const raw = rest[++i];
        if (!raw) throw new CliError("--env 需要 KEY=VALUE。", 2);
        const [k, v] = parseKeyValue(raw, "--env");
        env[k] = v;
      } else if (arg === "--header") {
        const raw = rest[++i];
        if (!raw) throw new CliError("--header 需要 KEY=VALUE。", 2);
        const [k, v] = parseKeyValue(raw, "--header");
        headers[k] = v;
      } else {
        throw new CliError(`未知参数：${arg}\n${mcpUsage}`, 2);
      }
    }
    const base = {
      ...(description !== undefined ? { description } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    };
    let server: WorkspaceMcpServer;
    if (url !== undefined) {
      if (commandTokens.length || Object.keys(env).length || serverCwd !== undefined) {
        throw new CliError("--url（HTTP）不能与 stdio 命令/--env/--cwd 同时使用。", 2);
      }
      server = {
        url,
        ...(Object.keys(headers).length ? { headers } : {}),
        ...base,
      };
    } else {
      const [command, ...cmdArgs] = commandTokens;
      if (!command) throw new CliError(`stdio 服务需要通过 -- <command> [args...] 指定启动命令。\n${mcpUsage}`, 2);
      if (Object.keys(headers).length) throw new CliError("--header 仅适用于 --url（HTTP）服务。", 2);
      server = {
        command,
        ...(cmdArgs.length ? { args: cmdArgs } : {}),
        ...(Object.keys(env).length ? { env } : {}),
        ...(serverCwd !== undefined ? { cwd: serverCwd } : {}),
        ...base,
      };
    }
    const target = await resolveCliWorkspace(workspace, cwd);
    const updated = await upsertWorkspaceMcpServer(target, name, server);
    printJson({ workspaceRoot: target, path: updated.path, name, server: updated.servers[name] }, compact);
    return 0;
  }
  throw new CliError(`未知 mcp 子命令：${sub}\n${mcpUsage}`, 2);
}

export const mcpCommand: CliCommand = {
  name: "mcp",
  summary: "启动 stdio MCP 服务，或管理 .pbot/mcp.json",
  usage: mcpUsage,
  updatePolicy: "workspace",
  supportsWorkspaceFlag: true,
  supportsJsonFlag: true,
  beforeUpdate(ctx) {
    const isServer = ctx.args.length === 0 || (ctx.args.length === 1 && ctx.args[0] === "--standalone");
    if (isServer && (ctx.workspace !== undefined || ctx.json)) {
      throw new CliError(`启动 MCP 服务时不接受 --workspace 或 --json 参数。\n${mcpUsage}`, 2);
    }
  },
  async resolveWorkspaceRoot(ctx) {
    const isServer = ctx.args.length === 0 || (ctx.args.length === 1 && ctx.args[0] === "--standalone");
    if (isServer && !ctx.workspace) {
      return resolveCliWorkspace(pluginMcpWorkspaceRoot() ?? ctx.cwd, ctx.cwd);
    }
    return resolveCliWorkspace(ctx.workspace, ctx.cwd);
  },
  async run(ctx) {
    const isServer = ctx.args.length === 0 || (ctx.args.length === 1 && ctx.args[0] === "--standalone");
    if (isServer) {
      if (ctx.workspace !== undefined || ctx.json) {
        throw new CliError(`启动 MCP 服务时不接受 --workspace 或 --json 参数。\n${mcpUsage}`, 2);
      }
      return runMcpServer(ctx.args[0] === "--standalone");
    }
    return runMcpManage(ctx.args, ctx.workspace, ctx.cwd, ctx.json);
  },
};
