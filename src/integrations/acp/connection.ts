import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import * as acp from "@agentclientprotocol/sdk";
import { workerOptionKeys, type AcpConfigValues, type AcpHarnessAdapter, type AcpModelSelection, type AcpSessionReference, type WorkerOptions } from "../../model/acp.js";
import type { AgentOptions } from "../../model/agent.js";
import type { PbotServer } from "../../model/workspace-mcp.js";
import { object } from "../../common/json.js";
import { requireThat } from "../../common/validation.js";
import { packageVersion } from "../../common/version.js";
import { acpChoices, acpConfigValues, acpModelSelection, acpModelValue, acpOption, acpThinkingValue, acpWindowValue } from "./model-selection.js";
import { resolveAcpHarness } from "./registry.js";

export function acpFailure(error: unknown): unknown {
  return error instanceof acp.RequestError && error.data !== undefined
    ? new Error(error.message + "：" + JSON.stringify(error.data), { cause: error }) : error;
}

export class AcpOptionError extends Error {
  constructor(readonly field: keyof WorkerOptions, value: string | number, cause: unknown) {
    const reason = acpFailure(cause);
    super(`${field}=${value}。${reason instanceof Error ? reason.message : String(reason)}`, { cause });
  }
}

export interface AcpCallbacks {
  sessionUnavailable?(): void;
  update(update: acp.SessionUpdate): void | Promise<void>;
  selection?(selection: AcpModelSelection): void;
  permission(request: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse>;
  elicitation?(request: acp.CreateElicitationRequest, signal: AbortSignal): Promise<acp.CreateElicitationResponse>;
}

export interface OpenAcpOptions {
  readonly harness?: AcpHarnessAdapter;
  readonly systemPrompt?: string;
  readonly sessionMeta?: Record<string, unknown>;
  readonly defaultThinking?: string;
  readonly mcpServer?: PbotServer;
}

/** One ACP v1 connection. The worker owns its process group and business state; harness hooks stay in AcpHarnessAdapter. */
export async function openAcp(
  reference: AcpSessionReference,
  cwd: string,
  env: NodeJS.ProcessEnv,
  callbacks: AcpCallbacks,
  signal: AbortSignal,
  openOptions: OpenAcpOptions = {},
) {
  signal.throwIfAborted();
  const harness = openOptions.harness ?? resolveAcpHarness(reference.backend);
  const child = spawn(reference.command, reference.args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const lifetime = new AbortController();
  const cancel = AbortSignal.any([signal, lifetime.signal]);
  const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
  child.once("error", error => lifetime.abort(error));
  child.once("exit", (code, termination) => lifetime.abort(new Error("ACP 进程退出：" + (termination ?? code))));
  child.stderr.resume();
  child.stdin.on("error", () => {});
  let sessionId: string | undefined;
  let options: acp.SessionConfigOption[] = [];
  let resolvedModel: string | undefined;
  let effectiveThinking = openOptions.defaultThinking;
  const selection = (): AcpModelSelection => ({
    ...acpModelSelection(reference.backend, options, effectiveThinking),
    ...(resolvedModel ? { resolvedModel } : {}),
  });
  let updating = Promise.resolve();
  let app = acp.client({ name: "personal-bot" })
    .onRequest(acp.methods.client.session.requestPermission, async ctx => {
      if (cancel.aborted || ctx.params.sessionId !== sessionId) return { outcome: { outcome: "cancelled" as const } };
      return callbacks.permission(ctx.params, cancel);
    })
    .onRequest(acp.methods.client.elicitation.create, async ctx => {
      if (cancel.aborted || !callbacks.elicitation) return { action: "cancel" as const };
      // Request-scoped elicitations (e.g. authentication) do not belong to a task turn.
      if (!sessionId || !("sessionId" in ctx.params) || ctx.params.sessionId !== sessionId) return { action: "cancel" as const };
      return callbacks.elicitation(ctx.params, cancel);
    })
    .onNotification(acp.methods.client.session.update, ctx => {
      // Load may replay before its response. Output from replay never becomes a new report.
      if (ctx.params.sessionId !== sessionId || cancel.aborted) return;
      updating = updating.then(async () => {
        if (ctx.params.update.sessionUpdate === "config_option_update") {
          const before = acpModelSelection(reference.backend, options);
          options = ctx.params.update.configOptions;
          if (acpModelSelection(reference.backend, options).model !== before.model) resolvedModel = undefined;
          callbacks.selection?.(selection());
        }
        await callbacks.update(ctx.params.update);
      });
      void updating.catch(error => lifetime.abort(error));
      return updating;
    });
  if (harness.customNotificationMethod && harness.parseCustomNotification) {
    const parse = harness.parseCustomNotification;
    app = app.onNotification(harness.customNotificationMethod, (value: unknown) => value, ctx => {
      if (!sessionId || cancel.aborted) return;
      const parsed = parse(ctx.params, sessionId);
      if (!parsed?.resolvedModel) return;
      const model = parsed.resolvedModel;
      updating = updating.then(() => { resolvedModel = model; callbacks.selection?.(selection()); });
      void updating.catch(error => lifetime.abort(error));
      return updating;
    });
  }
  const connection = await app.connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>, { maxMessageBytes: 8 * 1024 * 1024 }));
  const abort = () => connection.close(cancel.reason);
  cancel.addEventListener("abort", abort, { once: true });
  if (cancel.aborted) abort();
  const connected = AbortSignal.any([cancel, connection.signal]);
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    try {
      if (sessionId && initialized?.agentCapabilities?.sessionCapabilities?.close && !connection.signal.aborted) {
        await connection.agent.request(acp.methods.agent.session.close, { sessionId }, { cancellationSignal: AbortSignal.timeout(5000), stopWaitingOnCancel: true });
      }
    } finally {
      cancel.removeEventListener("abort", abort);
      connection.close(); child.stdin.end();
      if (child.exitCode === null) child.kill("SIGTERM");
      const grace = new AbortController();
      try { await Promise.race([exited, delay(1500, undefined, { signal: grace.signal })]); }
      finally { grace.abort(); }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.stdout.destroy(); child.stderr.destroy();
      await exited;
    }
  })();
  let initialized: acp.InitializeResponse | undefined;
  try {
    initialized = await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: 1,
      clientCapabilities: callbacks.elicitation ? { elicitation: { form: {}, url: {} } } : {},
      clientInfo: { name: "personal-bot", version: packageVersion },
    }, { cancellationSignal: AbortSignal.any([cancel, AbortSignal.timeout(30_000)]), stopWaitingOnCancel: true });
    requireThat(initialized.protocolVersion === 1, "目标宿主没有协商 ACP v1。");
    const advertised = initialized.agentCapabilities;
    const capabilities = {
      resume: Boolean(advertised?.sessionCapabilities?.resume),
      load: advertised?.loadSession === true,
      close: Boolean(advertised?.sessionCapabilities?.close),
    };
    const { mcpServer } = openOptions;
    const setup = {
      cwd,
      mcpServers: mcpServer ? [{
        name: "pbot", command: mcpServer.command, args: mcpServer.args,
        env: Object.entries(mcpServer.env).map(([name, value]) => ({ name, value })),
      }] : [],
      ...(openOptions.sessionMeta ? { _meta: openOptions.sessionMeta } : {}),
      ...(openOptions.systemPrompt && advertised?.sessionCapabilities?.systemPrompt ? {
        systemPrompt: { mode: "append" as const, content: [{ type: "text" as const, text: openOptions.systemPrompt }] },
      } : {}),
    };
    let startupInfo: string | undefined;
    const original = reference.sessionId;
    if (original !== null && (capabilities.resume || capabilities.load)) {
      const params = { ...setup, sessionId: original };
      const timeout = { cancellationSignal: AbortSignal.any([cancel, AbortSignal.timeout(30_000)]), stopWaitingOnCancel: true };
      try {
        const restored = capabilities.resume
          ? await connection.agent.request<acp.ResumeSessionResponse>(acp.methods.agent.session.resume, params, timeout)
          : await connection.agent.request<acp.LoadSessionResponse>(acp.methods.agent.session.load, params, timeout);
        sessionId = original;
        options = restored.configOptions ?? [];
      } catch (error) {
        // Resource-not-found covers other resources too. Only accept an exact missing-session response.
        if (!callbacks.sessionUnavailable || !(error instanceof acp.RequestError)) throw error;
        const missing = error.code === -32002 && object(error.data) && error.data.sessionId === original;
        if (!missing && !harness.isMissingSession?.(error.code, error.data, original)) throw error;
      }
    }
    const resumed = sessionId !== undefined;
    if (!resumed) {
      if (original !== null) {
        requireThat(callbacks.sessionUnavailable, "目标 ACP 后端无法恢复已有会话。");
        callbacks.sessionUnavailable();
      }
      const created = await connection.agent.request<acp.NewSessionResponse>(acp.methods.agent.session.new, setup, { cancellationSignal: AbortSignal.any([cancel, AbortSignal.timeout(30_000)]), stopWaitingOnCancel: true });
      sessionId = created.sessionId; options = created.configOptions ?? [];
      if (object(created._meta) && object(created._meta.piAcp) && typeof created._meta.piAcp.startupInfo === "string") {
        startupInfo = created._meta.piAcp.startupInfo;
      }
    }
    requireThat(sessionId, "ACP 后端没有返回会话 ID。");
    const activeId = sessionId;

    // Changing model can replace the other selectors. Resolve each value against the latest response.
    async function configure(requested: AgentOptions, defaults?: AcpConfigValues) {
      requireThat(!requested.provider || requested.model, "provider 需要同时指定目标 model。");
      const expected: AcpConfigValues = {};
      for (const key of workerOptionKeys) {
        // A stored native ID is already resolved, including provider-qualified IDs and "auto".
        const saved = defaults?.[key];
        const supplied = saved ?? requested[key];
        if (supplied === undefined) continue;
        try {
          const option = acpOption(options, key);
          requireThat(option, `后端 ${reference.backend} 没有提供可用的 ${key} 设置。`);
          let value: string;
          if (saved !== undefined) value = saved;
          else if (typeof supplied === "number") value = acpWindowValue(options, supplied).value;
          else if (key === "model") value = acpModelValue(reference.backend, options, supplied, requested.provider).value;
          else value = acpThinkingValue(options, supplied).value;
          expected[key] = value;
          if (option.currentValue !== value) {
            const changed = await connection.agent.request(acp.methods.agent.session.setConfigOption,
              { sessionId: activeId, configId: option.id, value },
              { cancellationSignal: AbortSignal.any([cancel, AbortSignal.timeout(30_000)]), stopWaitingOnCancel: true });
            await updating;
            options = changed.configOptions;
            if (key === "model") resolvedModel = undefined;
          }
          requireThat(acpOption(options, key)?.currentValue === value, "后端未确认所选值。");
          if (key === "thinking") effectiveThinking = saved !== undefined || value === "default" ? openOptions.defaultThinking : undefined;
        } catch (error) {
          throw new AcpOptionError(key, supplied, error);
        }
      }
      // A later setting must not silently undo an earlier one.
      for (const key of workerOptionKeys) {
        const value = expected[key];
        if (value !== undefined && acpOption(options, key)?.currentValue !== value) {
          throw new AcpOptionError(key, value, "与其他设置冲突。");
        }
      }
      const applied = selection();
      callbacks.selection?.(applied);
      return applied;
    }
    return {
      sessionId: activeId, resumed, capabilities, signal: connected, close, images: advertised?.promptCapabilities?.image === true,
      systemPrompt: Boolean(advertised?.sessionCapabilities?.systemPrompt),
      ...(startupInfo ? { startupInfo } : {}),
      selection,
      choices: () => acpChoices(options),
      configValues: () => acpConfigValues(options),
      configure,
      async prompt(content: acp.ContentBlock[]) {
        try {
          const response = await connection.agent.request(acp.methods.agent.session.prompt, { sessionId: activeId, prompt: content });
          await updating; cancel.throwIfAborted(); return response;
        } catch (error) { throw acpFailure(error); }
      },
      async cancel() {
        if (!connection.signal.aborted) await connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: activeId });
      },
    };
  } catch (error) {
    await close().catch(() => {}); throw acpFailure(error);
  }
}
