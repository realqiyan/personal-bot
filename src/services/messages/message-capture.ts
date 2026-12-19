import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { MessageArchive, MessageExchange, MessageHost, MessageSession } from "../../model/message.js";
import type { MessageCapture } from "../../model/plugin-host.js";
import { workspaceMessageFiles } from "./workspace-messages.js";
import { inputTime } from "./message-window.js";
import { hasGeneratedEntryId, indexMessages } from "./message-index.js";

/** An incremental hook can update its own turn or extend a known tip. Never flatten sibling paths. */
function observationBase(archive: MessageArchive | undefined, turnEntry: string | undefined, answering: boolean): MessageExchange[] {
  if (!archive) return [];
  let base = turnEntry ? archive.exchanges.findLast(item => item.entryIds.includes(turnEntry)) : undefined;
  if (!base) {
    const tips = new Set(archive.branches.map(path => path.at(-1)));
    const possible = archive.exchanges.filter(item => tips.has(item.id) &&
      (tips.size === 1 || (answering && !turnEntry && !item.completed)));
    if (possible.length === 1) base = possible[0];
  }
  if (!base) return [];
  return [{
    ...base,
    inputs: [...base.inputs],
    ...(base.inputTimes ? { inputTimes: [...base.inputTimes] } : {}),
  }];
}

/** Last-input hooks have a generated ID until the transcript supplies native step IDs. */
function fallbackInput(item: MessageExchange, host: MessageHost): boolean {
  return !item.completed && hasGeneratedEntryId(item, host);
}

function matchLastInputs(host: MessageHost, session: MessageSession, previous?: MessageArchive) {
  const matches = new Map<string, MessageExchange>();
  const inputs = session.observedInputs;
  if (!inputs?.length || !previous) return matches;
  const byId = new Map(previous.exchanges.map(item => [item.id, item]));
  const provisionalBranches = previous.branches.filter(branch => {
    const tip = byId.get(branch.at(-1)!);
    return tip && fallbackInput(tip, host);
  });
  if (provisionalBranches.length !== 1) return matches;
  const prior = provisionalBranches[0]!.map(id => byId.get(id)!);
  const lastNative = prior.findLastIndex(item => !fallbackInput(item, host));
  const pending = prior.slice(lastNative + 1);

  // A stale or shortened transcript cannot consume another turn with the same wording.
  const anchor = prior[lastNative];
  const lastKnownInput = anchor ? inputs.findLastIndex(input => anchor.entryIds.includes(input.entryId)) : -1;
  if (anchor && lastKnownInput < 0) return matches;
  const previousIds = new Set(previous.exchanges.flatMap(item => item.entryIds));
  const available = inputs.slice(lastKnownInput + 1);
  const native = available.map(input => input.text);
  const texts = new Set(native);
  const candidates = pending.filter(item => item.assistant === undefined && item.inputs.length === 1 && texts.has(item.inputs[0]!));
  if (!candidates.length) return matches;

  // The first available snapshot can contain additional turns. Find the earliest
  // and latest ordered matches. Only an input at the same position in both is unambiguous.
  const earliest: number[] = [];
  let cursor = -1;
  for (const item of candidates) {
    cursor = native.indexOf(item.inputs[0]!, cursor + 1);
    if (cursor < 0) return matches;
    earliest.push(cursor);
  }
  cursor = native.length;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const item = candidates[i]!;
    cursor = native.lastIndexOf(item.inputs[0]!, cursor - 1);
    if (earliest[i] === cursor && !previousIds.has(available[cursor]!.entryId)) matches.set(available[cursor]!.entryId, item);
  }
  return matches;
}

/** Transcripts carry one native ID per input followed by the optional answer ID.
 * Preserve first observations when a later snapshot omits a step timestamp. */
function reconcileTranscript(host: MessageHost, session: MessageSession, previous?: MessageArchive, observedAt?: string): MessageSession {
  if (!session.observedInputs?.length || (!previous && !observedAt)) return session;
  const pending = matchLastInputs(host, session, previous);
  const supersededEntryIds = [...(session.supersededEntryIds ?? [])];
  for (const item of pending.values()) supersededEntryIds.push(item.entryIds[0]!);
  if (session.branches.every(branch => branch.every(item => item.to && item.inputTimes?.every(Boolean)))) {
    return { ...session, supersededEntryIds };
  }

  const inputs = new Map<string, { text: string; time: string }>();
  const answers = new Map<string, { text: string; time: string }>();
  for (const item of previous?.exchanges ?? []) {
    for (const [i, text] of item.inputs.entries()) {
      inputs.set(item.entryIds[i]!, { text, time: inputTime(item, i) });
    }
    if (item.assistant !== undefined) answers.set(item.entryIds.at(-1)!, { text: item.assistant, time: item.to });
  }
  const branches = session.branches.map(branch => branch.map(item => {
    const live = item === branch.at(-1) ? observedAt : undefined;
    const reply = answers.get(item.entryIds.at(-1)!);
    const answerTime = item.assistant === undefined ? undefined :
      item.to || (reply?.text === item.assistant && reply.time) || live || "";
    // Work backwards so a collection time cannot place a prompt after its reply.
    let next = answerTime ? Date.parse(answerTime) : Infinity;
    const inputTimes = item.inputs.map((_, i) => inputTime(item, i));
    for (let i = inputTimes.length - 1; i >= 0; i--) {
      if (!inputTimes[i]) {
        const id = item.entryIds[i]!;
        const prior = inputs.get(id);
        const time = (prior?.text === item.inputs[i] && prior?.time) || pending.get(id)?.from || live;
        if (time && Date.parse(time) <= next) inputTimes[i] = time;
      }
      if (inputTimes[i]) next = Date.parse(inputTimes[i]!);
    }
    // An undated answer is distinct from a turn still waiting for an answer.
    return { ...item, inputTimes, from: inputTimes[0] ?? item.from, to: answerTime ?? inputTimes.at(-1) ?? item.to };
  }));
  return { ...session, branches, supersededEntryIds };
}

function buildSession(host: MessageHost, capture: MessageCapture, previous?: MessageArchive): MessageSession | undefined {
  if (capture.kind === "session") {
    return capture.session.branches.length ? reconcileTranscript(host, capture.session, previous, capture.observedAt) : undefined;
  }
  const timestamp = capture.timestamp && Number.isFinite(Date.parse(capture.timestamp)) ? capture.timestamp : new Date().toISOString();
  // A native turn may span several exchanges when the user intervenes after a reply.
  const turnEntry = capture.turnId ? `${host}:turn:${capture.turnId}` : undefined;
  const branch = observationBase(previous, turnEntry, capture.kind === "answer");
  const turn = turnEntry ? branch.find(item => item.entryIds.includes(turnEntry)) : undefined;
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
    if (turn && turn.assistant === undefined && !turn.completed) {
      if (turn.inputs.at(-1) === input) return undefined;
      turn.inputTimes ??= turn.inputs.map((_, index) => index === 0 ? turn.from : "");
      turn.inputTimes.push(timestamp);
      turn.inputs.push(input);
      turn.to = timestamp;
    } else {
      // Keep the original reply and its time. The last entry identifies this exchange;
      // the native turn ID still routes subsequent inputs and the next answer.
      const entryIds = turn && turnEntry ? [turnEntry, freshEntryId()] : [turnEntry ?? freshEntryId()];
      branch.push({ entryIds, inputs: [input], inputTimes: [timestamp], from: timestamp, to: timestamp, completed: false });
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
      entryIds: [turnEntry ?? freshEntryId()],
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
