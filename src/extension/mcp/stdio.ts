import { fileURLToPath } from "node:url";
import { jsonRows, object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import { packageVersion } from "../../common/version.js";
import { inputClosed, McpWorkerRuntime } from "./runtime.js";

const protocolVersion = "2025-03-26";

/** A plugin process can live outside the project. Ask its client for the current root of each operation. */
class ClientRoots {
  #supported = false;
  #ready = false;
  #nextId = 0;
  readonly #pending = new Map<string, (result?: unknown) => void>();

  constructor(private readonly write: (message: unknown) => void) {}

  configure(params: unknown) {
    this.#supported = object(params) && object(params.capabilities) && object(params.capabilities.roots);
    this.#ready = false;
    return this.#supported;
  }

  receive(message: Record<string, unknown>): boolean {
    if (message.method === undefined && typeof message.id === "string" && ("result" in message || "error" in message)) {
      this.#pending.get(message.id)?.(message.result);
      return true;
    }
    if (message.id !== undefined) return false;
    if (message.method === "notifications/initialized") this.#ready = this.#supported;
    if (this.#ready && message.method === "notifications/roots/list_changed") {
      for (const finish of this.#pending.values()) finish();
      this.write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    }
    return false;
  }

  request(): Promise<string | undefined> | undefined {
    if (!this.#ready) return;
    const id = "pbot-roots-" + ++this.#nextId;
    return new Promise(resolve => {
      const finish = (result?: unknown) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        const root = object(result) && Array.isArray(result.roots) && result.roots.length === 1 ? result.roots[0] : undefined;
        if (object(root) && typeof root.uri === "string") {
          try { return resolve(fileURLToPath(root.uri)); } catch { /* Require a local file URI. */ }
        }
        resolve(undefined);
      };
      const timer = setTimeout(finish, 5000);
      this.#pending.set(id, finish);
      this.write({ jsonrpc: "2.0", id, method: "roots/list" });
    });
  }

  close() {
    this.#ready = false;
    for (const finish of this.#pending.values()) finish();
  }
}

export async function handleMcpRequest(
  runtime: McpWorkerRuntime,
  message: unknown,
  calls?: Map<unknown, AbortController>,
  roots?: ClientRoots,
): Promise<Record<string, unknown> | null> {
  if (object(message) && message.jsonrpc === "2.0" && roots?.receive(message)) return null;
  if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } };
  }
  const hasId = Object.hasOwn(message, "id") && message.id !== undefined;
  const id = hasId ? message.id : null;
  if (!hasId) {
    if (message.method === "notifications/cancelled" && object(message.params)) {
      calls?.get(message.params.requestId)?.abort();
    }
    return null;
  }

  try {
    if (message.method === "initialize") {
      const listChanged = roots?.configure(message.params);
      const client = object(message.params) ? message.params.clientInfo : undefined;
      if (object(client) && typeof client.name === "string") runtime.identifyClient(client.name);
      const requested = object(message.params) && typeof message.params.protocolVersion === "string"
        ? message.params.protocolVersion
        : protocolVersion;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requested || protocolVersion,
          capabilities: { tools: listChanged ? { listChanged: true } : {} },
          serverInfo: { name: "personal-bot", version: packageVersion },
          instructions: await runtime.serverInstructions(),
        },
      };
    }
    if (message.method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (message.method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: await runtime.toolDefinitions(await roots?.request()) } };
    }
    if (message.method === "tools/call") {
      requireThat(object(message.params) && typeof message.params.name === "string", "tools/call 缺少 name。");
      const controller = new AbortController();
      calls?.set(id, controller);
      try {
        const workspace = await roots?.request();
        controller.signal.throwIfAborted();
        const result = await runtime.callTool(message.params.name, message.params.arguments ?? {}, controller.signal, workspace);
        controller.signal.throwIfAborted();
        return {
          jsonrpc: "2.0",
          id,
          result: {
            ...(object(result) && result.isError === true ? { isError: true } : {}),
            content: [{ type: "text", text: message.params.name === "workspace_search" || message.params.name === "shared_tool_discover"
              ? jsonRows(result) : JSON.stringify(result, null, 2) }],
          },
        };
      } catch (error) {
        if (error === inputClosed || controller.signal.aborted) return null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          },
        };
      } finally {
        calls?.delete(id);
      }
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + message.method } };
  } catch (error) {
    return { jsonrpc: "2.0", id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
  }
}

export async function serveMcpStdio(runtime = new McpWorkerRuntime()): Promise<void> {
  const shutdown = () => { void runtime.close().finally(() => process.exit(0)); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  let buffer = "";
  const pending = new Set<Promise<void>>();
  const calls = new Map<unknown, AbortController>();
  const write = (value: unknown) => { process.stdout.write(JSON.stringify(value) + "\n"); };
  const roots = runtime.needsClientRoots ? new ClientRoots(write) : undefined;
  try {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      buffer += String(chunk);
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(line); }
        catch {
          write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
          continue;
        }
        const task = handleMcpRequest(runtime, parsed, calls, roots)
          .then(reply => { if (reply) write(reply); })
          .catch(error => {
            const id = object(parsed) && Object.hasOwn(parsed, "id") && parsed.id !== undefined ? parsed.id : null;
            if (id !== null) write({ jsonrpc: "2.0", id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
          })
          .finally(() => { pending.delete(task); });
        pending.add(task);
      }
    }
  } catch (error) {
    for (const controller of calls.values()) controller.abort();
    roots?.close();
    await runtime.close();
    throw error;
  } finally {
    try {
      roots?.close();
      runtime.endInput();
      await Promise.allSettled(pending);
      await runtime.close();
    } finally {
      process.off("SIGTERM", shutdown);
      process.off("SIGINT", shutdown);
    }
  }
}
