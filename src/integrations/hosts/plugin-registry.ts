import { requireThat } from "../../common/validation.js";
import { HostRegistry } from "../host-registry.js";
import type { PluginHostAdapter, PluginHostId } from "../../model/plugin-host.js";
import { antigravityAdapter } from "./antigravity/adapter.js";
import { claudeAdapter } from "./claude/adapter.js";
import { codexAdapter } from "./codex/adapter.js";
import { qoderAdapter } from "./qoder/adapter.js";

/** Extensible registry of hook-based plugin host adapters; runtime never branches on host IDs. */
export class PluginHostRegistry extends HostRegistry<PluginHostAdapter> {
  constructor(initial: readonly PluginHostAdapter[] = []) {
    super(initial, "插件宿主标识无效。");
  }

  require(host: PluginHostId): PluginHostAdapter {
    const adapter = this.get(host);
    requireThat(adapter, `未注册的插件宿主：${host}。可用宿主：${this.list().join(", ")}`);
    return adapter;
  }
}

export const pluginHosts = new PluginHostRegistry([claudeAdapter, antigravityAdapter, codexAdapter, qoderAdapter]);
export const registerPluginHost = (adapter: PluginHostAdapter) => pluginHosts.register(adapter);
export const getPluginHost = (host: PluginHostId) => pluginHosts.get(host);
export const listPluginHosts = () => pluginHosts.list();

/** A path binds a host mount, null requires MCP client roots, and undefined allows explicit standalone targeting. */
export function pluginMcpWorkspaceRoot(): string | null | undefined {
  // Older standalone Claude mounts supply the project directory without PBOT_HOST.
  const host = process.env.PBOT_HOST;
  const adapter = host ? pluginHosts.get(host) : claudeAdapter;
  const root = adapter?.boundWorkspaceRoot?.() || process.env.PBOT_WORKSPACE_ROOT;
  if (root) return root;
  if (!host) return /^(1|true)$/i.test(process.env.PBOT_MCP_STANDALONE ?? "") ? undefined : null;
  if (!adapter) return process.cwd();
  return adapter.mcpClientRoots ? null : process.cwd();
}
