import { existsSync } from "node:fs";
import { join } from "node:path";
import { packageRoot } from "../../common/paths.js";
import { requireThat } from "../../common/validation.js";
import type { ResolvedWorkspaceFeatures } from "../../model/workspace-config.js";
import type { PbotServer } from "../../model/workspace-mcp.js";
import { readWorkspaceSearchConfigSync } from "../../services/workspace/workspace-config.js";
import {
  readWorkspaceMcpConfig, referencedEnvironment, serverEnvironmentTemplates, workerCanUseServer,
} from "../../services/workspace/workspace-mcp.js";

// Leave room for long-running worker calls on native mounts that require a finite timeout.
export const workerToolTimeoutSeconds = 24 * 60 * 60;

const entry = join(packageRoot, "lib/extension/mcp.js");

export function defaultWorkerDirectory(workspaceRoot: string): string {
  return process.env.PBOT_MCP_AGENT_DIR || join(workspaceRoot, ".pbot", "worker", "runtime");
}

function pbotServer(root: string, env: Record<string, string>): PbotServer {
  return { command: process.execPath, args: [entry], env: { ...env, PBOT_WORKSPACE_ROOT: root } };
}

/** Host transports can strip process environment. Forward the referenced values without resolving or connecting services. */
export async function nativePbotServer(
  root: string, host: string, sessionId: string, features: ResolvedWorkspaceFeatures,
) {
  if (!(features.workers || features.search || features.mcp) || !existsSync(entry)) return;
  const values: string[] = [];
  if (features.search) {
    const key = readWorkspaceSearchConfigSync(root).embedding?.apiKey;
    if (key) values.push(key);
    values.push("${PBOT_SEARCH_CACHE_DIR}", "${XDG_CACHE_HOME}");
  }
  if (features.mcp) {
    const { servers } = await readWorkspaceMcpConfig(root);
    for (const server of Object.values(servers)) {
      if (server.enabled !== false) values.push(...serverEnvironmentTemplates(server));
    }
  }
  return pbotServer(root, {
    ...referencedEnvironment(values, process.env),
    PBOT_HOST: host,
    PBOT_MCP_AGENT_DIR: defaultWorkerDirectory(root),
    PBOT_MCP_SESSION_ID: sessionId,
  });
}

/** ACP members only receive the shared tools of their execution workspace. */
export async function workerPbotServer(root: string, id: string, env: NodeJS.ProcessEnv) {
  const config = await readWorkspaceMcpConfig(root);
  if (config.error) throw new Error(config.error);
  const servers = Object.values(config.servers).filter(workerCanUseServer);
  if (!servers.length) return;
  requireThat(existsSync(entry), "找不到 Personal Bot MCP 入口。");
  return pbotServer(root, {
    ...referencedEnvironment(servers.flatMap(serverEnvironmentTemplates), env),
    PBOT_SUBAGENT_RUN_ID: id,
  });
}
