import { fork, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentDescriptor, AgentHost, AgentOptions, AgentSessionReference } from "../../model/agent.js";
import type { AcpBackend, AcpCommands, AcpModelsResult } from "../../model/acp.js";
import { AgentFiles, status, workerRecord } from "../../storage/agent-files.js";
import { requireThat } from "../../common/validation.js";
import { resourceRoot } from "../../common/paths.js";
import { acpLaunch, filterAcpStartOptions } from "./launch.js";

/** Pure ACP v1 worker host; spawns isolated acp-worker child processes for any registered or custom harness. */
export class AcpWorkerHost implements AgentHost {
  readonly files: AgentFiles;
  readonly worker = resolve(resourceRoot, "../lib/extension/acp-worker.js");

  constructor(directory: string, public commands: AcpCommands = {}) {
    this.files = new AgentFiles(directory);
  }

  available(backend: AcpBackend) {
    requireThat(backend, "通过 worker_create 委派跨 Harness 专家时必须指定 backend（例如 pi、dsh、claude、antigravity、codex 或自定义 ACP 名称）。");
    requireThat(process.platform === "linux" || process.platform === "darwin", "ACP worker 当前支持 Linux 和 macOS。");
    requireThat(existsSync(this.worker), "缺少 ACP worker 构建产物；请先运行 npm run build。");
  }

  filterOptions(backend: AcpBackend, options: AgentOptions): AgentOptions {
    return filterAcpStartOptions(backend, options);
  }

  prepare(backend: AcpBackend, options: AgentOptions, configRoot: string) {
    return acpLaunch(backend, this.commands, options, configRoot);
  }

  /** Probe a backend's advertised model and thinking choices in an isolated ACP process without prompting. */
  async inspectModels(backend: AcpBackend, workspace: string, options: Pick<AgentOptions, "provider" | "model"> = {}, signal?: AbortSignal): Promise<AcpModelsResult> {
    signal?.throwIfAborted();
    this.available(backend);
    const filtered = this.filterOptions(backend, options);
    const reference = this.prepare(backend, filtered, workspace);
    return await new Promise<AcpModelsResult>((resolveResult, reject) => {
      const child = fork(this.worker, ["--probe"], {
        cwd: workspace, env: { ...process.env }, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
      });
      let result: AcpModelsResult | undefined, failure: Error | undefined;
      const stop = (reason: Error) => {
        failure = reason;
        if (child.pid) {
          try { process.kill(-child.pid, "SIGKILL"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error); }
        }
      };
      const timer = setTimeout(() => stop(new Error("ACP 模型探测超时。")), 30_000);
      const abort = () => stop(signal!.reason);
      signal?.addEventListener("abort", abort, { once: true });
      child.on("message", (message: { type?: string; result?: AcpModelsResult; error?: string }) => {
        if (message.type === "models" && message.result) result = message.result;
        if (message.type === "error") failure = new Error(message.error ?? "ACP 模型探测失败。");
      });
      child.once("error", error => { failure = error; });
      child.once("spawn", () => {
        if (signal?.aborted) return;
        child.send({
          reference,
          cwd: workspace,
          ...(filtered.provider ? { provider: filtered.provider } : {}),
          ...(filtered.model ? { model: filtered.model } : {}),
        });
      });
      child.once("close", code => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (result && code === 0 && !failure) resolveResult(result);
        else reject(failure ?? new Error("ACP 模型探测失败。"));
      });
    });
  }

  private process(id: string): { generation: string; pid: number } | undefined {
    const record = this.files.optional(id, "worker.json", workerRecord);
    if (!record?.pid) return;
    let denied = false;
    try { process.kill(-record.pid, 0); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return;
      if (code !== "EPERM") throw error;
      denied = true;
    }
    const leader = spawnSync("ps", ["-p", String(record.pid), "-o", "args="], { encoding: "utf8" });
    // A dead leader can leave its group alive. A reused leader must match our exact launch identity.
    if (leader.status === 0 && !leader.stdout.includes("--pbot-acp-agent " + id + " --generation " + record.generation) || denied && leader.status !== 0) return;
    return { generation: record.generation, pid: record.pid };
  }

  alive(id: string) {
    return Boolean(this.process(id));
  }

  async validateSession(d: AgentDescriptor, reference: AgentSessionReference) {
    requireThat(!this.alive(d.agentId), "ACP 成员仍在运行，不能恢复。");
    if (reference.sessionId === null) {
      const saved = this.files.optional(d.agentId, "state.json", status);
      requireThat(!saved?.activeRequestId, "ACP 输入交付状态不明；请核对原请求后新建成员。");
      return;
    }
    const generation = this.files.worker(d.agentId).generation;
    await new Promise<void>((resolveResult, reject) => {
      const child = this.spawn(d, generation, true);
      let validated = false, failure: Error | undefined;
      const timer = setTimeout(() => {
        failure = new Error("ACP 恢复校验超时。");
        if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error); } }
      }, 45_000);
      child.on("message", (message: { type?: string; error?: string }) => {
        if (message.type === "validated") validated = true;
        if (message.type === "error") failure = new Error(message.error ?? "ACP 恢复校验失败。");
      });
      child.once("error", error => { failure = error; });
      child.once("close", code => { clearTimeout(timer); if (validated && code === 0 && !failure) resolveResult(); else reject(failure ?? new Error("ACP 恢复校验失败；原代次和队列已保留。")); });
    });
  }

  private spawn(d: AgentDescriptor, generation: string, validate = false) {
    return fork(this.worker, ["--pbot-acp-agent", d.agentId, "--generation", generation, "--directory", this.files.directory(d.agentId),
      ...(validate ? ["--validate"] : [])], {
      cwd: d.workspace, env: { ...process.env }, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
    });
  }

  async launch(d: AgentDescriptor, _directory: string, generation: string, _reference: AgentSessionReference, _resume: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    const child = this.spawn(d, generation);
    await new Promise<void>((resolveResult, reject) => { child.once("spawn", resolveResult); child.once("error", reject); });
    const pid = child.pid;
    requireThat(pid, "ACP worker 没有进程身份。");
    try {
      this.files.control(() => {
        const w = this.files.worker(d.agentId);
        if (w.generation === generation) {
          w.pid = pid;
          this.files.write(d.agentId, "worker.json", w, workerRecord);
        }
      });
    } catch (error) {
      try { process.kill(-pid, "SIGKILL"); } catch (failure) { if ((failure as NodeJS.ErrnoException).code !== "ESRCH") throw new AggregateError([error, failure], "ACP 启动与清理失败。"); }
      throw error;
    }
    if (child.connected) child.disconnect();
    child.unref();
    if (signal.aborted) { await this.release(d.agentId, generation); signal.throwIfAborted(); }
  }

  async release(id: string, generation: string) {
    const record = this.process(id);
    if (!record || record.generation !== generation) return;
    const terminate = (signal: NodeJS.Signals) => {
      try { process.kill(-record.pid, signal); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    };
    terminate("SIGTERM");
    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      const current = this.process(id);
      if (!current || current.generation !== generation || current.pid !== record.pid) return;
      await delay(100);
    }
    const current = this.process(id);
    if (current?.generation === generation && current.pid === record.pid) terminate("SIGKILL");
  }
}
