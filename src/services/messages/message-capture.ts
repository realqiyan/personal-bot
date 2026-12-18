import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { MessageArchive, MessageExchange, MessageHost, MessageSession } from "../../model/message.js";
import type { MessageCapture } from "../../model/plugin-host.js";
import { workspaceMessageFiles } from "./workspace-messages.js";
import { indexMessages, orderedMessageExchanges } from "./message-index.js";

function orderedExchanges(archive?: MessageArchive): MessageExchange[] {
  if (!archive) return [];
  return orderedMessageExchanges(archive).map(({ entryIds, inputs, assistant, from, to, completed }) => ({
    entryIds: [...entryIds],
    inputs: [...inputs],
    ...(assistant !== undefined ? { assistant } : {}),
    from,
    to,
    completed,
  }));
}

/** Last-input hooks have a generated ID until the transcript supplies native step IDs. */
function fallbackInput(item: MessageExchange, host: MessageHost): boolean {
  const id = item.entryIds[0] ?? "";
  return !item.completed && item.entryIds.length === 1 && id.startsWith(host + ":") &&
    /^\d+:[0-9a-f]{8}$/.test(id.slice(host.length + 1));
}

function reconcileLastInputs(host: MessageHost, session: MessageSession, previous?: MessageArchive): MessageSession {
  const inputs = session.observedInputs;
  if (!inputs?.length || !previous) return session;
  const byId = new Map(previous.exchanges.map(item => [item.id, item]));
  const provisionalBranches = previous.branches.filter(branch => {
    const tip = byId.get(branch.at(-1)!);
    return tip && fallbackInput(tip, host);
  });
  if (provisionalBranches.length !== 1) return session;
  const prior = provisionalBranches[0]!.map(id => byId.get(id)!);
  const lastNative = prior.findLastIndex(item => !fallbackInput(item, host));
  const pending = prior.slice(lastNative + 1);

  // A stale or shortened transcript cannot consume another turn with the same wording.
  const anchor = prior[lastNative];
  const lastKnownInput = anchor ? inputs.findLastIndex(input => anchor.entryIds.includes(input.entryId)) : -1;
  if (anchor && lastKnownInput < 0) return session;
  const previousIds = new Set(previous.exchanges.flatMap(item => item.entryIds));
  const available = inputs.slice(lastKnownInput + 1);
  const native = available.map(input => input.text);
  const texts = new Set(native);
  const candidates = pending.filter(item => item.assistant === undefined && item.inputs.length === 1 && texts.has(item.inputs[0]!));
  if (!candidates.length) return session;

  // The first available snapshot can contain additional turns. Find the earliest
  // and latest ordered matches. Only an input at the same position in both is unambiguous.
  const earliest: number[] = [];
  let cursor = -1;
  for (const item of candidates) {
    cursor = native.indexOf(item.inputs[0]!, cursor + 1);
    if (cursor < 0) return session;
    earliest.push(cursor);
  }
  const superseded = [...(session.supersededEntryIds ?? [])];
  cursor = native.length;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const item = candidates[i]!;
    cursor = native.lastIndexOf(item.inputs[0]!, cursor - 1);
    if (earliest[i] === cursor && !previousIds.has(available[cursor]!.entryId)) superseded.push(item.entryIds[0]!);
  }
  return { ...session, supersededEntryIds: superseded };
}

function buildSession(host: MessageHost, capture: MessageCapture, previous?: MessageArchive): MessageSession | undefined {
  if (capture.kind === "session") {
    return capture.session.branches.length ? reconcileLastInputs(host, capture.session, previous) : undefined;
  }
  const timestamp = capture.timestamp ?? new Date().toISOString();
  const branch = orderedExchanges(previous);
  // entryIds already identify native observations on disk. A turn keeps its ID
  // across steering, attachment-only inputs and Stop hooks arriving out of order.
  const turnEntry = capture.turnId ? `${host}:turn:${capture.turnId}` : undefined;
  const turn = turnEntry ? branch.find(item => item.entryIds.includes(turnEntry)) : undefined;
  const entryId = () => turnEntry ?? `${host}:${Date.now()}:${randomUUID().slice(0, 8)}`;
  const freshEntryId = () => `${host}:${Date.now()}:${randomUUID().slice(0, 8)}`;
  if (capture.kind === "input") {
    const text = capture.text.trim();
    if (!text && !turnEntry) return undefined;
    const input = text || "（无文本输入）";
    const latest = branch.at(-1);
    if (capture.lastInputOnly && latest && fallbackInput(latest, host) && latest.assistant === undefined &&
      latest.inputs.length === 1 && latest.inputs[0] === input) {
      return undefined;
    }
    if (turn) {
      if (turn.completed) {
        branch.push({ entryIds: [freshEntryId()], inputs: [input], from: timestamp, to: timestamp, completed: false });
      } else {
        if (turn.inputs.at(-1) === input) return undefined;
        turn.inputs.push(input);
        turn.to = timestamp;
      }
    } else {
      branch.push({ entryIds: [entryId()], inputs: [input], from: timestamp, to: timestamp, completed: false });
    }
    return { sessionId: capture.sessionId, name: previous?.name ?? "", branches: [branch] };
  }
  const assistantText = capture.assistantText.trim();
  if (!assistantText) return undefined;
  const target = turnEntry ? turn : branch.at(-1);
  if (target && (turnEntry || !target.completed || capture.isContinuation)) {
    if (target.completed && !capture.completed) return undefined;
    if (target.assistant === assistantText && target.completed === capture.completed) return undefined;
    target.assistant = assistantText;
    target.to = timestamp;
    target.completed = target.completed || capture.completed;
  } else {
    const userText = capture.userText?.trim();
    branch.push({
      entryIds: [entryId()],
      inputs: userText ? [userText] : [],
      assistant: assistantText,
      from: timestamp,
      to: timestamp,
      completed: capture.completed,
    });
  }
  return { sessionId: capture.sessionId, name: previous?.name ?? "", branches: [branch] };
}

/** Persist a host message observation atomically into `.pbot/messages/`. */
export async function recordMessageCapture(root: string, host: MessageHost, capture: MessageCapture): Promise<void> {
  const sessionId = capture.kind === "session" ? capture.session.sessionId : capture.sessionId;
  if (!sessionId) return;
  const files = workspaceMessageFiles(root, host);
  await files.writeWhenAvailable(() => {
    const previous = files.findBySessionId(host, sessionId);
    const session = buildSession(host, capture, previous);
    if (!session || !session.branches.length) return;
    const archive = indexMessages(session, previous, host);
    if (isDeepStrictEqual(archive, previous)) return;
    files.save(archive);
  });
}
