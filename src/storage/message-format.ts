import { object } from "../common/json.js";
import { isMessageIdentifier, requireThat } from "../common/validation.js";
import type { MessageArchive, MessageExchange, MessageIdentity } from "../model/message.js";
import { fileId } from "./file-access.js";

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");
const fields = (value: object, names: readonly string[]) => Object.keys(value).every(key => names.includes(key));

const archiveFields = ["host", "id", "sessionId", "name", "exchanges", "branches"];
const exchangeFields = ["id", "entryIds", "inputs", "inputTimes", "assistant", "from", "to", "completed"];
const legacyExchangeFields = ["id", "entryIds", "text", "from", "to", "completed"];

export { isMessageIdentifier as isMessageHost } from "../common/validation.js";

function identity(value: unknown): asserts value is MessageIdentity {
  requireThat(
    object(value) && isMessageIdentifier(value.host) && typeof value.id === "string" &&
    typeof value.sessionId === "string" && value.sessionId.length > 0,
    "消息归档身份无效。",
  );
  fileId(value.id);
}

export function matchIdentity(value: MessageIdentity, expected: MessageIdentity) {
  for (const key of ["host", "id", "sessionId"] as const) {
    requireThat(value[key] === expected[key], `消息归档 ${key} 不匹配，预期 ${expected[key]}，实际 ${value[key]}。`);
  }
}

function exchange(value: unknown): value is MessageExchange & { id: string } {
  return object(value) &&
    typeof value.id === "string" && value.id.length > 0 &&
    strings(value.entryIds) &&
    strings(value.inputs) &&
    (value.inputTimes === undefined || (strings(value.inputTimes) && value.inputTimes.length === value.inputs.length)) &&
    (value.assistant === undefined || typeof value.assistant === "string") &&
    typeof value.from === "string" &&
    typeof value.to === "string" &&
    typeof value.completed === "boolean";
}

export function messageArchive(value: unknown): MessageArchive {
  identity(value);
  requireThat(
    object(value) && fields(value, archiveFields) && typeof value.name === "string" &&
    Array.isArray(value.exchanges) && Array.isArray(value.branches),
    "消息归档格式无效。",
  );
  const ids = new Set<string>();
  for (const item of value.exchanges) {
    requireThat(exchange(item) && fields(item, exchangeFields) && item.entryIds.length > 0, "消息问答或其来源条目 ID 无效。");
    requireThat(item.id !== value.id && !ids.has(item.id), "消息问答 ID 重复：" + item.id);
    ids.add(item.id);
  }
  for (const branch of value.branches) {
    requireThat(
      strings(branch) && new Set(branch).size === branch.length && branch.every(id => ids.has(id)),
      "消息分支包含重复或未知的问答 ID。",
    );
  }
  return value as unknown as MessageArchive;
}

/** Split 0.4 concatenated `用户：\n...\n\n助手：\n...` text into structured inputs/assistant fields. */
export function splitLegacyExchangeText(text: string, completed = true): { inputs: string[]; assistant?: string } {
  if (text.startsWith("助手：\n")) {
    return { inputs: [], assistant: text.slice("助手：\n".length) };
  }
  const marker = "\n\n助手：\n";
  const index = completed ? text.lastIndexOf(marker) : -1;
  const userPart = index >= 0 ? text.slice(0, index) : text;
  const assistant = index >= 0 ? text.slice(index + marker.length) : undefined;
  let inputs: string[];
  if (userPart.startsWith("用户：\n")) {
    const rest = userPart.slice("用户：\n".length);
    inputs = rest ? rest.split("\n\n用户：\n") : [];
  } else {
    inputs = userPart ? [userPart] : [];
  }
  return assistant !== undefined ? { inputs, assistant } : { inputs };
}

/** Parse and convert a 0.4 JSON raw history archive into the 0.5 structured MessageArchive contract. */
export function legacyRawArchive(value: unknown): MessageArchive {
  identity(value);
  requireThat(
    object(value) && fields(value, archiveFields) && typeof value.name === "string" &&
    Array.isArray(value.exchanges) && Array.isArray(value.branches),
    "旧版消息归档无效。",
  );
  const exchanges = value.exchanges.map(item => {
    requireThat(
      object(item) &&
      fields(item, legacyExchangeFields) &&
      typeof item.id === "string" && item.id.length > 0 &&
      strings(item.entryIds) && item.entryIds.length > 0 &&
      typeof item.text === "string" &&
      typeof item.from === "string" &&
      typeof item.to === "string" &&
      typeof item.completed === "boolean",
      "旧版消息问答格式无效。",
    );
    const { inputs, assistant } = splitLegacyExchangeText(item.text, item.completed);
    return {
      id: item.id,
      entryIds: [...item.entryIds],
      inputs,
      ...(assistant !== undefined ? { assistant } : {}),
      from: item.from,
      to: item.to,
      completed: item.completed,
    };
  });
  return messageArchive({
    host: value.host,
    id: value.id,
    sessionId: value.sessionId,
    name: value.name,
    exchanges,
    branches: value.branches,
  });
}

/** Re-key an archive and its exchange/branch IDs to a new canonical `<host>-<dd>-<sessionId>` id. */
export function rekeyMessageArchive(archive: MessageArchive, nextId: string): MessageArchive {
  fileId(nextId);
  if (archive.id === nextId) return archive;
  const oldPrefix = archive.id + ":0:";
  const idMap = new Map<string, string>();
  const used = new Set<string>();
  const exchanges = archive.exchanges.map(item => {
    requireThat(item.entryIds.length > 0, "消息问答缺少来源条目 ID。");
    const suffix = item.id.startsWith(oldPrefix) ? item.id.slice(oldPrefix.length) : item.entryIds.at(-1)!;
    const mapped = `${nextId}:0:${suffix}`;
    requireThat(!used.has(mapped), "重映射后的消息问答 ID 重复：" + mapped);
    used.add(mapped);
    idMap.set(item.id, mapped);
    return { ...item, id: mapped };
  });
  const branches = archive.branches.map(branch => branch.map(id => {
    const mapped = idMap.get(id);
    requireThat(mapped !== undefined, "消息分支引用了未知的问答 ID：" + id);
    return mapped;
  }));
  return messageArchive({
    host: archive.host,
    id: nextId,
    sessionId: archive.sessionId,
    name: archive.name,
    exchanges,
    branches,
  });
}
