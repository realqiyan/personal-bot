import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { AgentFiles, toDescriptor } from "../../storage/agent-files.js";
import { acpReference } from "../../storage/acp-files.js";
import type { AcpModelSelection, AcpSessionReference } from "../../model/acp.js";
import { AcpAgentRun } from "../../services/agents/acp-run.js";
import { AgentRun } from "../../services/agents/agent-run.js";
import { taskHistory } from "../../services/agents/task-history.js";
import { AcpOptionError, openAcp } from "../../integrations/acp/connection.js";
import { withAcpCli } from "../../integrations/acp/cli.js";
import { acpContent } from "../../integrations/acp/input.js";
import { workerPbotServer } from "../mcp/mount.js";
import { resolveAcpHarness } from "../../integrations/acp/registry.js";
import { loadWorkspaceContext } from "../../integrations/agent-resources.js";
import { readWorkspaceConfig, requireWorkspaceWorkers, workspaceFeatures } from "../../services/workspace/workspace-config.js";
import { discoverManagedWorkspaceSkills, discoverWorkspaceSkills } from "../../services/workspace/workspace-skills.js";
import { object } from "../../common/json.js";
import { resourceRoot } from "../../common/paths.js";
import { requireThat } from "../../common/validation.js";
import { packageVersion, releaseLine } from "../../common/version.js";

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function sendIpc(message: unknown): Promise<void> {
  return new Promise(resolveSend => {
    if (!process.connected || !process.send) { resolveSend(); return; }
    process.send(message, undefined, undefined, () => resolveSend());
  });
}

function permissionDescription(request: RequestPermissionRequest) {
  const call = request.toolCall;
  const detail = call.rawInput === undefined ? "" : JSON.stringify(call.rawInput);
  return [call.title ?? "工具调用", call.kind ? "类型：" + call.kind : "", call.locations?.length ? "路径：" + call.locations.map(item => item.path).join(", ") : "",
    detail ? "参数：" + (detail.length > 2000 ? detail.slice(0, 2000) + "…" : detail) : ""].filter(Boolean).join("\n");
}

async function runProbe() {
  const lifetime = new AbortController();
  const stop = () => lifetime.abort(new Error("ACP 模型探测已取消。"));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    const payload = await new Promise<{ reference: AcpSessionReference; cwd: string; provider?: string; model?: string }>((resolvePayload, rejectPayload) => {
      const timer = setTimeout(() => rejectPayload(new Error("缺少 ACP 模型探测参数。")), 5000);
      process.once("message", (value: unknown) => {
        clearTimeout(timer);
        if (!object(value)) { rejectPayload(new Error("ACP 模型探测参数必须是对象。")); return; }
        resolvePayload(value as { reference: AcpSessionReference; cwd: string; provider?: string; model?: string });
      });
      process.once("disconnect", () => { clearTimeout(timer); rejectPayload(new Error("ACP 模型探测通道已断开。")); });
    });
    const reference = acpReference(payload.reference);
    requireThat(typeof payload.cwd === "string" && payload.cwd.length > 0, "缺少 ACP 模型探测目录。");
    const env: NodeJS.ProcessEnv = { ...process.env, ...(reference.env ?? {}) };
    const connection = await openAcp(reference, payload.cwd, env, {
      update() {},
      async permission() { return { outcome: { outcome: "cancelled" } }; },
    }, lifetime.signal);
    try {
      if (payload.model) {
        await connection.configure({
          ...(payload.provider ? { provider: payload.provider } : {}),
          model: payload.model,
        });
      }
      await sendIpc({
        type: "models",
        result: {
          backend: reference.backend,
          ...connection.choices(),
          selection: connection.selection(),
        },
      });
    } finally {
      await connection.close();
    }
  } catch (error) {
    await sendIpc({ type: "error", error: errorMessage(error) });
    process.exitCode = 1;
  } finally {
    lifetime.abort();
    if (process.connected) process.disconnect();
  }
}

async function runWorker(args: string[]) {
  const option = (name: string) => args[args.indexOf(name) + 1];
  const directory = option("--directory"), id = option("--pbot-acp-agent"), generation = option("--generation");
  requireThat(directory && id && generation, "缺少 ACP worker 启动信息。");
  const files = new AgentFiles(dirname(directory));
  requireThat(files.directory(id) === directory, "ACP worker 目录不匹配。");
  const record = files.worker(id);
  const d = toDescriptor(record), saved = files.reference(id);
  requireThat(d.agentId === id && releaseLine(d.release) === releaseLine(packageVersion), "ACP worker 身份或版本不匹配。");
  const lifetime = new AbortController();
  const agentRun = new AgentRun(files, id, generation);
  let execution: AcpAgentRun | undefined;
  const stop = () => { void execution?.stop().catch(error => lifetime.abort(error)); if (!execution) lifetime.abort(); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);

  async function main() {
    requireThat(files.worker(id!).generation === generation, "ACP worker 启动代次已失效。");
    const harness = resolveAcpHarness(saved.backend);
    const exactAnswer = Boolean(harness.exactAnswer);
    const packageRoot = resolve(resourceRoot, "..");
    const configuration = await readWorkspaceConfig(d.workspace);
    if (configuration.present || record.ownerWorkspace === undefined) requireWorkspaceWorkers(configuration, d.workspace);
    // Restored records may predate CLI selection. A saved explicit path still wins.
    const reference = withAcpCli(saved, harness.cli, record.ownerWorkspace ?? d.workspace);
    const features = workspaceFeatures(configuration);
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PBOT_SUBAGENT_RUN_ID: id!,
      PBOT_WORKSPACE_ROOT: d.workspace,
      PBOT_SUBAGENT_DIR: directory!,
      PBOT_SUBAGENT_GENERATION: generation!,
    };
    const prepared = harness.prepareLaunch
      ? await harness.prepareLaunch({ reference, workspace: d.workspace, directory: directory!, packageRoot, options: d.options, env: baseEnv, features })
      : { command: { ...reference, args: [...reference.args] }, env: { ...baseEnv, ...(reference.env ?? {}) } };

    let prompt: string | undefined;
    if (!exactAnswer) {
      const workspaceSkills = features.skills
        ? [
          ...await discoverManagedWorkspaceSkills(d.workspace),
          ...(!harness.nativeWorkspaceSkills ? await discoverWorkspaceSkills(d.workspace) : []),
        ]
        : [];
      if (features.prompts || workspaceSkills.length > 0) {
        prompt = (await loadWorkspaceContext({
          host: reference.backend,
          root: d.workspace,
          role: "general-purpose",
          includePrompts: features.prompts,
          includeRootAgents: !harness.nativeRootAgents,
          workspaceSkills,
        })).text;
      }
    }

    const mcpServer = features.mcp && !harness.mountsPbotMcp
      ? await workerPbotServer(d.workspace, id!, prepared.env)
      : undefined;

    // Only publish selection after requested model/thinking options are applied so callers can detect startup readiness.
    let configured = false;
    const saveSelection = (selection: AcpModelSelection) => {
      if (!configured) return;
      const w = files.worker(id!);
      if (w.generation === generation && !w.stop) agentRun.setSelection(selection);
    };

    const connection = await openAcp(prepared.command, d.workspace, prepared.env, {
      sessionUnavailable: () => agentRun.setSession(null),
      selection: saveSelection,
      update(update) {
        if (!configured) return;
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          execution?.update({ kind: "text", text: update.content.text, ...(update.messageId ? { messageId: update.messageId } : {}) });
        } else if (update.sessionUpdate === "agent_thought_chunk") {
          execution?.update({ kind: "thought" });
        } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          execution?.update({ kind: update.sessionUpdate === "tool_call" ? "tool" : "activity", activity: update.name ?? update.title ?? "工具" });
        }
      },
      async permission(request, signal) {
        if (!configured || !execution?.acceptsInteraction) return { outcome: { outcome: "cancelled" } };
        const policy = reference.permission ?? "ask";
        const pick = (...kinds: string[]) => kinds.map(kind => request.options.find(item => item.kind === kind)).find(Boolean)?.optionId;
        // ask forwards the request to the parent session; allow/deny follow the workspace's explicit configuration.
        const optionId = policy === "allow" ? pick("allow_once", "allow_always")
          : policy === "deny" ? pick("reject_once", "reject_always")
          : await execution.permission(permissionDescription(request),
            request.options.map(({ optionId, name, kind }) => ({ optionId, name, kind })), signal);
        return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
      },
      async elicitation(request, signal) {
        if (!configured || !execution?.acceptsInteraction) return { action: "cancel" };
        if (request.mode === "form") {
          const schema = "requestedSchema" in request && object(request.requestedSchema)
            ? request.requestedSchema
            : { type: "object", properties: {} };
          const reply = await execution.elicitation({ mode: "form", message: request.message, schema }, signal);
          if (reply.action === "accept") return { action: "accept", content: reply.content ?? {} };
          return reply.action === "decline" ? { action: "decline" } : { action: "cancel" };
        }
        if (request.mode === "url" && "url" in request && typeof request.url === "string" && request.url.length > 0) {
          const reply = await execution.elicitation({ mode: "url", message: request.message, url: request.url }, signal);
          if (reply.action === "accept") return { action: "accept" };
          return reply.action === "decline" ? { action: "decline" } : { action: "cancel" };
        }
        return { action: "decline" };
      },
    }, lifetime.signal, {
      harness,
      ...(prompt ? { systemPrompt: prompt } : {}),
      ...(prepared.sessionMeta ? { sessionMeta: prepared.sessionMeta } : {}),
      ...(prepared.defaultThinking ? { defaultThinking: prepared.defaultThinking } : {}),
      ...(mcpServer ? { mcpServer } : {}),
    });

    try {
      requireThat(!prompt || !harness.requireSystemPrompt || connection.systemPrompt,
        `${reference.backend} ACP 后端需要支持 systemPrompt，以加载专家职责与工作区资料。`);
      // Resolve settings once per process. Follow-ups always use the task's pinned configuration.
      try {
        await connection.configure(d.options, record.defaults);
      } catch (error) {
        if (!(error instanceof AcpOptionError)) throw error;
        const source = d.optionSources?.[error.field];
        const label = source === "template" ? `模板 ${d.templateId}` : source === "workspace" ? "工作区默认配置" : "任务配置";
        throw new Error(`${label}的 ${error.message}`, { cause: error });
      }
      if (!record.defaults) agentRun.saveDefaults(connection.configValues());
      const currentWorker = files.worker(id!);
      requireThat(currentWorker.generation === generation && !currentWorker.stop, "ACP 启动已取消。");
      let sessionId = harness.eagerSessionId || connection.resumed ? connection.sessionId : null;
      agentRun.setSession(sessionId, connection.capabilities);
      configured = true;
      saveSelection(connection.selection());
      let firstInput = true;
      execution = new AcpAgentRun(files, d, generation!, {
        signal: connection.signal,
        async prompt(request) {
          const prefix: string[] = [];
          const context = firstInput && request.sequence > 1 ? (connection.resumed ? "resumed" : "rebuilt") : undefined;
          if (firstInput && !exactAnswer && prompt && !connection.resumed && !connection.systemPrompt) prefix.push(prompt);
          if (context === "rebuilt") {
            const guide = await readFile(resolve(resourceRoot, "prompts/task-history.md"), "utf8");
            prefix.push(guide.trim() + "\n" + taskHistory(files, id!, request.sequence));
          }
          const message = [...prefix, request.message].join("\n\n---\n\n");
          const content = await acpContent({ ...request, message }, connection.images, connection.signal);
          const w = files.worker(id!);
          requireThat(w.generation === generation && !w.stop, "ACP 输入已取消或启动代次变化。");
          connection.signal.throwIfAborted();
          if (sessionId === null) {
            sessionId = connection.sessionId;
            agentRun.setSession(sessionId, connection.capabilities);
          }
          firstInput = false;
          const { stopReason } = await connection.prompt(content);
          return { stopReason, selection: connection.selection(), ...(context ? { context } : {}) };
        },
        cancel: () => connection.cancel(),
      }, exactAnswer, agentRun);
      await execution.run();
    } finally {
      try { await connection.close(); } finally { await execution?.settled(); }
    }
  }

  // A cancellation can arrive before the ACP handshake returns and the execution loop begins.
  const startup = setInterval(() => {
    if (execution) { clearInterval(startup); return; }
    try {
      const worker = files.worker(id);
      if (worker.generation !== generation || worker.stop) lifetime.abort(new Error("ACP 启动已取消。"));
    } catch (error) { lifetime.abort(error); }
  }, 100);
  let failure: string | undefined;
  try {
    await main();
  } catch (error) {
    failure = errorMessage(error);
    process.exitCode = 1;
  } finally {
    clearInterval(startup);
    lifetime.abort();
    files.control(() => agentRun.close(failure));
  }
}

const args = process.argv.slice(2);
if (args.includes("--probe")) await runProbe();
else await runWorker(args);
