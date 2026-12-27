import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PbotServer } from "../../../model/workspace-mcp.js";
import { workerToolTimeoutSeconds } from "../../mcp/mount.js";

export function registerPbotServer(pi: ExtensionAPI, server: PbotServer, description: string) {
  pi.registerMcpServer("pbot", {
    type: "stdio",
    ...server,
    exposure: "direct",
    description,
    timeout: workerToolTimeoutSeconds,
  });
  return () => pi.unregisterMcpServer("pbot");
}
