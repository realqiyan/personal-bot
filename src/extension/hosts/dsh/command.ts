import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-commands";
import { dshWorkspaceStatus } from "./management.js";
import type { DshWorkspaces } from "./workspace.js";
import { runMessageCommand, runSearchCommand } from "../../messages/command.js";
import { runWorkerCommand } from "../../mcp/workers.js";

const usage =
  "用法：/pbot init | status | search [关键词|JSON|setup|index [--status|--rebuild|--clear]] | message [status|migrate [--dry-run]|search [关键词|JSON]|thread <ID|JSON>] | worker [overview|status [ID]|backends|models [backend]|close <ID>|<discover|create|send|reply|result|close> <JSON>]";

export function registerDshCommand(ctx: Context, workspaces: DshWorkspaces) {
  ctx.commands.register({
    name: "pbot",
    description: "初始化或检查工作区，搜索文档与消息、迁移归档、管理委派的助手。",
    recordInput: false,
    input: { hint: "status | init | search ... | message ... | worker ...", attachments: false },
    async handler({ agent, rawInput, signal }) {
      signal.throwIfAborted();
      const command = rawInput.trim(), split = command.search(/\s/);
      if (!command || command === "status") {
        const status = await dshWorkspaceStatus(workspaces, agent);
        signal.throwIfAborted(); return { kind: "success", text: JSON.stringify(status, null, 2) };
      }
      if (command === "init") {
        await workspaces.initialize(agent);
        signal.throwIfAborted();
        return { kind: "success", text: JSON.stringify(await dshWorkspaceStatus(workspaces, agent), null, 2) };
      }
      const workspace = await workspaces.get(agent);
      signal.throwIfAborted();
      const verb = split < 0 ? command : command.slice(0, split);
      const rest = split < 0 ? "" : command.slice(split).trim();
      let result: unknown;
      switch (verb) {
        case "worker":
          result = await runWorkerCommand(workspace, rest, signal);
          break;
        case "search": {
          const active = AbortSignal.any([signal, workspace.lifetime.signal]);
          result = await runSearchCommand(workspace, rest, active);
          active.throwIfAborted();
          break;
        }
        case "message": {
          const active = AbortSignal.any([signal, workspace.lifetime.signal]);
          result = await runMessageCommand(workspace, rest, active);
          active.throwIfAborted();
          break;
        }
        default:
          throw new Error(usage);
      }
      workspace.check();
      return { kind: "success", text: JSON.stringify(result, null, 2) };
    },
  });
}
