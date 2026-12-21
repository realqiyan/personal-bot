import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { canonical, object } from "../common/json.js";
import { isOneOf, requireThat } from "../common/validation.js";
import { readJsonFile, writeJsonFile } from "./atomic-json.js";
import { fileId, privateDirectory } from "./file-access.js";
import { agentStates, cycleStates, messageDeliveries, workerReportPageSize } from "../model/agent.js";
import type {
  AgentCycle,
  AgentDescriptor,
  AgentMessage,
  AgentOutput,
  AgentSessionReference,
  AgentStatus,
  AgentWorkerRecord,
} from "../model/agent.js";
import type { AcpSessionReference } from "../model/acp.js";
import { acpConfig, acpInteraction, acpReference } from "./acp-files.js";

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const staleControlLockMs = 30_000;
const controlWaitMs = 2_000;
const controlRetryDelayMs = 25;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLockOwner(lock: string): { pid?: unknown; startedAt?: unknown; token?: unknown } | undefined {
  try {
    const raw = readFileSync(join(lock, "owner.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return object(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function tryReclaimStaleLock(lock: string): boolean {
  const info = lstatSync(lock, { throwIfNoEntry: false });
  if (!info) return true;
  if (!info.isDirectory() || info.isSymbolicLink()) return false;
  const ageMs = Date.now() - info.mtimeMs;
  const owner = readLockOwner(lock);
  let stale = false;
  if (owner) {
    if (typeof owner.pid === "number") {
      if (isProcessAlive(owner.pid)) return false;
      stale = true;
    } else if (typeof owner.startedAt === "number") {
      stale = Date.now() - owner.startedAt > staleControlLockMs;
    } else {
      stale = ageMs > staleControlLockMs;
    }
  } else {
    // owner.json may not be written yet by a concurrent acquirer; rely on ageMs.
    stale = ageMs > staleControlLockMs;
  }
  if (!stale) return false;
  const reclaimed = `${lock}.stale-${randomUUID().slice(0, 8)}`;
  try {
    renameSync(lock, reclaimed);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  try { rmSync(reclaimed, { recursive: true, force: true }); } catch { /* Best-effort cleanup. */ }
  return true;
}

export function workerRecord(v: unknown): AgentWorkerRecord {
  requireThat(object(v) && text(v.agentId) && text(v.release) && text(v.workspace) && text(v.parentSessionId) &&
    (v.ownerWorkspace === undefined || text(v.ownerWorkspace)) &&
    text(v.generation) && Number.isSafeInteger(v.sequence) && typeof v.stop === "boolean" && number(v.startedAt) &&
    (v.pid === undefined || (Number.isSafeInteger(v.pid) && Number(v.pid) > 1)) &&
    (v.options === undefined || object(v.options)), "worker 控制记录无效。");
  fileId(v.agentId as string);
  acpConfig(v.acp);
  return v as unknown as AgentWorkerRecord;
}

export function message(v: unknown): AgentMessage {
  requireThat(object(v) && text(v.requestId) && text(v.generation) && Number.isSafeInteger(v.sequence) && typeof v.message === "string" &&
    isOneOf(v.delivery, messageDeliveries) && Array.isArray(v.files) && v.files.every(text), "子会话消息无效。");
  return v as unknown as AgentMessage;
}

export function cycle(v: unknown): AgentCycle {
  requireThat(object(v) && text(v.cycleId) && text(v.generation) && number(v.startedAt) &&
    isOneOf(v.state, cycleStates) && Array.isArray(v.requestIds) && v.requestIds.every(text) &&
    (v.finishedAt === undefined || number(v.finishedAt)) &&
    (v.error === undefined || typeof v.error === "string"), "子会话周期无效。");
  return v as unknown as AgentCycle;
}

export function status(v: unknown): AgentStatus {
  requireThat(object(v) && text(v.generation) && isOneOf(v.state, agentStates) &&
    typeof v.activity === "string" && number(v.updatedAt), "子会话状态无效。");
  if (v.sessionId !== undefined) requireThat(v.sessionId === null || text(v.sessionId), "ACP 会话 ID 无效。");
  if (v.capabilities !== undefined) {
    requireThat(object(v.capabilities) &&
      ["resume", "load", "close"].every(key => typeof (v.capabilities as Record<string, unknown>)[key] === "boolean"), "ACP 会话能力无效。");
  }
  if (v.selection !== undefined) {
    requireThat(object(v.selection) &&
      ["provider", "model", "resolvedModel", "thinking"].every(key => (v.selection as Record<string, unknown>)[key] === undefined || text((v.selection as Record<string, unknown>)[key])), "ACP 模型选择无效。");
  }
  if (v.activeRequestId !== undefined) {
    requireThat(text(v.activeRequestId), "ACP 输入关联无效。");
    fileId(v.activeRequestId);
  }
  if (v.accepted !== undefined) requireThat(Array.isArray(v.accepted) && v.accepted.every(text), "已领取请求列表无效。");
  if (v.cycle !== undefined) cycle(v.cycle);
  if (v.error !== undefined) requireThat(typeof v.error === "string", "子会话错误信息无效。");
  return v as unknown as AgentStatus;
}

export function outputRecord(v: unknown): AgentOutput {
  requireThat(object(v) && text(v.cycleId) && text(v.generation) && number(v.startedAt) && number(v.finishedAt) &&
    isOneOf(v.state, ["completed", "failed", "cancelled", "interrupted"] as const) &&
    Array.isArray(v.requestIds) && v.requestIds.every(text) &&
    typeof v.text === "string" && (v.error === undefined || typeof v.error === "string"), "子会话输出记录无效。");
  fileId(v.cycleId as string);
  return v as unknown as AgentOutput;
}

export function toDescriptor(record: AgentWorkerRecord): AgentDescriptor {
  return {
    agentId: record.agentId,
    release: record.release,
    workspace: record.workspace,
    parentSessionId: record.parentSessionId,
    options: record.options ?? {},
  };
}

function tryUnlink(path: string) {
  try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function tryRmdir(path: string) {
  try { rmdirSync(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
}

export class AgentFiles {
  #failure: unknown;
  constructor(readonly root: string) {}
  check() { if (this.#failure) throw this.#failure; }
  fail(error: unknown) { this.#failure = error; }
  directory(id: string) { return join(this.root, fileId(id)); }
  read<T>(id: string, path: string, parse: (v: unknown) => T): T { return readJsonFile(this.directory(id), path, parse); }
  optional<T>(id: string, path: string, parse: (v: unknown) => T): T | undefined {
    try { return this.read(id, path, parse); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }
  write<T>(id: string, path: string, value: T, parse: (v: unknown) => T, create = false) {
    this.check(); parse(value);
    let published: boolean;
    try { published = writeJsonFile(this.directory(id), path, value, parse, create); }
    catch (error) { this.fail(error); throw error; }
    requireThat(published, "子会话文件已存在。");
  }
  remove(id: string, path: string) {
    tryUnlink(join(this.directory(id), path));
  }
  create(value: AgentDescriptor, run: { generation: string; sequence: number; stop: boolean; startedAt: number }, acp: AcpSessionReference, ownerWorkspace = value.workspace) {
    this.check();
    acpReference(acp);
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    mkdirSync(this.directory(value.agentId), { mode: 0o700 });
    const hasOptions = Object.keys(value.options).length > 0;
    const record: AgentWorkerRecord = {
      agentId: value.agentId,
      release: value.release,
      workspace: value.workspace,
      ...(ownerWorkspace !== value.workspace ? { ownerWorkspace } : {}),
      parentSessionId: value.parentSessionId,
      generation: run.generation,
      sequence: run.sequence,
      stop: run.stop,
      startedAt: run.startedAt,
      acp: {
        backend: acp.backend,
        command: acp.command,
        args: acp.args,
        ...(acp.env ? { env: acp.env } : {}),
        ...(acp.permission ? { permission: acp.permission } : {}),
      },
      ...(hasOptions ? { options: value.options } : {}),
    };
    this.write(value.agentId, "worker.json", record, workerRecord, true);
  }
  worker(id: string): AgentWorkerRecord {
    return this.read(id, "worker.json", workerRecord);
  }
  list(): AgentWorkerRecord[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith(".")).flatMap(e => {
      const record = this.optional(e.name, "worker.json", workerRecord);
      return record ? [record] : [];
    });
  }
  private entries(id: string, dir: "inbox" | "interactions"): string[] {
    try { return readdirSync(join(this.directory(id), dir)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  }
  messages(id: string, requestId?: string): AgentMessage[] {
    const entries = requestId ? [fileId(requestId) + ".json"] : this.entries(id, "inbox").filter(n => n.endsWith(".json"));
    return entries
      .map(n => this.optional(id, "inbox/" + n, message)).filter(item => item !== undefined)
      .sort((a, b) => a.sequence - b.sequence);
  }
  removeMessage(id: string, requestId: string) {
    fileId(requestId);
    const dir = join(this.directory(id), "inbox");
    tryUnlink(join(dir, requestId + ".json"));
    tryRmdir(dir);
  }
  output(id: string): AgentOutput | undefined {
    return this.optional(id, "output.json", outputRecord);
  }
  /** Keep a copy for a synchronous caller until it has read the result, even if the next turn completes. */
  observeOutput(id: string, requestId: string) {
    const directory = `wait-${process.pid}-${fileId(requestId)}-${randomUUID()}`;
    this.ensureSubdirectory(id, directory);
    return {
      read: () => this.optional(id, directory + "/output.json", outputRecord),
      [Symbol.dispose]: () => rmSync(join(this.directory(id), directory), { recursive: true, force: true }),
    };
  }
  publishOutput(id: string, output: AgentOutput) {
    if (output.text.length > workerReportPageSize) {
      this.ensureSubdirectory(id, "reports");
      this.write(id, `reports/${fileId(output.cycleId)}.json`, output, outputRecord);
    }
    this.write(id, "output.json", output, outputRecord);
    const base = this.directory(id);

    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("wait-")) continue;
      const match = /^wait-(\d+)-(.+)-[0-9a-f-]{36}$/.exec(entry.name);
      if (!match) continue;
      try { process.kill(Number(match[1]), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          rmSync(join(base, entry.name), { recursive: true, force: true });
          continue;
        }
        if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      }
      if (!output.requestIds.includes(match[2]!)) continue;
      try { writeJsonFile(base, entry.name + "/output.json", output, outputRecord); }
      catch (error) {
        // A caller can cancel and remove its subscription while a turn is finishing.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  pagedReport(id: string, cycleId: string): AgentOutput | undefined {
    return this.optional(id, `reports/${fileId(cycleId)}.json`, outputRecord);
  }
  pendingInteractions(id: string, generation: string) {
    const names = this.entries(id, "interactions");
    return names.filter(n => n.endsWith(".json") && !n.endsWith("-reply.json") && !names.includes(n.slice(0, -5) + "-reply.json"))
      .flatMap(n => this.optional(id, "interactions/" + n, acpInteraction) ?? []).filter(item => item.generation === generation);
  }
  removeInteraction(id: string, requestId: string) {
    fileId(requestId);
    const dir = join(this.directory(id), "interactions");
    tryUnlink(join(dir, requestId + ".json"));
    tryUnlink(join(dir, requestId + "-reply.json"));
    tryRmdir(dir);
  }
  clearTransient(id: string) {
    const base = this.directory(id);
    if (!existsSync(base)) return;
    rmSync(join(base, "inbox"), { recursive: true, force: true });
    rmSync(join(base, "interactions"), { recursive: true, force: true });
    tryUnlink(join(base, "acp-answer.json"));
  }
  removeWorker(id: string) {
    rmSync(this.directory(id), { recursive: true, force: true });
    tryRmdir(this.root);
  }
  ensureSubdirectory(id: string, name: string) {
    privateDirectory(this.directory(id), name);
  }
  reference(id: string): AgentSessionReference {
    const w = this.worker(id);
    const saved = this.optional(id, "state.json", status);
    return {
      host: "acp",
      backend: w.acp.backend,
      command: w.acp.command,
      args: w.acp.args,
      ...(w.acp.env ? { env: w.acp.env } : {}),
      ...(w.acp.permission ? { permission: w.acp.permission } : {}),
      sessionId: saved?.sessionId ?? null,
      ...(saved?.capabilities ? { capabilities: saved.capabilities } : {}),
    };
  }
  /** Short controller edits are serialized; stale locks from dead processes are reclaimed automatically. */
  control<T>(work: () => T): T {
    this.check();
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const path = join(this.root, ".control");
    const token = randomUUID();
    const deadline = Date.now() + controlWaitMs;
    let reclaimedOnce = false;
    for (;;) {
      try {
        mkdirSync(path, { mode: 0o700 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if ((!reclaimedOnce || Date.now() < deadline) && tryReclaimStaleLock(path)) {
          reclaimedOnce = true;
          continue;
        }
        const owner = readLockOwner(path);
        if (owner?.pid === process.pid || Date.now() >= deadline) {
          throw Object.assign(
            new Error("子会话控制正在进行；稍后重试。若确认相关进程已停止，可手动移除残留锁目录：" + path),
            { code: "PBOT_CONTROL_BUSY" },
          );
        }
        Atomics.wait(sleepBuffer, 0, 0, Math.min(controlRetryDelayMs, Math.max(1, deadline - Date.now())));
      }
    }
    try {
      try {
        writeFileSync(join(path, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }), { mode: 0o600 });
      } catch { /* Lock directory already grants mutual exclusion. */ }
      return work();
    } finally {
      const owner = readLockOwner(path);
      if (!owner || owner.token === token) {
        rmSync(path, { recursive: true, force: true });
      }
    }
  }
  enqueue(id: string, text: string, delivery: AgentMessage["delivery"], files: string[] = [], requestId: string = randomUUID()) {
    fileId(requestId);
    const w = this.worker(id);
    const previous = this.optional(id, "inbox/" + requestId + ".json", message);
    if (previous) {
      requireThat(previous.generation === w.generation && previous.message === text && previous.delivery === delivery && canonical(previous.files) === canonical(files), "请求 ID 已被不同输入使用。");
      return previous;
    }
    w.sequence++;
    this.write(id, "worker.json", w, workerRecord);
    this.ensureSubdirectory(id, "inbox");
    const value: AgentMessage = { requestId, generation: w.generation, sequence: w.sequence, message: text, delivery, files };
    this.write(id, "inbox/" + value.requestId + ".json", value, message, true);
    return value;
  }
}
