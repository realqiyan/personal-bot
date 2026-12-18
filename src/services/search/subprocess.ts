import { spawn } from "node:child_process";

const killGraceMs = 1_000;

export interface CommandRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface CommandRunOptions {
  cwd: string;
  timeoutMs: number;
  maxBuffer: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/** Run an external search subprocess with bounded output, timeout, and AbortSignal cancellation. */
export function runCommandAsync(
  command: string,
  args: readonly string[],
  options: CommandRunOptions,
): Promise<CommandRunResult> {
  const { cwd, timeoutMs, maxBuffer, env, signal } = options;
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("搜索已取消。"));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(command, args, {
      cwd,
      ...(env ? { env } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const terminate = () => {
      if (child.killed || child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill("SIGTERM"); } catch { /* Process may have exited. */ }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch { /* Process may have exited. */ }
          }
        }, killGraceMs);
        killTimer.unref();
      }
    };

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    child.once("exit", clearKillTimer);
    child.once("error", clearKillTimer);

    const onAbort = () => {
      terminate();
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(signal?.reason instanceof Error ? signal.reason : new Error("搜索已取消。"));
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        overflowed = true;
        terminate();
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) {
        overflowed = true;
        terminate();
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on("error", error => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ status: null, stdout: "", stderr: "", error: error.message });
    });

    child.on("close", code => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (timedOut) {
        resolvePromise({ status: null, stdout, stderr, error: `${command} 执行超时（${timeoutMs}ms）。` });
        return;
      }
      if (overflowed) {
        resolvePromise({ status: null, stdout, stderr, error: `${command} 输出超过上限。` });
        return;
      }
      resolvePromise({ status: code, stdout, stderr });
    });
  });
}
