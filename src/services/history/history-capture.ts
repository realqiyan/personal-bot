import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { HistoryExchange, HistoryHost, HistorySession, RawHistory } from "../../model/history.js";
import type { HistoryCapture } from "../../model/plugin-host.js";
import { workspaceHistoryFiles } from "./workspace-history.js";
import { indexHistory, orderedRawExchanges } from "./history-index.js";

function orderedExchanges(raw?: RawHistory): HistoryExchange[] {
  if (!raw) return [];
  return orderedRawExchanges(raw).map(({ entryIds, text, from, to, completed }) => ({
    entryIds: [...entryIds],
    text,
    from,
    to,
    completed,
  }));
}

function replaceAssistantSuffix(text: string, assistantText: string): string {
  const marker = "\n\n助手：\n";
  const section = `助手：\n${assistantText}`;
  if (text === section || text.endsWith("\n\n" + section)) return text;
  if (!text || text.startsWith("助手：\n")) return section;
  const index = text.lastIndexOf(marker);
  if (index >= 0) return text.slice(0, index) + marker + assistantText;
  return text + marker + assistantText;
}

/** Last-input hooks have a generated ID until the transcript supplies native step IDs. */
function fallbackInput(item: HistoryExchange, host: HistoryHost): boolean {
  const id = item.entryIds[0] ?? "";
  return !item.completed && item.entryIds.length === 1 && id.startsWith(host + ":") &&
    /^\d+:[0-9a-f]{8}$/.test(id.slice(host.length + 1));
}

function reconcileLastInputs(host: HistoryHost, session: HistorySession, previous?: RawHistory): HistorySession {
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
  const native = available.map(input => "用户：\n" + input.text);
  const texts = new Set(native);
  const candidates = pending.filter(item => texts.has(item.text));
  if (!candidates.length) return session;

  // The first available snapshot can contain additional turns. Find the earliest
  // and latest ordered matches. Only an input at the same position in both is unambiguous.
  const earliest: number[] = [];
  let cursor = -1;
  for (const item of candidates) {
    cursor = native.indexOf(item.text, cursor + 1);
    if (cursor < 0) return session;
    earliest.push(cursor);
  }
  const superseded = [...(session.supersededEntryIds ?? [])];
  cursor = native.length;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const item = candidates[i]!;
    cursor = native.lastIndexOf(item.text, cursor - 1);
    if (earliest[i] === cursor && !previousIds.has(available[cursor]!.entryId)) superseded.push(item.entryIds[0]!);
  }
  return { ...session, supersededEntryIds: superseded };
}

function buildSession(host: HistoryHost, capture: HistoryCapture, previous?: RawHistory): HistorySession | undefined {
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
  if (capture.kind === "input") {
    const text = capture.text.trim();
    if (!text && !turnEntry) return undefined;
    const input = "用户：\n" + (text || "（无文本输入）");
    const latest = branch.at(-1);
    if (capture.lastInputOnly && latest && fallbackInput(latest, host) && latest.text === input) return undefined;
    if (turn) {
      turn.text += "\n\n" + input;
      turn.to = timestamp;
      turn.completed = false;
    } else {
      branch.push({ entryIds: [entryId()], text: input, from: timestamp, to: timestamp, completed: false });
    }
    return { sessionId: capture.sessionId, name: previous?.name ?? "", branches: [branch] };
  }
  const assistantText = capture.assistantText.trim();
  if (!assistantText) return undefined;
  const target = turnEntry ? turn : branch.at(-1);
  if (target && (turnEntry || !target.completed || capture.isContinuation)) {
    const updated = turnEntry && !target.completed
      ? target.text + "\n\n助手：\n" + assistantText
      : replaceAssistantSuffix(target.text, assistantText);
    if (target.text === updated && target.completed === capture.completed) return undefined;
    target.text = updated;
    target.to = timestamp;
    target.completed = capture.completed;
  } else {
    const userText = capture.userText?.trim();
    branch.push({
      entryIds: [entryId()],
      text: userText ? `用户：\n${userText}\n\n助手：\n${assistantText}` : `助手：\n${assistantText}`,
      from: timestamp,
      to: timestamp,
      completed: capture.completed,
    });
  }
  return { sessionId: capture.sessionId, name: previous?.name ?? "", branches: [branch] };
}

/** Persist a host raw history observation atomically into .pbot/history/raw/. */
export async function recordHistoryCapture(root: string, host: HistoryHost, capture: HistoryCapture): Promise<void> {
  const sessionId = capture.kind === "session" ? capture.session.sessionId : capture.sessionId;
  if (!sessionId) return;
  const files = workspaceHistoryFiles(root, host);
  await files.writeWhenAvailable(() => {
    const previous = files.listRaw(host).find(raw => raw.sessionId === sessionId);
    const session = buildSession(host, capture, previous);
    if (!session || !session.branches.length) return;
    const raw = indexHistory(session, previous, host);
    if (isDeepStrictEqual(raw, previous)) return;
    files.saveRaw(raw);
  });
}
