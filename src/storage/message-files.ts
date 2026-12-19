import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { isMessageIdentifier, requireThat } from "../common/validation.js";
import type { MessageArchive, MessageHost } from "../model/message.js";
import { internalPath, readJsonFile, syncDirectory } from "./atomic-json.js";
import { readYamlFile, writeYamlFile } from "./atomic-yaml.js";
import { fileId, privateDirectory } from "./file-access.js";
import { legacyRawArchive, matchIdentity, messageArchive } from "./message-format.js";

const staleLockMs = 30_000;
const rgUnsafeChars = /[\u0000-\u001f\u007f-\u00a0\u2028\u2029\ufeff]/;

const yearPattern = /^\d{4}$/;
const monthPattern = /^(?:0[1-9]|1[0-2])$/;
const relativeYamlPattern = /^(?:\d{4}\/(?:0[1-9]|1[0-2])|unknown)\/[^/]+\.yaml$/;
export const unknownMessageBucket = "unknown";
const pendingMessageWrites = new Map<string, Promise<void>>();

function ordinaryDirectory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  requireThat(stat.isDirectory() && !stat.isSymbolicLink(), "消息目录必须使用普通目录：" + path);
  return true;
}

function ordinaryFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return Boolean(stat && stat.isFile() && !stat.isSymbolicLink());
}

function sharedDirectory(path: string) {
  const parent = dirname(path);
  return (basename(parent) !== ".pbot" || ordinaryDirectory(parent)) && ordinaryDirectory(path);
}

function ensureDirectory(path: string) {
  if (sharedDirectory(path)) return;
  const first = mkdirSync(path, { recursive: true, mode: 0o700 });
  requireThat(sharedDirectory(path), "无法创建消息目录：" + path);
  if (first) {
    const existing = dirname(resolve(first));
    for (let child = resolve(path); child !== existing && child !== dirname(child); child = dirname(child)) {
      syncDirectory(realpathSync(dirname(child)));
    }
  }
}

export function earliestTimestamp(values: readonly (string | undefined)[]): string | undefined {
  let bestMs: number | undefined;
  let bestValue: string | undefined;
  for (const value of values) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) continue;
    if (bestMs === undefined || ms < bestMs) {
      bestMs = ms;
      bestValue = value;
    }
  }
  return bestValue;
}

/** Resolve UTC YYYY/MM bucket and DD day string from an ISO timestamp, falling back to "unknown". */
export function messageDateParts(timestamp?: string): { bucket: string; day?: string } {
  if (!timestamp) return { bucket: unknownMessageBucket };
  const ms = Date.parse(timestamp);
  if (Number.isNaN(ms)) return { bucket: unknownMessageBucket };
  const date = new Date(ms);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return { bucket: `${year}/${month}`, day };
}

export function messageBucketFromTimestamp(timestamp?: string): string {
  return messageDateParts(timestamp).bucket;
}

export function messageArchiveEarliest(archive: Pick<MessageArchive, "exchanges">): string | undefined {
  return earliestTimestamp(archive.exchanges.map(item => item.from))
    ?? earliestTimestamp(archive.exchanges.map(item => item.to));
}

export function messageArchiveBucket(archive: Pick<MessageArchive, "exchanges">): string {
  return messageBucketFromTimestamp(messageArchiveEarliest(archive));
}

function safeSessionSlug(sessionId: string): string {
  if (/^[A-Za-z0-9_-]{1,96}$/.test(sessionId)) return sessionId;
  const cleaned = sessionId.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "session";
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
  return `${cleaned}-${hash}`;
}

/** Build the canonical archive ID / filename stem: `<host>-<dd>-<sessionId>` (or `<host>-<sessionId>` if undated). */
export function messageArchiveId(host: MessageHost, sessionId: string, timestamp?: string): string {
  requireThat(isMessageIdentifier(host), "消息来源无效。");
  requireThat(sessionId.length > 0, "会话 ID 不能为空。");
  const { day } = messageDateParts(timestamp);
  const slug = safeSessionSlug(sessionId);
  const prefix = day ? `${host}-${day}-` : `${host}-`;
  const candidate = prefix + slug;
  if (candidate.length <= 128) return fileId(candidate);
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
  const maxSlug = Math.max(1, 128 - prefix.length - 13);
  return fileId(`${prefix}${slug.slice(0, maxSlug)}-${hash}`);
}

const topLevelFiles = (directory: string, ext: ".yaml" | ".json") =>
  readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith(ext))
    .map(entry => entry.name)
    .sort();

function bucketDirs(directory: string): string[] {
  if (!ordinaryDirectory(directory)) return [];
  const buckets: string[] = [];
  const entries = readdirSync(directory, { withFileTypes: true });
  const years = entries
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && yearPattern.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a));
  for (const year of years) {
    const yearDir = join(directory, year);
    const months = readdirSync(yearDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && monthPattern.test(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => b.localeCompare(a));
    for (const month of months) buckets.push(`${year}/${month}`);
  }
  if (entries.some(entry => entry.isDirectory() && !entry.isSymbolicLink() && entry.name === unknownMessageBucket)) {
    buckets.push(unknownMessageBucket);
  }
  return buckets;
}

function listBucketFiles(directory: string, ext: ".yaml" | ".json"): string[] {
  if (!ordinaryDirectory(directory)) return [];
  const results: string[] = [];
  for (const bucket of bucketDirs(directory)) {
    const dir = join(directory, bucket);
    for (const name of topLevelFiles(dir, ext)) {
      results.push(`${bucket}/${name}`);
    }
  }
  return results;
}

function listAllFiles(directory: string, ext: ".yaml" | ".json"): string[] {
  if (!ordinaryDirectory(directory)) return [];
  const results = [...topLevelFiles(directory, ext)];
  for (const bucket of bucketDirs(directory)) {
    const dir = join(directory, bucket);
    for (const name of topLevelFiles(dir, ext)) {
      results.push(`${bucket}/${name}`);
    }
  }
  return results;
}

function locateBucketFile(directory: string, name: string): string | undefined {
  if (!ordinaryDirectory(directory)) return undefined;
  for (const bucket of bucketDirs(directory)) {
    if (ordinaryFile(join(directory, bucket, name))) return `${bucket}/${name}`;
  }
  return undefined;
}

const yamlFilename = (id: string) => fileId(id) + ".yaml";
const jsonFilename = (id: string) => fileId(id) + ".json";
const diagnostic = (path: string, error: unknown) => path + ": " + String(error);

function optional<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function namedArchive(value: unknown, relPath: string): MessageArchive {
  const archive = messageArchive(value);
  requireThat(basename(relPath) === yamlFilename(archive.id), "消息文件名与归档 ID 不匹配。");
  return archive;
}

function namedLegacyJson(value: unknown, relPath: string): MessageArchive {
  const archive = legacyRawArchive(value);
  requireThat(basename(relPath) === jsonFilename(archive.id), "旧版消息文件名与归档 ID 不匹配。");
  return archive;
}

/**
 * Use ripgrep when available to pre-filter candidate YAML files containing any literal query token.
 * Queries containing control characters or quotes fall back to direct Node reading to avoid false negatives.
 */
export function findCandidateYamlFilesAny(
  directory: string,
  terms: readonly string[],
): { files: string[]; engine: "rg" | "node" } {
  if (!ordinaryDirectory(directory)) return { files: [], engine: "node" };
  const cleaned = [...new Set(terms.map(term => term.trim()).filter(Boolean))].slice(0, 12);
  if (!cleaned.length) return { files: listBucketFiles(directory, ".yaml"), engine: "node" };

  const allSafe = cleaned.every(term => !rgUnsafeChars.test(term) && JSON.stringify(term).slice(1, -1) === term);
  if (allSafe) {
    const args = [
      "--ignore-case",
      "--fixed-strings",
      "--files-with-matches",
      "--glob", "*.yaml",
      "--no-ignore",
      "--hidden",
    ];
    for (const term of cleaned) args.push(`--regexp=${term}`);
    args.push("--", directory);
    const result = spawnSync("rg", args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 10_000 });
    if (!result.error && (result.status === 0 || result.status === 1)) {
      if (result.status === 1) return { files: [], engine: "rg" };
      const base = resolve(directory);
      const matched: string[] = [];
      for (const line of result.stdout.split(/\r?\n/)) {
        const trimmedLine = line.trim();
        if (!trimmedLine) continue;
        const rel = relative(base, resolve(trimmedLine)).replaceAll("\\", "/");
        if (relativeYamlPattern.test(rel)) {
          matched.push(rel);
        }
      }
      return { files: matched, engine: "rg" };
    }
  }

  return { files: listBucketFiles(directory, ".yaml"), engine: "node" };
}

export function findCandidateYamlFiles(
  directory: string,
  query: string,
): { files: string[]; engine: "rg" | "node" } {
  return findCandidateYamlFilesAny(directory, query.trim() ? [query] : []);
}

export interface LegacyMessageInventory {
  legacyHistoryJsonCount: number;
  legacyHistoryYamlCount: number;
  total: number;
  message?: string;
}

export interface LocatedMessageArchive {
  archive: MessageArchive;
  /** Relative path under `.pbot/messages/`, e.g. `2026/12/pi-18-<sessionId>.yaml`. */
  relPath: string;
}

export class MessageFiles {
  #warnings: string[] = [];

  constructor(
    readonly directory: string,
    readonly host: MessageHost = "pi",
  ) {
    requireThat(isMessageIdentifier(host), "消息来源无效。");
  }

  get warnings(): readonly string[] { return this.#warnings; }

  /** Legacy `.pbot/history/raw/` sibling directory for explicit 0.4 -> 0.5 migration. */
  get legacyHistoryDirectory(): string { return join(dirname(this.directory), "history"); }
  get legacyHistoryRawDirectory(): string { return join(this.legacyHistoryDirectory, "raw"); }

  private isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  private readLockOwner(lock: string): { pid?: unknown; startedAt?: unknown; token?: unknown } | undefined {
    try {
      const raw = readFileSync(join(lock, "owner.json"), "utf8");
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" ? parsed as { pid?: unknown; startedAt?: unknown; token?: unknown } : undefined;
    } catch {
      return undefined;
    }
  }

  private tryReclaimStaleLock(lock: string): boolean {
    const stat = lstatSync(lock, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const ageMs = Date.now() - stat.mtimeMs;
    const owner = this.readLockOwner(lock);
    let stale = false;
    if (owner) {
      if (typeof owner.pid === "number") {
        if (this.isProcessAlive(owner.pid)) return false;
        stale = true;
      } else if (typeof owner.startedAt === "number") {
        stale = Date.now() - owner.startedAt > staleLockMs;
      } else {
        stale = ageMs > staleLockMs;
      }
    } else {
      // owner.json may not be written yet by a concurrent acquirer; rely on ageMs.
      stale = ageMs > staleLockMs;
    }
    if (!stale) return false;
    const reclaimed = `${lock}.stale-${randomUUID().slice(0, 8)}`;
    try {
      renameSync(lock, reclaimed);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    try { rmSync(reclaimed, { recursive: true, force: true }); } catch { /* Best-effort cleanup. */ }
    return true;
  }

  private hasLiveLock(lock: string): boolean {
    const stat = lstatSync(lock, { throwIfNoEntry: false });
    if (!stat) return false;
    return !this.tryReclaimStaleLock(lock);
  }

  private hasAnyLiveHostLock(): boolean {
    if (!ordinaryDirectory(this.directory)) return false;
    for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
      if (!entry.name.startsWith(".write-") || entry.name === ".write-migrate" || entry.name.includes(".stale-")) {
        continue;
      }
      if (this.hasLiveLock(join(this.directory, entry.name))) return true;
    }
    return false;
  }

  private withLock<T>(lockName: string, label: string, operation: () => T): T {
    ensureDirectory(this.directory);
    const lock = join(this.directory, lockName);
    const token = randomUUID();
    const acquire = () => { mkdirSync(lock, { mode: 0o700 }); };
    try {
      acquire();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!this.tryReclaimStaleLock(lock)) {
        throw Object.assign(new Error("消息写锁被占用：" + label), { code: "PBOT_MESSAGE_BUSY" });
      }
      try {
        acquire();
      } catch (retryError) {
        if ((retryError as NodeJS.ErrnoException).code === "EEXIST") {
          throw Object.assign(new Error("消息写锁被占用：" + label), { code: "PBOT_MESSAGE_BUSY" });
        }
        throw retryError;
      }
    }
    try {
      try {
        writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }), { mode: 0o600 });
      } catch { /* Lock directory already grants mutual exclusion. */ }
      return operation();
    } finally {
      const owner = this.readLockOwner(lock);
      if (!owner || owner.token === token) {
        rmSync(lock, { recursive: true, force: true });
      }
    }
  }

  /** Synchronous host write lock for message archive files, mutually exclusive with migration. */
  control<T>(operation: () => T): T {
    const migrateLock = join(this.directory, ".write-migrate");
    if (this.hasLiveLock(migrateLock)) {
      throw Object.assign(new Error("消息写锁被占用：migrate"), { code: "PBOT_MESSAGE_BUSY" });
    }
    return this.withLock(".write-" + this.host, this.host, () => {
      if (this.hasLiveLock(migrateLock)) {
        throw Object.assign(new Error("消息写锁被占用：migrate"), { code: "PBOT_MESSAGE_BUSY" });
      }
      return operation();
    });
  }

  /** Preserve local event order while waiting for writers in other host processes. */
  async writeWhenAvailable(operation: () => void): Promise<void> {
    const key = join(this.directory, ".write-" + this.host);
    const previous = pendingMessageWrites.get(key);
    const write = async () => {
      if (previous) await previous.catch(() => {});
      const deadline = Date.now() + 3000;
      for (;;) {
        try { return this.control(operation); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "PBOT_MESSAGE_BUSY" || Date.now() >= deadline) throw error;
        }
        await delay(25);
      }
    };
    const pending = write();
    pendingMessageWrites.set(key, pending);
    try { await pending; }
    finally { if (pendingMessageWrites.get(key) === pending) pendingMessageWrites.delete(key); }
  }

  /** Synchronous migration lock for explicit legacy archive migration, mutually exclusive with host writes. */
  controlMigration<T>(operation: () => T): T {
    return this.withLock(".write-migrate", "migrate", () => {
      if (this.hasAnyLiveHostLock()) {
        throw Object.assign(new Error("消息写锁被占用：正在写入消息归档"), { code: "PBOT_MESSAGE_BUSY" });
      }
      return operation();
    });
  }

  migrationNotice(): string | undefined {
    return this.detectLegacyFiles().message;
  }

  private isLegacyPendingMigration(relPath: string, kind: "json" | "yaml"): boolean {
    try {
      const parsed = kind === "json"
        ? this.readLegacyHistoryJsonFile(relPath)
        : this.readLegacyHistoryYamlFile(relPath);
      if (!ordinaryDirectory(this.directory)) return true;
      const earliest = messageArchiveEarliest(parsed);
      const nextId = messageArchiveId(parsed.host, parsed.sessionId, earliest);
      const bucket = messageArchiveBucket(parsed);
      const toRelative = `${bucket}/${nextId}.yaml`;
      const target = internalPath(this.directory, toRelative, true);
      return !ordinaryFile(target);
    } catch {
      // Corrupt or unreadable legacy files are reported by explicit migrate, not as permanent startup notices.
      return false;
    }
  }

  /** Detect legacy `.pbot/history/raw/` files awaiting migration into `.pbot/messages/`. */
  detectLegacyFiles(): LegacyMessageInventory {
    const legacyDirExists = sharedDirectory(this.legacyHistoryDirectory) && ordinaryDirectory(this.legacyHistoryRawDirectory);
    if (!legacyDirExists) return { legacyHistoryJsonCount: 0, legacyHistoryYamlCount: 0, total: 0 };
    const pendingYaml = listAllFiles(this.legacyHistoryRawDirectory, ".yaml")
      .filter(rel => this.isLegacyPendingMigration(rel, "yaml"));
    const pendingJson = listAllFiles(this.legacyHistoryRawDirectory, ".json")
      .filter(rel => this.isLegacyPendingMigration(rel, "json"));
    const legacyHistoryYamlCount = pendingYaml.length;
    const legacyHistoryJsonCount = pendingJson.length;
    const total = legacyHistoryJsonCount + legacyHistoryYamlCount;
    if (total === 0) return { legacyHistoryJsonCount: 0, legacyHistoryYamlCount: 0, total: 0 };
    return {
      legacyHistoryJsonCount,
      legacyHistoryYamlCount,
      total,
      message:
        `检测到 ${total} 份旧版 history 原文尚未纳入当前消息归档（.pbot/messages/）。` +
        "可在工作区根目录用 pbot message migrate --dry-run 预览，用 pbot message migrate 迁移（Pi、dsh 可用 /pbot message migrate）。",
    };
  }

  listLegacyHistoryJsonFiles(): string[] {
    if (!sharedDirectory(this.legacyHistoryDirectory) || !ordinaryDirectory(this.legacyHistoryRawDirectory)) return [];
    return listAllFiles(this.legacyHistoryRawDirectory, ".json");
  }

  listLegacyHistoryYamlFiles(): string[] {
    if (!sharedDirectory(this.legacyHistoryDirectory) || !ordinaryDirectory(this.legacyHistoryRawDirectory)) return [];
    return listAllFiles(this.legacyHistoryRawDirectory, ".yaml");
  }

  readLegacyHistoryJsonFile(relPath: string): MessageArchive {
    return readJsonFile(this.legacyHistoryDirectory, "raw/" + relPath, value => namedLegacyJson(value, relPath));
  }

  readLegacyHistoryYamlFile(relPath: string): MessageArchive {
    return readYamlFile(this.legacyHistoryDirectory, "raw/" + relPath, value => namedArchive(value, relPath));
  }

  /** Write a migrated YAML message archive under `.pbot/messages/` without overwriting an existing destination. */
  writeMigratedArchive(toRelative: string, archive: MessageArchive, dryRun = false): "moved" | "already-migrated" | "conflict" {
    const inspectExisting = (): "already-migrated" | "conflict" | undefined => {
      if (!ordinaryDirectory(this.directory)) return undefined;
      const target = internalPath(this.directory, toRelative, true);
      if (!ordinaryFile(target)) return undefined;
      try {
        const existing = readYamlFile(this.directory, toRelative, value => namedArchive(value, toRelative));
        return existing.host === archive.host && existing.sessionId === archive.sessionId ? "already-migrated" : "conflict";
      } catch {
        return "conflict";
      }
    };
    const before = inspectExisting();
    if (before) return before;
    if (dryRun) return "moved";
    ensureDirectory(this.directory);
    const dstParentRel = dirname(toRelative);
    if (dstParentRel && dstParentRel !== ".") {
      privateDirectory(this.directory, dstParentRel);
    }
    const created = writeYamlFile(this.directory, toRelative, archive, messageArchive, true);
    if (created) return "moved";
    return inspectExisting() ?? "conflict";
  }

  findBySessionId(host: MessageHost, sessionId: string): MessageArchive | undefined {
    if (!sharedDirectory(this.directory)) return undefined;
    const slug = safeSessionSlug(sessionId);
    const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
    const hostPrefix = `${host}-`;
    const slugSuffix = `-${slug}.yaml`;
    const legacySuffix = `-${host}-${slug}.yaml`;
    const undatedName = `${host}-${slug}.yaml`;
    const files = listBucketFiles(this.directory, ".yaml");
    const candidates: string[] = [];
    for (const rel of files) {
      const name = basename(rel);
      if (
        name === undatedName ||
        (name.startsWith(hostPrefix) && (name.endsWith(slugSuffix) || name.endsWith(`-${hash}.yaml`))) ||
        name.endsWith(legacySuffix) ||
        (name.includes(hostPrefix) && name.endsWith(`-${hash}.yaml`))
      ) {
        candidates.push(rel);
      }
    }
    for (const rel of candidates) {
      const archive = optional(() => readYamlFile(this.directory, rel, value => namedArchive(value, rel)));
      if (archive && archive.host === host && archive.sessionId === sessionId) return archive;
    }
    return undefined;
  }

  /** A partial inventory must never be mistaken for deletion during refresh. */
  listYamlStats(): Map<string, { mtimeMs: number; size: number }> {
    const result = new Map<string, { mtimeMs: number; size: number }>();
    if (!sharedDirectory(this.directory)) return result;
    for (const rel of listBucketFiles(this.directory, ".yaml")) {
      const stat = lstatSync(join(this.directory, rel), { throwIfNoEntry: false });
      if (stat?.isFile()) result.set(rel, { mtimeMs: stat.mtimeMs, size: stat.size });
    }
    return result;
  }

  listWithPaths(filterHost?: MessageHost, onlyFiles?: readonly string[]): LocatedMessageArchive[] {
    this.#warnings = [];
    if (!sharedDirectory(this.directory)) return [];
    const files = onlyFiles ?? listBucketFiles(this.directory, ".yaml");
    const results: LocatedMessageArchive[] = [];
    for (const rel of files) {
      const path = join(this.directory, rel);
      try {
        const archive = readYamlFile(this.directory, rel, value => namedArchive(value, rel));
        if (filterHost !== undefined && archive.host !== filterHost) continue;
        results.push({ archive, relPath: rel });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.#warnings.push(diagnostic(path, error));
        }
      }
    }
    return results;
  }

  list(filterHost?: MessageHost, onlyFiles?: readonly string[]): MessageArchive[] {
    return this.listWithPaths(filterHost, onlyFiles).map(item => item.archive);
  }

  readWithPath(id: string): LocatedMessageArchive | undefined {
    const name = yamlFilename(id);
    if (!sharedDirectory(this.directory)) return undefined;
    const rel = locateBucketFile(this.directory, name);
    if (!rel) return undefined;
    const archive = optional(() => readYamlFile(this.directory, rel, value => namedArchive(value, rel)));
    return archive ? { archive, relPath: rel } : undefined;
  }

  read(id: string): MessageArchive | undefined {
    return this.readWithPath(id)?.archive;
  }

  save(archive: MessageArchive) {
    requireThat(isMessageIdentifier(archive.host) && archive.host === this.host, "消息归档只允许所属来源写入。");
    messageArchive(archive);
    ensureDirectory(this.directory);
    const name = yamlFilename(archive.id);
    const existingRel = locateBucketFile(this.directory, name);
    const bucket = messageArchiveBucket(archive);
    const rel = existingRel ?? `${bucket}/${name}`;
    const current = optional(() => readYamlFile(this.directory, rel, value => namedArchive(value, rel)));
    if (current) {
      matchIdentity(current, archive);
      if (isDeepStrictEqual(current, archive)) return;
    } else {
      privateDirectory(this.directory, bucket);
    }
    requireThat(writeYamlFile(this.directory, rel, archive, messageArchive, !current), "消息归档 ID 已被占用：" + rel);
  }

  /** Isolated read-only candidate search across `.pbot/messages/` YAML files. */
  searchCandidateWithPaths(query: string): { items: LocatedMessageArchive[]; engine: "rg" | "node" } {
    const { files, engine } = findCandidateYamlFiles(this.directory, query);
    return { items: this.listWithPaths(undefined, files), engine };
  }

  /** Isolated read-only OR candidate pre-filter across `.pbot/messages/` YAML files. */
  searchCandidateAnyWithPaths(terms: readonly string[]): { items: LocatedMessageArchive[]; engine: "rg" | "node" } {
    const { files, engine } = findCandidateYamlFilesAny(this.directory, terms);
    return { items: this.listWithPaths(undefined, files), engine };
  }
}
