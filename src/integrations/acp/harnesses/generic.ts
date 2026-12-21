import type { AcpBackend, AcpCommand, AcpHarnessAdapter, AcpLaunchContext, AcpPreparedLaunch } from "../../../model/acp.js";

export function defaultPrepareLaunch(context: AcpLaunchContext): AcpPreparedLaunch {
  return {
    command: { ...context.reference, args: [...context.reference.args] },
    env: { ...context.env, ...(context.reference.env ?? {}) },
  };
}

/** Generic ACP v1 harness adapter; works for any standard ACP v1 executable without special cases. */
export function createGenericAcpHarness(
  id: AcpBackend,
  preset: {
    label?: string;
    aliases?: readonly string[];
    defaultCommand?: AcpCommand;
    cli?: AcpHarnessAdapter["cli"];
    installHint?: string;
    configureHint?: string;
    nativeRootAgents?: boolean;
    nativeWorkspaceSkills?: boolean;
  } = {},
): AcpHarnessAdapter {
  return {
    id,
    ...(preset.label ? { label: preset.label } : {}),
    ...(preset.aliases ? { aliases: preset.aliases } : {}),
    ...(preset.defaultCommand ? { defaultCommand: preset.defaultCommand } : {}),
    ...(preset.cli ? { cli: preset.cli } : {}),
    ...(preset.installHint ? { installHint: preset.installHint } : {}),
    ...(preset.configureHint ? { configureHint: preset.configureHint } : {}),
    nativeRootAgents: preset.nativeRootAgents ?? false,
    ...(preset.nativeWorkspaceSkills !== undefined ? { nativeWorkspaceSkills: preset.nativeWorkspaceSkills } : {}),
    prepareLaunch: defaultPrepareLaunch,
    parseModelValue: value => ({ model: value }),
  };
}
