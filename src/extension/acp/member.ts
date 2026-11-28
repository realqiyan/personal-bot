import { dirname } from "node:path";
import { realpathSync } from "node:fs";
import { AgentFiles, status, toDescriptor } from "../../storage/agent-files.js";
import { acpAnswer } from "../../storage/acp-files.js";
import type { AcpAnswer, AcpInput } from "../../model/acp.js";
import { requireThat } from "../../common/validation.js";
import { packageVersion, releaseLine } from "../../common/version.js";
import { loadWorkspaceContext } from "../../integrations/agent-resources.js";
import { readWorkspaceConfig, workspaceDisabledMessage, workspaceFeatures } from "../../services/workspace/workspace-config.js";

export async function acpMember() {
  const id = process.env.PBOT_SUBAGENT_RUN_ID, directory = process.env.PBOT_SUBAGENT_DIR, generation = process.env.PBOT_SUBAGENT_GENERATION;
  requireThat(id && directory && generation, "缺少 ACP 成员启动身份。");
  const files = new AgentFiles(dirname(realpathSync(directory)));
  requireThat(files.directory(id) === realpathSync(directory), "ACP 成员目录不匹配。");
  const d = toDescriptor(files.worker(id));
  requireThat(d.agentId === id && releaseLine(d.release) === releaseLine(packageVersion), "ACP 成员身份或版本无效。");
  const configuration = await readWorkspaceConfig(d.workspace);
  requireThat(configuration.enabled, workspaceDisabledMessage(configuration));
  const features = workspaceFeatures(configuration);
  const check = () => {
    files.check();
    const w = files.worker(id);
    requireThat(w.generation === generation && (!w.stop || process.env.PBOT_ACP_VALIDATE === "1"), "ACP 成员已停止或启动代次变化。");
  };
  const context = async () => {
    const reference = files.reference(id);
    const host = reference.host === "acp" ? reference.backend : "pi";
    const loaded = await loadWorkspaceContext({ host, root: d.workspace, role: "general-purpose" });
    return { workspace: loaded.workspace, role: loaded.role, environment: JSON.stringify(loaded.environment) };
  };
  return {
    files, d, id, generation, configuration, features, check, context,
    input(): AcpInput {
      check();
      const saved = files.read(id, "state.json", status);
      requireThat(saved.generation === generation && typeof saved.activeRequestId === "string" && saved.activeRequestId.length > 0, "ACP 输入代次无效。");
      return { generation, requestId: saved.activeRequestId! };
    },
    answer(input: AcpInput, state: AcpAnswer["state"], answer: string, error?: string) {
      // A stop can race the native terminal event. The current generation may still seal its result.
      if (files.worker(id).generation !== generation) return;
      files.write(id, "acp-answer.json", { ...input, state, answer, ...(error ? { error } : {}) }, acpAnswer);
    },
  };
}
