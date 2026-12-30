import type { AcpBackend, AcpHarnessAdapter, AcpLaunchContext, AcpPreparedLaunch } from "../../../model/acp.js";

export function defaultPrepareLaunch(context: AcpLaunchContext): AcpPreparedLaunch {
  return {
    command: { ...context.reference, args: [...context.reference.args] },
    env: { ...context.env, ...(context.reference.env ?? {}) },
  };
}

/** Generic ACP v1 harness adapter; works for any standard ACP v1 executable without special cases. */
export function createGenericAcpHarness(
  id: AcpBackend,
  preset: Pick<AcpHarnessAdapter, "label" | "aliases" | "defaultCommand" | "cli" | "installHint" | "configureHint"
    | "nativeRootAgents" | "nativeWorkspaceSkills" | "isMissingSession"> = {},
): AcpHarnessAdapter {
  return {
    id,
    ...preset,
    prepareLaunch: defaultPrepareLaunch,
    parseModelValue: value => ({ model: value }),
  };
}
