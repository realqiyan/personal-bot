#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const host = process.argv[2] || "";
const binDir = dirname(fileURLToPath(import.meta.url));

let input = "";
try {
  input = readFileSync(0, "utf8");
} catch {
  input = "";
}

const pass = () => {
  process.stdout.write("{}\n");
  process.exit(0);
};

if (process.env.PBOT_SUBAGENT_RUN_ID) pass();

let payload;
try {
  payload = input.trim() ? JSON.parse(input) : null;
} catch {
  payload = null;
}

if (payload && typeof payload === "object") {
  let root;
  if (host === "claude") {
    root = process.env.CLAUDE_PROJECT_DIR || (typeof payload.cwd === "string" ? payload.cwd : undefined);
  } else if (host === "qoder") {
    root = process.env.QODER_PROJECT_DIR || process.env.PBOT_WORKSPACE_ROOT || (typeof payload.cwd === "string" ? payload.cwd : undefined);
  } else {
    root = typeof payload.cwd === "string" ? payload.cwd : undefined;
  }

  if (root && isAbsolute(root)) {
    try {
      const config = JSON.parse(readFileSync(join(root, ".pbot", "config.json"), "utf8"));
      if (!config || typeof config !== "object" || config.enabled !== true) pass();
    } catch {
      pass();
    }
  }
}

const minVersion = readFileSync(join(binDir, "..", "min-cli-version"), "utf8").trim();
const child = spawnSync("sh", [join(binDir, "launch.sh"), "plugin", host, "hook"], {
  input,
  stdio: ["pipe", "inherit", "inherit"],
  env: { ...process.env, PBOT_PLUGIN_VERSION: minVersion },
});
if (child.error) {
  process.stderr.write(String(child.error) + "\n");
  process.exit(1);
}
process.exit(child.status ?? 1);
