export class CliError extends Error {
  constructor(message: string, readonly exitCode: number = 1) {
    super(message);
    this.name = "CliError";
  }
}

export interface ExtractedCommonFlags {
  workspace?: string;
  json: boolean;
  help: boolean;
  /** First token after the verb, before extracting common options. */
  firstArgument?: string;
  rest: string[];
}

export const installScopes = ["project", "local", "user"] as const;
export type InstallScope = typeof installScopes[number];

/** Consume one option at a time so command values and the downstream `--` tail stay intact. */
export class CliFlags {
  workspace?: string;
  dshProfile?: string;
  scope?: InstallScope;
  json = false;
  help = false;
  readonly tokens: ArrayIterator<string>;

  constructor(args: readonly string[]) {
    this.tokens = args.values();
  }

  common(token: string): boolean {
    if (token === "--json") this.json = true;
    else if (token === "--help" || token === "-h") this.help = true;
    else if (token === "--workspace" || token.startsWith("--workspace=")) {
      this.workspace = this.value(token, "--workspace", this.workspace, "需要目录");
    } else return false;
    return true;
  }

  profile(token: string): boolean {
    if (token !== "--dsh-profile" && !token.startsWith("--dsh-profile=")) return false;
    this.dshProfile = this.value(token, "--dsh-profile", this.dshProfile, "需要 profile 名称");
    return true;
  }

  scopeFlag(token: string): boolean {
    if (token !== "--scope" && !token.startsWith("--scope=")) return false;
    const raw = this.value(token, "--scope", this.scope, `需要 ${installScopes.join("、")} 之一`);
    if (!(installScopes as readonly string[]).includes(raw)) {
      throw new CliError(`--scope 仅支持 ${installScopes.join("、")}，收到：${raw}`, 2);
    }
    this.scope = raw as InstallScope;
    return true;
  }

  value(token: string, flag: string, previous: unknown, requirement: string): string {
    if (previous !== undefined) throw new CliError(flag + " 只能指定一次。", 2);
    const value = token === flag ? this.tokens.next().value : token.slice(flag.length + 1);
    if (!value || value.startsWith("-")) {
      throw new CliError(flag + " " + requirement + "。", 2);
    }
    return value;
  }
}

export function extractCommonFlags(args: readonly string[]): ExtractedCommonFlags {
  const flags = new CliFlags(args);
  const rest: string[] = [];
  let firstArgument: string | undefined;
  for (const token of flags.tokens) {
    if (rest.length === 1) firstArgument ??= token;
    if (token === "--") {
      rest.push(token, ...flags.tokens);
      break;
    }
    if (!flags.common(token)) rest.push(token);
    if (flags.workspace && /[\x00-\x1f\x7f]/.test(flags.workspace)) throw new CliError("--workspace 需要目录。", 2);
  }
  return {
    ...(flags.workspace !== undefined ? { workspace: flags.workspace } : {}),
    json: flags.json,
    help: flags.help,
    ...(firstArgument !== undefined ? { firstArgument } : {}),
    rest,
  };
}
