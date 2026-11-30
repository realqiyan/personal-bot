import assert from "node:assert/strict";
import { createInterface } from "node:readline";

/** Drive the packaged MCP server over real, newline-delimited stdio. */
export class McpClient {
  #nextId = 1;
  #pending = new Map();
  #child;
  #requestTimeout;
  #closeTimeout;
  #closed;
  notifications = [];
  unexpectedReplies = [];

  constructor(child, { requestTimeout = 25_000, closeTimeout = 5000, listRoots } = {}) {
    this.#child = child;
    this.#requestTimeout = requestTimeout;
    this.#closeTimeout = closeTimeout;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", line => {
      if (!line.trim()) return;
      const message = JSON.parse(line);
      if (message.method === "roots/list" && listRoots) {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { roots: listRoots() } }) + "\n");
        return;
      }
      if (message.id === undefined) {
        this.notifications.push(message);
        return;
      }
      const pending = this.#pending.get(message.id);
      if (!pending) {
        this.unexpectedReplies.push(message);
        return;
      }
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.resolve(message);
    });
    this.#closed = new Promise(resolve => child.once("close", (code, signal) => {
      for (const { reject, timer } of this.#pending.values()) {
        clearTimeout(timer);
        reject(new Error("MCP server closed: " + (signal ?? code)));
      }
      this.#pending.clear();
      resolve();
    }));
  }

  request(method, params = {}) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error("MCP request timeout: " + method));
      }, this.#requestTimeout);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async call(name, args = {}, meta) {
    const response = await this.request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
    assert.equal(response.error, undefined, JSON.stringify(response));
    const { isError, content } = response.result;
    return { isError: Boolean(isError), text: content[0].text, data: isError ? undefined : JSON.parse(content[0].text) };
  }

  async close() {
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return this.#closed;
    this.#child.stdin.end();
    const timer = setTimeout(() => this.#child.kill("SIGKILL"), this.#closeTimeout);
    try { await this.#closed; } finally { clearTimeout(timer); }
  }
}
