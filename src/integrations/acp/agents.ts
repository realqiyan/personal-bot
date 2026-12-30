import { fork, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentDescriptor, AgentHost, AgentOptions } from "../../model/agent.js";
import type { AcpBackend, AcpCommands, AcpModelsResult } from "../../model/acp.js";
import { AgentFiles, workerRecord } from "../../storage/agent-files.js";
import { requireThat } from "../../common/validation.js";
import { resourceRoot } from "../../common/paths.js";
import { acpLaunch, filterAcpStartOptions } from "./launch.js";

/** A member or probe must not inherit its coordinator's MCP session or control directory. */
function acpEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["PBOT_HOST", "PBOT_WORKSPACE_ROOT", "PBOT_MCP_SESSION_ID", "PBOT_MCP_AGENT_DIR", "PBOT_MCP_STANDALONE"]) {
    delete env[key];
  }
  return env;
}

/** Pure ACP v1 worker host; spawns isolated acp-worker child processes for any registered or custom harness. */
export class AcpWorkerHost implements AgentHost {
  readonly files: AgentFiles;
  readonly worker = resolve(resourceRoot, "../lib/extension/acp-worker.js");

  constructor(directory: string, public commands: AcpCommands = {}) {
    this.files = new AgentFiles(directory);
  }

  available(backend: AcpBackend) {
    requireThat(backend, "通过 worker_send 指定宿主时必须提供 backend（例如 pi、dsh、claude、antigravity、codex 或自定义 ACP 名称）。");
    requireThat(process.platform === "linux" || process.platform === "darwin", "ACP worker 当前支持 Linux 和 macOS。");
    requireThat(existsSync(this.worker), "缺少 ACP worker 构建产物；请先运行 npm run build。");
  }

  filterOptions(backend: AcpBackend, options: AgentOptions): AgentOptions {
    return filterAcpStartOptions(backend, options);
  }

  prepare(backend: AcpBackend, options: AgentOptions, configRoot: string) {
    return acpLaunch(backend, this.commands, options, configRoot);
  }

  /** Probe the backend's advertised settings in an isolated ACP process without prompting. */
  async inspectModels(backend: AcpBackend, workspace: string, configRoot: string, options: Pick<AgentOptions, "provider" | "model"> = {}, signal?: AbortSignal): Promise<AcpModelsResult> {
    signal?.throwIfAborted();
    this.available(backend);
    const filtered = this.filterOptions(backend, options);
    const reference = this.prepare(backend, filtered, configRoot);
    return await new Promise<AcpModelsResult>((resolveResult, reject) => {
      const child = fork(this.worker, ["--probe"], {
        cwd: workspace, env: acpEnvironment(), detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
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

  private process(id: string) {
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
    const leader = spawnSync("ps", ["-ww", "-p", String(record.pid), "-o", "args="], { encoding: "utf8" });
    if (leader.error) throw leader.error;
    requireThat(leader.status === 0 || leader.status === 1, "无法核实 ACP 执行进程的身份。");
    // A dead leader can leave its group alive. A reused PID must match this exact launch.
    const running = leader.status === 0;
    if (running && !leader.stdout.includes("--pbot-acp-agent " + id + " --generation " + record.generation) || denied && !running) return;
    return { generation: record.generation, pid: record.pid, running };
  }

  alive(id: string) {
    return this.process(id)?.running === true;
  }

  hasProcessGroup(id: string) {
    return Boolean(this.process(id));
  }

  launch(d: AgentDescriptor, directory: string, generation: string) {
    const child = spawn(process.execPath, [this.worker, "--pbot-acp-agent", d.agentId, "--generation", generation, "--directory", directory], {
      cwd: d.workspace, env: acpEnvironment(), detached: true, stdio: "ignore",
    });
    // spawn reports a failed exec asynchronously and leaves pid unset in that case.
    child.once("error", () => {});
    const pid = child.pid;
    requireThat(pid, "ACP 进程未能启动。请核对执行目录。");
    child.unref();
    try {
      const worker = this.files.worker(d.agentId);
      requireThat(worker.generation === generation && !worker.stop, "ACP 启动代次已失效。");
      this.files.write(d.agentId, "worker.json", { ...worker, pid }, workerRecord);
    } catch (error) {
      try { process.kill(-pid, "SIGKILL"); }
      catch (failure) {
        if ((failure as NodeJS.ErrnoException).code !== "ESRCH") throw new AggregateError([error, failure], "ACP 启动与清理失败。");
      }
      throw error;
    }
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
