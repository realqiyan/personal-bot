import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import { packageVersion } from "../../common/version.js";
import type {
  ResolvedWorkspaceMcpHttpServer,
  ResolvedWorkspaceMcpServer,
  ResolvedWorkspaceMcpStdioServer,
} from "../../model/workspace-mcp.js";
import {
  readWorkspaceMcpConfig,
  resolveWorkspaceMcpServer,
  workerCanUseServer,
} from "../../services/workspace/workspace-mcp.js";
import { brief, catalogPage, downstreamTools, toolSummaries, type DiscoveryOptions } from "./catalog.js";

const protocolVersion = "2025-03-26";
const maxStderrBytes = 4096;

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function serverRequestReply(message: Record<string, unknown>) {
  if (typeof message.method !== "string" || (typeof message.id !== "number" && typeof message.id !== "string")) return;
  const reply = message.method === "ping"
    ? { result: {} }
    : { error: { code: -32601, message: "Method not found" } };
  return { jsonrpc: "2.0", id: message.id, ...reply };
}

function isResponse(value: unknown, expectedId: number): value is JsonRpcResponse {
  return object(value) && value.id === expectedId && value.method === undefined && ("result" in value || "error" in value);
}

interface DownstreamClient {
  readonly fingerprint: string;
  readonly alive: boolean;
  request(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  notifyInitialized(): void | Promise<void>;
  close(): Promise<void>;
}

/** Each caller can leave a shared handshake independently. */
function waitForHandshake(handshake: Promise<string | undefined>, signal?: AbortSignal): Promise<string | undefined> {
  if (!signal) return handshake;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    handshake.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function initialize(client: DownstreamClient): Promise<string | undefined> {
  const result = await client.request("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "personal-bot", version: packageVersion },
  });
  await client.notifyInitialized();
  return object(result) && typeof result.instructions === "string" ? result.instructions : undefined;
}

function rpcError(server: string, method: string, error: { code?: number; message?: string; data?: unknown }): Error {
  const detail = error.data !== undefined ? `（${JSON.stringify(error.data)}）` : "";
  return new Error(`MCP 服务 "${server}" 调用 ${method} 失败：${error.message ?? "未知错误"}${detail}`);
}

// A bridge holds credentials for multiple services. Add only this service's env to the base process environment.
function stdioEnvironment(overrides: Record<string, string>): Record<string, string> {
  const names = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TEMP", "TMP"];
  if (process.platform === "win32") {
    names.push("APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "SYSTEMROOT", "SYSTEMDRIVE", "COMSPEC", "PATHEXT",
      "USERNAME", "USERPROFILE", "PROGRAMFILES", "PROCESSOR_ARCHITECTURE");
  }
  const env: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && !value.startsWith("()")) env[name] = value;
  }
  return { ...env, ...overrides };
}

class StdioMcpClient implements DownstreamClient {
  readonly fingerprint: string;
  readonly #server: ResolvedWorkspaceMcpStdioServer;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  readonly #exited: Promise<void>;
  #nextId = 1;
  #buffer = "";
  #stderr = "";
  #alive = true;
  #closing: Promise<void> | undefined;

  constructor(server: ResolvedWorkspaceMcpStdioServer, fingerprint: string) {
    this.#server = server;
    this.fingerprint = fingerprint;
    this.#child = spawn(server.command, server.args, {
      cwd: server.cwd,
      env: stdioEnvironment(server.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#exited = new Promise(resolveExit => this.#child.once("close", () => resolveExit()));
    this.#child.stdout.setEncoding("utf8");
    this.#child.stderr.setEncoding("utf8");
    this.#child.stdin.on("error", () => {});
    this.#child.stderr.on("data", chunk => {
      this.#stderr = (this.#stderr + String(chunk)).slice(-maxStderrBytes);
    });
    this.#child.stdout.on("data", chunk => this.#onData(String(chunk)));
    this.#child.once("error", error => this.#failAll(new Error(`MCP 服务 "${server.name}" 启动失败：${error.message}`)));
    this.#child.once("exit", (code, signal) => {
      const stderr = this.#stderr.trim();
      const suffix = stderr ? `\nstderr: ${stderr}` : "";
      this.#failAll(new Error(`MCP 服务 "${server.name}" 进程已退出（${signal ?? code ?? "unknown"}）。${suffix}`));
    });
  }

  get alive(): boolean {
    return this.#alive && this.#child.exitCode === null && this.#child.signalCode === null;
  }

  #failAll(error: Error) {
    this.#alive = false;
    for (const entry of this.#pending.values()) entry.reject(error);
    this.#pending.clear();
  }

  #onData(chunk: string) {
    this.#buffer += chunk;
    for (;;) {
      const nl = this.#buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.#buffer.slice(0, nl).trim();
      this.#buffer = this.#buffer.slice(nl + 1);
      if (!line) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      if (!object(parsed)) continue;
      if (typeof parsed.method === "string") {
        const reply = serverRequestReply(parsed);
        if (reply) this.#child.stdin.write(JSON.stringify(reply) + "\n");
        continue;
      }
      if (typeof parsed.id !== "number" || !("result" in parsed || "error" in parsed)) continue;
      const entry = this.#pending.get(parsed.id);
      if (!entry) continue;
      this.#pending.delete(parsed.id);
      const response = parsed as JsonRpcResponse;
      if (response.error) entry.reject(rpcError(this.#server.name, "request", response.error));
      else entry.resolve(response.result);
    }
  }

  notifyInitialized(): void {
    if (this.alive) {
      this.#child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    }
  }

  async request(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    requireThat(this.alive, `MCP 服务 "${this.#server.name}" 连接已断开。`);
    const id = this.#nextId++;
    const abort = () => {
      this.#pending.get(id)?.reject(signal?.reason);
      if (this.alive) this.#child.stdin.write(JSON.stringify({
        jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id },
      }) + "\n");
    };
    const timer = setTimeout(() => {
      this.#pending.get(id)?.reject(new Error(`MCP 服务 "${this.#server.name}" 调用 ${method} 超时（${this.#server.timeout}s）。`));
    }, this.#server.timeout * 1000);
    try {
      signal?.addEventListener("abort", abort, { once: true });
      return await new Promise((resolve, reject) => {
        this.#pending.set(id, { resolve, reject });
        this.#child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    } finally {
      this.#pending.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  close(): Promise<void> {
    return this.#closing ??= (async () => {
      this.#alive = false;
      this.#failAll(new Error(`MCP 服务 "${this.#server.name}" 已关闭。`));
      try { this.#child.stdin.end(); } catch { /* ignore */ }
      if (this.#child.exitCode === null && this.#child.signalCode === null) this.#child.kill("SIGTERM");
      const grace = new AbortController();
      try { await Promise.race([this.#exited, delay(1500, undefined, { signal: grace.signal })]); }
      finally { grace.abort(); }
      if (this.#child.exitCode === null && this.#child.signalCode === null) this.#child.kill("SIGKILL");
      this.#child.stdout.destroy();
      this.#child.stderr.destroy();
      await this.#exited;
    })();
  }
}

/** Consume events as they arrive, since the peer can wait for a client response before sending its result. */
async function* sseMessages(response: Response): AsyncGenerator<unknown> {
  if (!response.body) return;
  const stream = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let data: string[] = [];
  try {
    for await (const line of lines) {
      if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      else if (line === "" && data.length) {
        const event = data.join("\n");
        data = [];
        if (!event || event === "[DONE]") continue;
        yield JSON.parse(event);
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

class HttpMcpClient implements DownstreamClient {
  readonly fingerprint: string;
  readonly #server: ResolvedWorkspaceMcpHttpServer;
  #nextId = 1;
  #sessionId: string | undefined;
  #expired = false;
  readonly #lifetime = new AbortController();

  constructor(server: ResolvedWorkspaceMcpHttpServer, fingerprint: string) {
    this.#server = server;
    this.fingerprint = fingerprint;
  }

  get alive(): boolean {
    return !this.#expired && !this.#lifetime.signal.aborted;
  }

  #headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.#server.headers,
      ...(this.#sessionId ? { "Mcp-Session-Id": this.#sessionId } : {}),
    };
  }

  async #post(message: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    const session = this.#sessionId;
    const response = await fetch(this.#server.url, {
      method: "POST", headers: this.#headers(), body: JSON.stringify(message), signal,
    });
    if (session && response.status === 404) this.#expired = true;
    const assigned = response.headers.get("mcp-session-id");
    if (response.ok && assigned) this.#sessionId = assigned;
    return response;
  }

  async notifyInitialized(): Promise<void> {
    // Streamable HTTP servers may reply 202/204/405 to notifications.
    try {
      await this.#post({ jsonrpc: "2.0", method: "notifications/initialized" },
        AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(Math.min(this.#server.timeout * 1000, 10_000))]));
    } catch { /* Non-fatal per Streamable HTTP compatibility. */ }
  }

  async request(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    requireThat(this.alive, `MCP 服务 "${this.#server.name}" 连接已关闭。`);
    const id = this.#nextId++;
    const deadline = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(this.#server.timeout * 1000), ...(signal ? [signal] : [])]);
    const response = await this.#post({ jsonrpc: "2.0", id, method, params }, deadline);
    if (!response.ok) {
      throw new Error(`MCP 服务 "${this.#server.name}" HTTP ${response.status}：${(await response.text()).slice(0, 500)}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    let parsed: JsonRpcResponse | undefined;
    if (contentType.includes("text/event-stream")) {
      for await (const message of sseMessages(response)) {
        if (isResponse(message, id)) { parsed = message; break; }
        const reply = object(message) && serverRequestReply(message);
        if (reply) {
          const accepted = await this.#post(reply, deadline);
          await accepted.body?.cancel();
          requireThat(accepted.ok, `MCP 服务 "${this.#server.name}" 未接受客户端响应（HTTP ${accepted.status}）。`);
        }
      }
    } else {
      const raw: unknown = await response.json();
      parsed = (Array.isArray(raw) ? raw : [raw]).find(item => isResponse(item, id));
    }
    requireThat(parsed !== undefined, `MCP 服务 "${this.#server.name}" 没有返回该请求的响应（${method}）。`);
    if (parsed.error) throw rpcError(this.#server.name, method, parsed.error);
    return parsed.result;
  }

  async close(): Promise<void> {
    if (this.#lifetime.signal.aborted) return;
    this.#lifetime.abort();
    if (this.#sessionId && !this.#expired) {
      try {
        await fetch(this.#server.url, {
          method: "DELETE",
          headers: this.#headers(),
          signal: AbortSignal.timeout(3000),
        });
      } catch { /* Best-effort session teardown. */ }
    }
  }
}

interface Connection {
  key: string;
  client: DownstreamClient;
  ready: Promise<string | undefined>;
  users: number;
  retired: boolean;
  closing?: Promise<void>;
}

export class WorkspaceMcpBridge {
  readonly #connections = new Set<Connection>();
  #closing: Promise<void> | undefined;

  constructor(private readonly worker = false) {}

  #close(connection: Connection): Promise<void> {
    return connection.closing ??= connection.client.close()
      .finally(() => this.#connections.delete(connection));
  }

  #retire(connection: Connection): Promise<void> | undefined {
    connection.retired = true;
    if (!connection.users) return this.#close(connection);
  }

  async #withClient<T>(
    root: string, server: ResolvedWorkspaceMcpServer, signal: AbortSignal | undefined,
    operation: (client: DownstreamClient, instructions?: string) => Promise<T>,
  ): Promise<T> {
    requireThat(!this.#closing, "Workspace MCP 桥接已关闭。");
    signal?.throwIfAborted();
    const key = `${root}\0${server.name}`;
    const fingerprint = JSON.stringify(server);
    let connection = [...this.#connections].find(entry => entry.key === key && !entry.retired);
    if (connection && (!connection.client.alive || connection.client.fingerprint !== fingerprint)) {
      void this.#retire(connection)?.catch(() => {});
      connection = undefined;
    }
    if (!connection) {
      const client = server.transport === "http"
        ? new HttpMcpClient(server, fingerprint)
        : new StdioMcpClient(server, fingerprint);
      connection = { key, client, ready: initialize(client), users: 0, retired: false };
      this.#connections.add(connection);
    }

    connection.users++;
    try {
      let instructions: string | undefined;
      try { instructions = await waitForHandshake(connection.ready, signal); }
      catch (error) {
        if (!signal?.aborted || connection.users === 1) connection.retired = true;
        throw error;
      }
      signal?.throwIfAborted();
      requireThat(!this.#closing, "Workspace MCP 桥接已关闭。");
      return await operation(connection.client, instructions);
    } finally {
      connection.users--;
      if (connection.retired && !connection.users) await this.#close(connection).catch(() => {});
    }
  }

  async #pruneRemoved(root: string, activeNames: ReadonlySet<string>): Promise<void> {
    const prefix = `${root}\0`;
    await Promise.allSettled([...this.#connections]
      .filter(entry => entry.key.startsWith(prefix) && !activeNames.has(entry.key.slice(prefix.length)))
      .map(entry => this.#retire(entry)));
  }

  async #servers(root: string) {
    requireThat(!this.#closing, "Workspace MCP 桥接已关闭。");
    const configuration = await readWorkspaceMcpConfig(root);
    if (configuration.error) throw new Error(configuration.error);
    const entries = Object.entries(configuration.servers).filter(([, server]) => !this.worker || workerCanUseServer(server));
    await this.#pruneRemoved(root, new Set(entries.filter(([, server]) => server.enabled !== false).map(([name]) => name)));
    return new Map(entries);
  }

  async #select(root: string, name: string, tool?: string) {
    const server = (await this.#servers(root)).get(name);
    requireThat(server, `工作区没有可用的 MCP 服务 "${name}"。`);
    requireThat(server.enabled !== false, `工作区 MCP 服务 "${name}" 当前已停用。`);
    const allowed = this.worker ? server.workerTools : undefined;
    requireThat(tool === undefined || !allowed || allowed.includes(tool), `助手无权使用工具 ${name}/${tool}。`);
    return { resolved: resolveWorkspaceMcpServer(root, name, server), allowed };
  }

  async discover(root: string, options: DiscoveryOptions = {}, signal?: AbortSignal) {
    const { server, tool } = options;
    if (!server) {
      const entries = await this.#servers(root);
      signal?.throwIfAborted();
      const servers = [...entries].map(([name, entry]) => ({
        name,
        transport: "url" in entry ? "http" : "stdio",
        enabled: entry.enabled !== false,
        ...(entry.description ? { description: entry.description } : {}),
      }));
      const { items, ...page } = await catalogPage(servers, options);
      return { workspace: root, servers: items, ...page };
    }

    const { resolved, allowed } = await this.#select(root, server, tool);
    return this.#withClient(root, resolved, signal, async (client, instructions) => {
      const tools = downstreamTools(params => client.request("tools/list", params, signal), allowed);
      const info = {
        workspace: root, server, transport: resolved.transport,
        ...(resolved.description ? { description: brief(resolved.description) } : {}),
        ...(instructions && !allowed ? { instructions: tool ? instructions : brief(instructions) } : {}),
      };
      if (tool) {
        for await (const entry of tools) if (entry.name === tool) return { ...info, tool: entry };
        throw new Error(`MCP 服务 "${server}" 未提供工具 "${tool}"。`);
      }
      const { items, ...page } = await catalogPage(toolSummaries(tools), options);
      return { ...info, tools: items, ...page };
    });
  }

  async call(root: string, serverName: string, toolName: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
    const { resolved } = await this.#select(root, serverName, toolName);
    const result = await this.#withClient(root, resolved, signal, client =>
      client.request("tools/call", { name: toolName, arguments: args }, signal));
    if (object(result)) {
      return {
        server: resolved.name,
        tool: toolName,
        isError: result.isError === true,
        content: Array.isArray(result.content) ? result.content : [],
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      };
    }
    return {
      server: resolved.name,
      tool: toolName,
      isError: false,
      content: result === undefined ? [] : [{ type: "text", text: JSON.stringify(result) }],
    };
  }

  close(): Promise<void> {
    return this.#closing ??= Promise.allSettled([...this.#connections].map(entry => this.#close(entry))).then(() => {});
  }
}
