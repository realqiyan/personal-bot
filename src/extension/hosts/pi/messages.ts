import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MessageExchange, MessageSession } from "../../../model/message.js";
import { recordMessageCapture } from "../../../services/messages/message-capture.js";
import type { Lifecycle, WorkspaceInstance } from "./lifecycle.js";

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(block => block?.type === "text" ? [String(block.text)] : block?.type === "image" ? ["[图片]"] : []).join("\n");
}

type Session = ExtensionContext["sessionManager"];
// Pi persists the triggering message after before_agent_start. The provisional
// end ID remains stable when we attach native entries and queued user inputs.
const pending = new WeakMap<WorkspaceInstance, { first: MessageExchange; leaf: string | null }>();

function save(instance: WorkspaceInstance, session: Session, branch: MessageExchange[], path?: ReturnType<Session["getBranch"]>) {
  const parent = path?.findLast(entry => entry.type === "message" &&
    (entry.message.role === "user" || entry.message.role === "assistant"));
  const observation: MessageSession = {
    sessionId: session.getSessionId(), name: session.getSessionName() ?? "", branches: [branch],
    ...(parent ? { parentEntryId: parent.id } : {}),
    // Only project old messages if native ID resolution fails.
    get parentHistory() { return path ? projectBranch(path) : []; },
  };
  return recordMessageCapture(instance.root, "pi", {
    kind: "session",
    session: observation,
  });
}

async function finishInput(instance: WorkspaceInstance, session: Session) {
  const current = pending.get(instance);
  if (!current) return;
  pending.delete(instance);
  const path = session.getBranch();
  const start = current.leaf === null ? 0 : path.findIndex(entry => entry.id === current.leaf) + 1;
  if (current.leaf !== null && !start) return;
  const branch = projectBranch(path.slice(start), current.first);
  if (branch.length) await save(instance, session, branch);
}

function projectBranch(entries: ReturnType<Session["getBranch"]>, first?: MessageExchange): MessageExchange[] {
  const branch: MessageExchange[] = [];
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "user") {
      if (first && !branch.length) {
        branch.push({ ...first, entryIds: [entry.id, ...first.entryIds] });
      } else {
        const text = messageText(message.content).trim();
        const time = new Date(message.timestamp);
        const from = Number.isFinite(time.getTime()) ? time.toISOString() : entry.timestamp;
        branch.push({ entryIds: [entry.id, "pi:" + entry.id], inputs: text ? [text] : [], from, to: from, completed: false });
      }
    } else if (message.role === "assistant" && branch.length) {
      const text = messageText(message.content).trim();
      const turn = branch.at(-1)!;
      // Only the observed end can be a parent. A tree jump into an earlier
      // tool call must never inherit an answer that has been discarded.
      turn.entryIds[0] = entry.id;
      if (text) turn.assistant = text;
      else delete turn.assistant;
      turn.to = entry.timestamp;
      turn.completed = !!text && message.stopReason === "stop" && !message.content.some(block => block.type === "toolCall");
    }
  }
  return branch;
}

export async function capturePiUserInput(
  instance: WorkspaceInstance, session: Session, prompt: string, images: unknown,
): Promise<void> {
  if (!instance.features.messages) return;
  const text = [prompt.trim(), messageText(images).trim()].filter(Boolean).join("\n");
  if (!text) return;
  try {
    await finishInput(instance, session);
    const now = new Date().toISOString();
    const first = { entryIds: ["pi:" + randomUUID()], inputs: [text], from: now, to: now, completed: false };
    const leaf = session.getLeafId();
    await save(instance, session, [first], session.getBranch());
    pending.set(instance, { first, leaf });
  } catch (error) { console.warn(`[personal-bot] 消息归档失败：${error}`); }
}

export function registerMessageEvents(pi: ExtensionAPI, lifecycle: Lifecycle) {
  const finish = async (ctx: ExtensionContext) => {
    const instance = lifecycle.active;
    if (!instance?.features.messages) return;
    try { await finishInput(instance, ctx.sessionManager); }
    catch (error) { console.warn(`[personal-bot] 消息归档失败：${error}`); }
  };
  pi.on("session_before_tree", (_event, ctx) => finish(ctx));
  pi.on("agent_settled", (_event, ctx) => finish(ctx));
}
