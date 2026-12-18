import { join } from "node:path";
import type {
  MessageMigrationConflict,
  MessageMigrationItem,
  MessageMigrationReport,
  MessageStatus,
} from "../../model/message.js";
import { messageArchiveBucket, messageArchiveEarliest, messageArchiveId } from "../../storage/message-files.js";
import { rekeyMessageArchive } from "../../storage/message-format.js";
import { workspaceMessageFiles } from "./workspace-messages.js";

export interface MigrateMessagesOptions {
  dryRun?: boolean;
}

/** Read-only check for legacy `.pbot/history/raw/` files needing migration into `.pbot/messages/`. */
export function checkMessageMigrationNotice(root: string): string | undefined {
  return workspaceMessageFiles(root).migrationNotice();
}

/** Read-only startup notices for host session start. */
export function messageStartupNotices(root: string): string[] {
  const notices: string[] = [];
  try {
    const notice = checkMessageMigrationNotice(root);
    if (notice) notices.push(notice);
  } catch { /* Message diagnostics are best effort during host startup. */ }
  return notices;
}

/** Read-only status summary of archived message sessions and pending migrations. */
export function inspectWorkspaceMessages(root: string): MessageStatus {
  const files = workspaceMessageFiles(root);
  const archives = files.list();
  const legacy = files.detectLegacyFiles();
  const warnings = [...files.warnings];
  if (legacy.message) warnings.push(legacy.message);
  return {
    count: archives.length,
    legacyCount: legacy.total,
    warnings: [...new Set(warnings)],
  };
}

/**
 * Explicitly migrate legacy `.pbot/history/raw/**.{json,yaml}` archives into
 * `.pbot/messages/<yyyy>/<mm>/<host>-<dd>-<sessionId>.yaml`.
 * Never deletes legacy source files, never modifies `.pbot/config.json`, and never overwrites existing destinations.
 */
export function migrateWorkspaceMessages(root: string, options: MigrateMessagesOptions = {}): MessageMigrationReport {
  const files = workspaceMessageFiles(root);
  const dryRun = Boolean(options.dryRun);
  const moved: MessageMigrationItem[] = [];
  const skipped: MessageMigrationConflict[] = [];
  const errors: { path: string; error: string }[] = [];
  const planned = new Map<string, { host: string; sessionId: string }>();

  function migrateLegacyHistory(relPath: string, kind: "json" | "yaml") {
    const fromUnderHistory = `raw/${relPath}`;
    const fromDisplay = `history/${fromUnderHistory}`;
    try {
      const parsed = kind === "json"
        ? files.readLegacyHistoryJsonFile(relPath)
        : files.readLegacyHistoryYamlFile(relPath);
      const earliest = messageArchiveEarliest(parsed);
      const nextId = messageArchiveId(parsed.host, parsed.sessionId, earliest);
      const record = rekeyMessageArchive(parsed, nextId);
      const bucket = messageArchiveBucket(record);
      const toUnderMessages = `${bucket}/${record.id}.yaml`;
      const toDisplay = `messages/${toUnderMessages}`;
      const existingPlan = planned.get(toUnderMessages);
      if (existingPlan) {
        if (existingPlan.host === record.host && existingPlan.sessionId === record.sessionId) return;
        skipped.push({ kind: "message", from: fromDisplay, to: toDisplay, reason: "同批次迁移中存在不同会话映射到同一目标路径。" });
        return;
      }
      const outcome = files.writeMigratedArchive(toUnderMessages, record, dryRun);
      if (outcome === "already-migrated") return;
      if (outcome === "conflict") {
        skipped.push({ kind: "message", from: fromDisplay, to: toDisplay, reason: "目标路径已存在不同内容的同名文件。" });
      } else {
        planned.set(toUnderMessages, { host: record.host, sessionId: record.sessionId });
        moved.push({ kind: "message", id: record.id, from: fromDisplay, to: toDisplay });
      }
    } catch (error) {
      errors.push({
        path: join(files.legacyHistoryDirectory, fromUnderHistory),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const run = () => {
    // Prefer newer .yaml files over legacy .json files when both exist for the same session.
    for (const relPath of files.listLegacyHistoryYamlFiles()) migrateLegacyHistory(relPath, "yaml");
    for (const relPath of files.listLegacyHistoryJsonFiles()) migrateLegacyHistory(relPath, "json");
  };

  if (dryRun) run();
  else files.controlMigration(run);

  return { dryRun, moved, skipped, errors };
}
