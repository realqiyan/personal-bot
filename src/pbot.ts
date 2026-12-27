import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Lifecycle, WorkspaceInstance } from "./extension/hosts/pi/lifecycle.js";
import { registerCommand } from "./extension/hosts/pi/command.js";
import { registerEvents } from "./extension/hosts/pi/events.js";
import { registerMessageEvents } from "./extension/hosts/pi/messages.js";
import { registerPbotServer } from "./extension/hosts/pi/mcp.js";
import { McpWorkerRuntime } from "./extension/mcp/runtime.js";
import { buildMcpInstructions } from "./extension/mcp/tool-contract.js";
import { defaultWorkerDirectory, nativePbotServer } from "./extension/mcp/mount.js";
import { workspaceFeatures } from "./services/workspace/workspace-config.js";

export default function pbot(pi: ExtensionAPI) {
  // The explicitly loaded child entry owns the child; normal discovery never grants main privileges.
  if (process.env.PBOT_SUBAGENT_RUN_ID) return;
  let unregister: (() => void) | undefined;

  const lifecycle = new Lifecycle(
    (root, sessionId, configuration) => {
      const features = workspaceFeatures(configuration);
      const workers = features.workers ? new McpWorkerRuntime(defaultWorkerDirectory(root), sessionId, "pi") : undefined;
      return new WorkspaceInstance(root, sessionId, workers, features);
    },
    async instance => {
      const server = await nativePbotServer(instance.root, "pi", instance.sessionId, instance.features);
      instance.check();
      if (server) unregister = registerPbotServer(pi, server, buildMcpInstructions(instance.features));
    },
    () => {
      unregister?.();
      unregister = undefined;
    },
  );
  registerCommand(pi, lifecycle);
  registerEvents(pi, lifecycle);
  registerMessageEvents(pi, lifecycle);
}
