import type { MessageArchive, MessageExchange, MessageHost, MessageSession } from "../../model/message.js";
import { requireThat } from "../../common/validation.js";
import { earliestTimestamp, messageArchiveId } from "../../storage/message-files.js";

/** Each native entry has one predecessor. A shortened observation can extend a known path, not erase its prefix. */
function mergeBranches(previous: string[][], observed: string[][], removed: Set<string>): string[][] {
  const parents = new Map<string, string | undefined>();
  for (const branch of [...previous, ...observed]) {
    let parent: string | undefined;
    for (const id of branch) {
      if (removed.has(id)) { parent = undefined; continue; }
      if (parent !== undefined || !parents.has(id)) parents.set(id, parent);
      parent = id;
    }
  }
  const internal = new Set(parents.values()), seen = new Set<string>(), branches: string[][] = [];
  for (const tip of parents.keys()) {
    if (internal.has(tip)) continue;
    const path: string[] = [];
    for (let id: string | undefined = tip; id !== undefined; id = parents.get(id)) {
      requireThat(path.length < parents.size, "消息分支包含循环引用。");
      path.push(id); seen.add(id);
    }
    branches.push(path.reverse());
  }
  requireThat(seen.size === parents.size, "消息分支包含循环引用。");
  return branches;
}

/** Merge a native session observation into its message archive without modifying persisted order invariants. */
export function indexMessages(session: MessageSession, previous?: MessageArchive, host: MessageHost = previous?.host ?? "pi"): MessageArchive {
  requireThat(!previous || (previous.host === host && previous.sessionId === session.sessionId), "消息会话与归档来源不匹配。");
  const allObserved = session.branches.flat();
  const earliest = earliestTimestamp(allObserved.map(item => item.from))
    ?? earliestTimestamp(allObserved.map(item => item.to));
  const id = previous?.id ?? messageArchiveId(host, session.sessionId, earliest);
  const exchanges = new Map(previous?.exchanges.map(item => [item.id, item]));
  const byEnd = new Map(previous?.exchanges.map(item => [item.entryIds.at(-1)!, item.id]));
  const observed = new Map<string, MessageExchange>();
  const branches = session.branches.map(branch => branch.map(value => {
    const end = value.entryIds.at(-1)!;
    const key = byEnd.get(end) ?? `${id}:0:${end}`;
    if (!observed.has(end)) {
      observed.set(end, value);
      const before = exchanges.get(key);
      // Compaction can leave only the last inputs and answer of an already archived exchange.
      if (!(before && value.entryIds.length < before.entryIds.length &&
        value.entryIds.every((entry, i) => entry === before.entryIds[before.entryIds.length - value.entryIds.length + i]))) {
        exchanges.set(key, {
          id: key,
          entryIds: [...value.entryIds],
          inputs: [...value.inputs],
          ...(value.inputTimes ? { inputTimes: [...value.inputTimes] } : {}),
          ...(value.assistant !== undefined ? { assistant: value.assistant } : {}),
          from: value.from,
          to: value.to,
          completed: value.completed,
        });
      }
    }
    return key;
  }));
  const parentId = session.parentEntryId;
  if (parentId) {
    const parent = previous?.exchanges.find(item => item.entryIds.includes(parentId));
    if (parent) for (const branch of branches) branch.unshift(parent.id);
  }
  const removed = new Set<string>();
  for (const end of session.supersededEntryIds ?? []) {
    const key = byEnd.get(end), item = key === undefined ? undefined : exchanges.get(key);
    if (item && !item.completed && !observed.has(end) && [...observed.values()].some(value =>
      item.entryIds.slice(0, -1).every(entry => value.entryIds.includes(entry)))) {
      removed.add(item.id); exchanges.delete(item.id);
    }
  }
  return {
    host,
    id,
    sessionId: session.sessionId,
    name: session.name,
    exchanges: [...exchanges.values()],
    branches: mergeBranches(previous?.branches ?? [], branches, removed),
  };
}

/** Return deduplicated exchanges in conversation order (branch order first, then any unbranched entries by timestamp). */
export function orderedMessageExchanges(archive: MessageArchive): (MessageExchange & { id: string })[] {
  const lookup = new Map(archive.exchanges.map(item => [item.id, item]));
  const seen = new Set<string>();
  const ordered: (MessageExchange & { id: string })[] = [];
  for (const branch of archive.branches) {
    for (const id of branch) {
      if (seen.has(id)) continue;
      const item = lookup.get(id);
      if (!item) continue;
      seen.add(id);
      ordered.push(item);
    }
  }
  const rest = archive.exchanges
    .filter(item => !seen.has(item.id))
    .sort((a, b) => a.from.localeCompare(b.from) || a.id.localeCompare(b.id));
  ordered.push(...rest);
  return ordered;
}

export function messageSessionTitle(archive: MessageArchive): string {
  return archive.name.trim();
}

export function messageSessionSpan(exchanges: readonly MessageExchange[]): { from: string; to: string; completed: boolean } {
  let first = Infinity, last = -Infinity;
  let from = "", to = "";
  for (const exchange of exchanges) {
    for (const time of [exchange.from, exchange.to]) {
      const ms = Date.parse(time);
      if (ms < first) { first = ms; from = time; }
      if (ms > last) { last = ms; to = time; }
    }
  }
  return { from, to, completed: exchanges.every(item => item.completed) };
}

/** Render an exchange's structured inputs and assistant reply as readable text for snippets or UI views. */
export function formatExchangeText(exchange: Pick<MessageExchange, "inputs" | "assistant">): string {
  const sections: string[] = [];
  for (const input of exchange.inputs) {
    if (input) sections.push(`Q: ${input}`);
  }
  if (exchange.assistant) {
    sections.push(`A: ${exchange.assistant}`);
  }
  return sections.join("\n\n");
}
