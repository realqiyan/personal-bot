export type HostInstallState = "installed" | "skipped" | "failed";

export interface HostInstallContext {
  workspace: string;
  packageRoot: string;
  explicit: boolean;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  options: Readonly<Record<string, string | undefined>>;
  run(command: string, args: string[], cwd: string, options?: { interactive?: boolean; timeoutMs?: number }): Promise<string>;
  findExecutable(name: string): Promise<string | undefined>;
}

export interface HostInstallResult {
  host: string;
  state: HostInstallState;
  version?: string;
  scope?: string;
  detail: string;
  nextStep?: string;
}

export interface HostInstaller {
  readonly host: string;
  install(context: HostInstallContext): Promise<HostInstallResult>;
}

export interface WorkspaceInstallSummary {
  workspaceRoot: string;
  target: string;
  results: HostInstallResult[];
  ok: boolean;
}

export type HostUpgradeState = "updated" | "up-to-date" | "skipped" | "failed";

export interface HostUpgradeContext {
  workspace: string;
  /** Exact release selected for the CLI and all host plugins. */
  targetVersion: string;
  /** The user's explicit --version, if supplied. */
  requestedVersion?: string;
  /** Installed development build supplying the exact target version to host installers. */
  developmentPackage?: string;
  /** Refresh marketplace plugins even when already at the target version. */
  forcePlugins?: boolean;
  packageRoot: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  options: Readonly<Record<string, string | undefined>>;
  run(command: string, args: string[], cwd: string, options?: { interactive?: boolean; timeoutMs?: number }): Promise<string>;
  findExecutable(name: string): Promise<string | undefined>;
}

export interface HostUpgradeResult {
  host: string;
  state: HostUpgradeState;
  previousVersion?: string;
  version?: string;
  scope?: string;
  detail: string;
  nextStep?: string;
}

export interface HostUpgrader {
  readonly host: string;
  upgrade(context: HostUpgradeContext): Promise<HostUpgradeResult>;
}

export interface CliUpgradeSummary {
  state: HostUpgradeState;
  previousVersion: string;
  version: string;
  detail: string;
}

export interface WorkspaceUpgradeSummary {
  workspaceRoot: string;
  targetVersion: string | null;
  cli: CliUpgradeSummary;
  results: HostUpgradeResult[];
  ok: boolean;
}

export type HostDoctorMode = "npm" | "thin-shell";
export type HostDoctorState = "ok" | "outdated" | "not-installed" | "missing-cli" | "error";

export interface HostDoctorResult {
  host: string;
  mode: HostDoctorMode;
  state: HostDoctorState;
  scope?: string;
  version?: string;
  detail: string;
}

export interface WorkspaceDoctorSummary {
  workspaceRoot: string;
  workspaceEnabled: boolean;
  workspaceError?: string;
  cliVersion: string;
  pluginVersion: string;
  pluginMinCliVersion: string;
  hosts: HostDoctorResult[];
  ok: boolean;
}
