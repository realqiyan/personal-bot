import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { object } from "../common/json.js";
import { isOneOf, isPositiveInteger, requireThat } from "../common/validation.js";
import { internalPath, readJsonFile, syncDirectory, writeJsonFile } from "./atomic-json.js";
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
import { workerOptionKeys, type AcpSessionReference } from "../model/acp.js";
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

function validSelection(v: unknown) {
  return object(v) && ["provider", "model", "resolvedModel", "thinking"].every(key => v[key] === undefined || text(v[key])) &&
    (v.contextWindow === undefined || isPositiveInteger(v.contextWindow));
}

function validDefaults(value: unknown) {
  return object(value) && Object.entries(value).every(([field, item]) => isOneOf(field, workerOptionKeys) && text(item));
}

export function workerRecord(v: unknown): AgentWorkerRecord {
  requireThat(object(v) && text(v.agentId) && text(v.release) && text(v.workspace) && text(v.parentSessionId) &&
    (v.ownerWorkspace === undefined || text(v.ownerWorkspace)) &&
    (v.templateId === undefined || text(v.templateId)) &&
    text(v.generation) && Number.isSafeInteger(v.sequence) && typeof v.stop === "boolean" && number(v.startedAt) &&
    (v.pid === undefined || (Number.isSafeInteger(v.pid) && Number(v.pid) > 1)) &&
    (v.options === undefined || validSelection(v.options)) &&
    (v.defaults === undefined || validDefaults(v.defaults)) &&
    (v.optionSources === undefined || object(v.optionSources) && Object.entries(v.optionSources).every(([field, source]) =>
      isOneOf(field, workerOptionKeys) && (source === "template" || source === "workspace"))), "worker 控制记录无效。");
  fileId(v.agentId as string);
  requireThat(Number(v.sequence) >= 0, "任务轮次无效。");
  if (v.latestRequestId !== undefined) {
    requireThat(text(v.latestRequestId), "最近消息 ID 无效。");
    fileId(v.latestRequestId);
  }
  acpConfig(v.acp);
  return v as unknown as AgentWorkerRecord;
}

export function message(v: unknown): AgentMessage {
  requireThat(object(v) && text(v.requestId) && text(v.generation) && Number.isSafeInteger(v.sequence) && typeof v.message === "string" &&
    isOneOf(v.delivery, messageDeliveries) && Array.isArray(v.files) && v.files.every(text), "子会话消息无效。");
  fileId(v.requestId);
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
    requireThat(validSelection(v.selection), "ACP 模型选择无效。");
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
    (v.selection === undefined || validSelection(v.selection)) &&
    (v.context === undefined || v.context === "resumed" || v.context === "rebuilt") &&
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
    ...(record.templateId ? { templateId: record.templateId } : {}),
    ...(record.optionSources ? { optionSources: record.optionSources } : {}),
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
      ...(value.templateId ? { templateId: value.templateId } : {}),
      ...(value.optionSources ? { optionSources: value.optionSources } : {}),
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
    if (!entries.length) return [];
    // The worker sequence is the commit point. A link left by a dead sender is not an accepted input.
    const committed = this.worker(id).sequence;
    return entries
      .map(n => this.optional(id, "inbox/" + n, message))
      .filter(item => item !== undefined).filter(item => item.sequence <= committed)
      .sort((a, b) => a.sequence - b.sequence);
  }
  removeMessage(id: string, requestId: string) {
    fileId(requestId);
    const dir = join(this.directory(id), "inbox");
    tryUnlink(join(dir, requestId + ".json"));
    tryRmdir(dir);
  }
  private report(id: string, requestId: string) {
    const saved = this.optional(id, `reports/message-${fileId(requestId)}.json`, outputRecord);
    requireThat(!saved || saved.requestIds.includes(requestId), "报告与消息不匹配。");
    return saved;
  }
  output(id: string, requestId?: string): AgentOutput | undefined {
    if (requestId) {
      const saved = this.report(id, requestId);
      if (saved) return saved;
    }
    const latest = this.optional(id, "output.json", outputRecord);
    if (!requestId || latest?.requestIds.includes(requestId)) return latest;
    // The publisher can advance output.json between reads.
    return this.report(id, requestId);
  }

  /** The latest file is replaced atomically. Archives share its inode until task cleanup. */
  publishOutput(id: string, output: AgentOutput) {
    this.write(id, "output.json", output, outputRecord);
    this.retainOutput(id, output);
  }

  /** Only an existing inbox entry proves a missing input's sequence and original contents. */
  retainInputs(worker: AgentWorkerRecord) {
    const id = worker.agentId;
    for (const input of this.messages(id)) {
      if (input.generation !== worker.generation || this.turn(id, input.sequence)) continue;
      this.ensureSubdirectory(id, "turns");
      this.write(id, `turns/${input.sequence}.json`, input, message, true);
    }
  }

  /** Finish a publication interrupted between replacing output.json and linking the report. */
  retainOutput(id: string, output: AgentOutput, previousTurn?: number) {
    const names = output.requestIds.map(requestId => `message-${fileId(requestId)}.json`);
    if (output.text.length > workerReportPageSize) names.push(fileId(output.cycleId) + ".json");
    if (previousTurn) names.push(`turn-${previousTurn}.json`);
    if (!names.length) return;
    try {
      this.ensureSubdirectory(id, "reports");
      const base = this.directory(id), source = internalPath(base, "output.json");
      let changed = false;
      for (const name of names) {
        const path = internalPath(base, "reports/" + name);
        if (existsSync(path)) {
          const from = lstatSync(source), to = lstatSync(path);
          if (from.dev === to.dev && from.ino === to.ino) continue;
          const existing = readJsonFile(base, "reports/" + name, outputRecord);
          requireThat(existing.generation === output.generation && existing.cycleId === output.cycleId, "已有报告属于其他执行周期。");
          continue;
        }
        linkSync(source, path);
        changed = true;
      }
      if (changed) syncDirectory(join(base, "reports"));
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }

  previousTurn(id: string, sequence: number) {
    return this.optional(id, `reports/turn-${sequence}.json`, outputRecord)?.requestIds.at(-1);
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
  /** A turn keeps its original input even after the worker removes the inbox link. */
  turn(id: string, sequence: number) {
    requireThat(Number.isSafeInteger(sequence) && sequence > 0, "turn 必须是正整数。");
    const entry = this.optional(id, `turns/${sequence}.json`, message);
    requireThat(!entry || entry.sequence === sequence, "任务轮次与输入不匹配。");
    return entry;
  }

  /** Retire a staged input whose writer exited before committing worker.json. Never replay its contents. */
  private reconcileInput(worker: AgentWorkerRecord) {
    const id = worker.agentId;
    const staged = this.turn(id, worker.sequence + 1);
    if (!staged) return;
    this.removeMessage(id, staged.requestId);
    if (!this.report(id, staged.requestId)) {
      const now = Date.now();
      this.ensureSubdirectory(id, "reports");
      this.write(id, `reports/message-${fileId(staged.requestId)}.json`, {
        cycleId: staged.requestId, generation: staged.generation, startedAt: now, finishedAt: now,
        state: "interrupted", requestIds: [staged.requestId], text: "", error: "上一次入队未完成，未重放。",
      }, outputRecord, true);
    }
    worker.sequence = staged.sequence;
    worker.latestRequestId = staged.requestId;
    this.write(id, "worker.json", worker, workerRecord);
  }

  enqueue(id: string, text: string, delivery: AgentMessage["delivery"], files: string[] = []) {
    const w = this.worker(id);
    this.reconcileInput(w);
    const sequence = w.sequence + 1, requestId = randomUUID();
    const value: AgentMessage = {
      requestId, generation: w.generation, sequence, message: text, delivery, files,
    };
    this.ensureSubdirectory(id, "turns");
    this.ensureSubdirectory(id, "inbox");
    const base = this.directory(id), path = `turns/${sequence}.json`;
    this.write(id, path, value, message, true);
    try {
      linkSync(internalPath(base, path), internalPath(base, `inbox/${requestId}.json`));
      syncDirectory(join(base, "inbox"));
      this.write(id, "worker.json", { ...w, sequence, latestRequestId: requestId }, workerRecord);
    } catch (error) {
      this.fail(error);
      throw error;
    }
    return value;
  }
}
