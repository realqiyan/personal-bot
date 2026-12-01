import assert from "node:assert/strict";
import { after } from "node:test";
import { mkdtemp, rm, mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAgentSession, createCodemodeExtension, createMcpExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

import { initializeWorkspaceConfig } from "../../dist/services/workspace/workspace-config.js";

const previousDataHome = process.env.XDG_DATA_HOME, previousHome = process.env.HOME;
const userHome = await realpath(await mkdtemp(join(tmpdir(), "pbot-pi-home-")));
Object.assign(process.env, { HOME: userHome, XDG_DATA_HOME: join(userHome, "data") });
after(async () => {
  if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previousDataHome;
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  await rm(userHome, { recursive: true, force: true });
});

export async function host(t, { prepare, enabled = true, workspaceEnabled = true, extensions = [], noSkills = false, noContextFiles = true, packageEntry = resolve(".") } = {}) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "pbot-pi-"))), root = join(temp, "workspace"), agentDir = join(temp, "agent");
  await mkdir(root); await mkdir(agentDir);
  if (workspaceEnabled) await initializeWorkspaceConfig(root);
  await prepare?.(root);
  const settingsManager = SettingsManager.inMemory({ packages: enabled ? [packageEntry] : [], defaultTools: ["+codemode"] });
  let api;
  const loader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager, noContextFiles, noSkills,
    extensionFactories: [createCodemodeExtension({ models: false }), createMcpExtension(), pi => { api = pi; }, ...extensions] });
  await loader.reload();
  assert.equal(loader.getExtensions().errors.length, 0);
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
  const { session } = await createAgentSession({ cwd: root, agentDir, settingsManager, resourceLoader: loader,
    modelRuntime: runtime, model: runtime.getModels("openai-codex")[0],
    sessionManager: SessionManager.create(root, join(temp, "sessions")) });
  const errors = [];
  await session.bindExtensions({ mode: "json", onError: error => errors.push(error),
    commandContextActions: { waitForIdle: () => session.waitForIdle(), reload: () => session.reload() } });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  assert.deepEqual(errors, []);
  return { root, loader, session, errors, get api() { return api; } };
}
