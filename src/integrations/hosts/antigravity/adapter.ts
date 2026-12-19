import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { object } from "../../../common/json.js";
import { requireThat } from "../../../common/validation.js";
import type { MessageExchange, MessageSession } from "../../../model/message.js";
import type { HostEvent, PluginHostAdapter } from "../../../model/plugin-host.js";

const supportedEvents = ["SessionStart", "Stop"];

function cleanUserRequest(content: string): string {
  const matches = [...content.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)];
  const last = matches.at(-1);
  return (last ? last[1]! : content).trim();
}

export function projectAntigravityTranscript(sessionId: string, content: string, terminationReason?: string): MessageSession {
  const exchanges: MessageExchange[] = [];
  const observedInputs: { entryId: string; text: string }[] = [];
  const lines = content.split(/\r?\n/);
  let users: { id: string; text: string; time: string }[] = [];
  let answer: { id: string; text: string; time: string } | undefined;

  const finish = (completed: boolean) => {
    if (!users.length) return;
    const entryIds = [...users.map(u => u.id), ...(answer ? [answer.id] : [])];
    const from = users[0]!.time;
    const to = answer?.time ?? users.at(-1)!.time;
    const inputs = users.map(u => u.text);
    exchanges.push({
      entryIds,
      inputs,
      inputTimes: users.map(u => u.time),
      ...(answer ? { assistant: answer.text } : {}),
      from,
      to,
      completed,
    });
    users = [];
    answer = undefined;
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const trimmed = lines[lineIndex]!.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    if (!object(entry) || typeof entry.type !== "string") continue;
    const entryId = typeof entry.step_index === "number" && Number.isInteger(entry.step_index) && entry.step_index >= 0
      ? `agy:${entry.step_index}`
      : `agy:line:${lineIndex}`;
    const time = typeof entry.created_at === "string" && Number.isFinite(Date.parse(entry.created_at)) ? entry.created_at : "";
    if (entry.type === "USER_INPUT" && typeof entry.content === "string") {
      if (answer) finish(true);
      const cleaned = cleanUserRequest(entry.content);
      if (cleaned) {
        users.push({ id: entryId, text: cleaned, time });
        observedInputs.push({ entryId, text: cleaned });
      }
    } else if (entry.type === "PLANNER_RESPONSE" && users.length) {
      const hasToolCalls = Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0;
      if (hasToolCalls) {
        answer = undefined;
        continue;
      }
      const text = typeof entry.content === "string" ? entry.content.trim() : "";
      if (text) {
        answer = { id: entryId, text, time };
      }
    }
  }
  const completed = Boolean(answer) && (!terminationReason || terminationReason === "NO_TOOL_CALL");
  finish(completed);
  return {
    sessionId,
    name: "",
    branches: exchanges.length ? [exchanges] : [],
    observedInputs,
    // An earlier Stop can end on a user step that now belongs to a longer exchange.
    supersededEntryIds: exchanges.flatMap(exchange => exchange.entryIds.slice(0, -1)),
  };
}

async function readAntigravityTranscript(transcriptPath: string): Promise<string | undefined> {
  const fullPath = join(dirname(transcriptPath), "transcript_full.jsonl");
  for (const path of [fullPath, transcriptPath]) {
    try { return await readFile(path, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return undefined;
}

function workspaceFromPayload(cwd: string, payload?: unknown): string | undefined {
  const bound = process.env.PBOT_WORKSPACE_ROOT;
  if (bound) return bound;
  if (object(payload) && Array.isArray(payload.workspacePaths)) {
    const paths = payload.workspacePaths.filter((value): value is string => typeof value === "string" && value.length > 0);
    return paths.length === 1 ? paths[0] : undefined;
  }
  return cwd || undefined;
}

export async function antigravityWorkspaceRoot(cwd: string, payload?: unknown): Promise<string | undefined> {
  const directory = workspaceFromPayload(cwd, payload);
  if (!directory) return undefined;
  requireThat(isAbsolute(directory), "Antigravity 工作区需要绝对路径。");
  const root = await realpath(directory);
  requireThat((await stat(root)).isDirectory(), "Antigravity 工作区需要目录。");
  return root;
}

export function antigravityProjectPluginWorkspaceRoot(candidate?: string): string | undefined {
  if (!candidate) return undefined;
  let current = resolve(candidate);
  for (;;) {
    const parent = dirname(current);
    const grandParent = dirname(parent);
    const workspace = dirname(grandParent);
    if (
      basename(current) === "personal-bot" &&
      basename(parent) === "plugins" &&
      basename(grandParent) === ".agents" &&
      workspace !== grandParent
    ) {
      return workspace;
    }
    if (parent === current) return undefined;
    current = parent;
  }
}

const boundWorkspaceRoot = () =>
  process.env.PBOT_WORKSPACE_ROOT ||
  antigravityProjectPluginWorkspaceRoot(fileURLToPath(import.meta.url)) ||
  antigravityProjectPluginWorkspaceRoot(process.argv[1]) ||
  antigravityProjectPluginWorkspaceRoot(process.cwd());

export const antigravityAdapter: PluginHostAdapter = {
  host: "antigravity",
  boundWorkspaceRoot,
  mcpClientRoots: true,
  nativeRootAgents: true,
  nativeWorkspaceSkills: true,
  indexBundledSkills: true,
  initCommandHint: "pbot init",
  usage: "用法：pbot plugin antigravity init|status",
  resolveRoot(cwd, rawPayload) {
    return antigravityWorkspaceRoot(cwd, rawPayload);
  },
  parseEvent(value): HostEvent {
    requireThat(object(value) && typeof value.hookEventName === "string", "Antigravity hook 输入无效。");
    const event = value.hookEventName;
    if (!supportedEvents.includes(event)) return { kind: "ignore" };
    const cwd = typeof value.cwd === "string" ? value.cwd : "";
    if (event === "SessionStart") {
      return {
        kind: "inject-context", role: "coordinator", isSessionStart: true, cwd, raw: value,
        ...(typeof value.conversationId === "string" ? { sessionId: value.conversationId } : {}),
      };
    }
    return { kind: "record-message", cwd, raw: value };
  },
  async extractMessages(event) {
    if (event.kind !== "record-message" || !object(event.raw)) return undefined;
    const sessionId = typeof event.raw.conversationId === "string" ? event.raw.conversationId.trim() : "";
    if (!sessionId) return undefined;
    const observedAt = new Date().toISOString();
    const lastUserInput = typeof event.raw.lastUserInput === "string" ? cleanUserRequest(event.raw.lastUserInput) : "";
    const terminationReason = typeof event.raw.terminationReason === "string" ? event.raw.terminationReason : undefined;
    const transcriptPath = typeof event.raw.transcriptPath === "string" ? event.raw.transcriptPath.trim() : "";
    if (transcriptPath) {
      const content = await readAntigravityTranscript(transcriptPath);
      if (content) {
        const session = projectAntigravityTranscript(sessionId, content, terminationReason);
        const latest = session.branches[0]?.at(-1);
        if (latest) {
          // A delayed transcript can end before the input that triggered this Stop.
          const current = !lastUserInput || latest.inputs.includes(lastUserInput);
          return { kind: "session", session, ...(current ? { observedAt } : {}) };
        }
      }
    }
    if (lastUserInput) return { kind: "input", sessionId, text: lastUserInput, lastInputOnly: true, timestamp: observedAt };
    return undefined;
  },
  formatPass() {
    return {};
  },
  formatContext(_event, context) {
    return {
      injectSteps: [
        { systemMessage: { systemMessage: context.text } },
      ],
    };
  },
};
