# Repository Guidelines

## Structure

Personal Bot is a harness-agnostic workspace and unified MCP cross-harness delegation layer. It integrates with Pi, dsh Host/Web, Claude Code, Antigravity, Codex, Qoder CLI, and extensible hook-based plugin hosts, while exposing a single stdio MCP server (`worker_create`, `worker_close`, `worker_request`, `worker_response`, `worker_output`, `worker_discover`) for cross-harness ACP v1 delegation without interfering with host-native subagent tools.

- `src/pbot.ts`: Pi assembly (workspace lifecycle, `pbot_history`, native `pi.registerMcpServer("pbot", ...)`).
- `src/dsh.ts`: dsh Host assembly (`pbot_history`, Web workspace/history UI, `@deepseek-ai/dsh-mcp-client` mount for `worker_*`); `src/ui/dsh/index.ts` is the native Web entry.
- `src/plugin.ts` / `src/claude.ts`: runtime-agnostic plugin-host CLI/hook entry (resolves dynamically via `PluginHostRegistry`) and backward-compatible Claude entry.
- `src/mcp.ts`: standalone stdio MCP server entry exposing the 6 `worker_*` tools for cross-harness ACP delegation.
- `src/extension/`: runtime orchestration organized by domain:
  - `hosts/`: host runtimes (`pi/*`, `dsh/*`, and shared `plugin-runtime.ts`)
  - `mcp/`: stdio MCP server & workspace MCP bridge (`workers.ts`, `bridge.ts`)
  - `acp/`: ACP worker child runtime & managed member bootstrap (`worker.ts`, `member.ts`)
  - `history/`: shared history command execution for hosts and the standalone CLI.
  - `cli/`: unified CLI router, shared option parsing, auto-update middleware, and modular command handlers (`index.ts`, `args.ts`, `types.ts`, `commands/{workspace,history,mcp,plugin,install,upgrade,doctor}.ts`).
- `src/integrations/`: external adapters organized by integration domain:
  - `hosts/`: flat per-host adapter folders (`pi/*`, `dsh/*`, `claude/adapter.ts`, `antigravity/adapter.ts`) plus shared `plugin-registry.ts`
  - `acp/`: ACP protocol & extensible harness adapters (`registry.ts`, `harnesses/*`, `claude-settings.ts`)
  - `installation/`: CLI auto-update, process helpers, and extensible per-host installers & upgraders (`installers/registry.ts`, `installers/*.ts`, `upgraders/registry.ts`, `upgraders/*.ts`)
  - shared cross-host helpers (`agent-resources.ts`, `history-summary.ts`)
- `src/services/`: host-neutral business rules (`agents/`, `workspace/`, `history/`, `installation/`).
- `src/model/`: plain data types and narrow capability contracts (`plugin-host.ts`, `acp.ts`, `agent.ts`, `history.ts`, `workspace-config.ts`); no business logic or host SDK types.
- `src/storage/`: atomic JSON, ACP worker control files, and history storage.
- `src/tools/`: `pbot_history` contracts (`history/contract.ts`, `history/actions.ts`) and symmetric host registrations (`history/pi-tool.ts`, `history/dsh-tool.ts`).
- `src/ui/`: host-specific UI under `pi/` (`confirmation.ts`) and `dsh/` (Web workspace/history UI).
- `src/common/`: shared JSON, validation, schema, file, path, and version helpers.
- `.claude-plugin/marketplace.json`, `.agents/plugins/marketplace.json`, and `.qoder-plugin/marketplace.json` declare the `personal-bot` Git marketplace for Claude Code, Codex, and Qoder. All three share the single unified `plugin/` package. Commit `plugin/` with the source changes that generate it.
- The Git plugin in `plugin/` requires a CLI at least as recent as its own `config.pluginVersion`. The release script derives `config.pluginMinCliVersion` from that version. The three hosts' hook declarations live in `plugin/hooks/` and call `bin/pbot.sh`. The marketplace launcher uses a compatible local `pbot` or resolves a compatible release with `npx`. The root Claude manifest also loads `plugin/hooks/hooks.json`. CLI releases keep the plugin version until `node bump-version.mjs --plugin` is run. Claude retains native skill gating, Codex marks its management skill explicit-only, and Qoder supports desktop import. Preview Claude source changes with `npm exec --offline --package=. -- claude --plugin-dir ./plugin`. Its MCP server is declared in `plugin/.mcp.json`.
- `resources/`: model-facing prompts, roles, and templates. Marketplace management and shared skills live in `plugin/skills/`.
- `tests/`: real-process Node tests under domain subdirectories; real-model acceptance runs separately.
- `docs/`: categorized documentation (`docs/README.md` index → `hosts/`, `guides/`, `architecture/`, `maintainers/`).
- `scripts/`: build helpers (`build-cli.mjs`, `build-dsh.mjs`, `build-plugins.mjs`) and consumer checks.
- `bin/pbot.mjs`: standalone CLI (`init`, `status`, `doctor`, `install <host|all>`, `upgrade`/`update`, `history status|list|summary|migrate|search|read`, `plugin <host> hook|init|status`, `mcp`).
- `lib/`: generated CLI, dsh, plugin runtime, standalone `lib/extension/{cli,mcp,acp-worker}.js`, and self-contained `lib/antigravity-plugin/`. Do not edit generated files.
- `dist/`: generated test imports. Do not edit generated files.

Keep top-level layers unidirectional and enforce boundaries with `dependency-cruiser`. Read [docs/architecture/principles.md](docs/architecture/principles.md), [docs/architecture/design.md](docs/architecture/design.md), and [docs/architecture/extensibility.md](docs/architecture/extensibility.md) before changing module boundaries, host registries, or the MCP/ACP bridge.

All hosts share `<workspace>/.pbot/config.json` for explicit workspace opt-in (checking only the bound workspace root) and optional `acp` harness configuration (`{ command, args, env? }`). Missing, disabled, or invalid configuration keeps business behavior inactive. Preserve existing user materials, historical archives, and backups; never migrate configuration automatically or delete user data.

Use `node bump-version.mjs patch|minor|major` or pass an exact stable version to synchronize `package.json`, the npm lockfile and the Git plugin configurations. Check them with `node bump-version.mjs --check`. Control record compatibility follows the minor line when the major is zero, then the major line. Keep persisted contracts stable within a line; do not add storage or workspace upgrade version counters.

## Commands

Use the latest Node.js, npm and host CLIs on Linux or macOS. The package and host manifests declare the supported engines, and CI exercises consumer compatibility.

- `npm ci --ignore-scripts`: install locked dependencies.
- `npm run check`: run TypeScript typecheck and `dependency-cruiser` boundary checks.
- `npm run build`: clean `dist`, compile test modules, then run `build:lib`.
- `npm run build:lib`: clean `lib` and build the release artifacts in order (`build:dsh`, then `build:plugins`). The plugin build produces the standalone CLI once for both npm and Antigravity.
- `npm run build:cli`: clean `lib` and compile the standalone CLI.
- `npm run build:dsh`: compile the dsh Host, bundle the TypeBox constructors it uses, and emit the Web client bundle and types.
- `npm run build:plugins` (`build:claude` alias) refreshes the Git plugin packages, compiles the shared runtime, bundles `lib/extension/mcp.js` and `lib/extension/acp-worker.js`, and builds `lib/antigravity-plugin/`.
- `npm run pack:qoder` packages the tracked Qoder plugin as `lib/personal-bot-qoder.zip` using Info-ZIP on Linux or macOS.
- `npm test`: build and run all Node tests serially (`--test-concurrency=1`).
- `agy plugin validate --strict ./lib/antigravity-plugin --json`: validate the built Antigravity plugin.
- `qodercli plugin validate --strict ./plugin --json`: validate the Qoder marketplace plugin.
- `claude plugin validate --json ./plugin`: validate the Claude marketplace plugin.

Host SDKs remain optional peer dependencies, never runtime dependencies. Do not add `@modelcontextprotocol/sdk` as a runtime dependency; the stdio MCP server uses Node built-ins and bundles `@agentclientprotocol/sdk` into `lib/extension/acp-worker.js` so plugin caches run without `node_modules`.

## Development Principles

- **Two-pillar architecture**: separate (1) workspace/context integration via extensible `PluginHostRegistry` / Pi & dsh host adapters from (2) unified cross-harness delegation via the stdio MCP server (`lib/extension/mcp.js` / `pbot mcp`, exposing 6 read/write-separated `worker_*` tools) backed by `AgentService` + extensible `AcpHarnessRegistry`.
- **Complement, never override host-native subagents**: leave Claude `Agent`/teams, Antigravity `invoke_subagent`/`/swarm`, and dsh `subagent` completely untouched; do not ship overriding static `general-purpose` agents or intercept native subagent hooks. Pi/dsh native tools are limited to `pbot_history`, while cross-harness delegation uses unified MCP `worker_*` (plus `/pbot worker` commands).
- **Runtime-agnostic extensibility**: adding a plugin host only requires registering a `PluginHostAdapter` in `PluginHostRegistry` (and a target in `scripts/build-plugins.mjs`); adding an ACP harness only requires `.pbot/config.json` `acp` config (zero code) or registering a specialized `AcpHarnessAdapter` in `AcpHarnessRegistry` without modifying runtime code.
- **Avoid custom UI bloat**: Pi `/pbot` stays minimal (`init`, `status`, `history`, `worker`); dsh Web UI keeps only Workspace & History views. Routing preferences live in workspace materials, not hardcoded logic.
- **Keep it simple**: delete dead code; do not add unused abstractions, upgrade frameworks, or file-hash checks.

## Documentation

Update the relevant section of `AGENTS.md`, `README*.md`, `docs/`, or `scripts/README.md` when design decisions, module boundaries, build steps, or usage change. Merge duplicates and remove obsolete guidance.

## Style & Tests

- TypeScript ESM, 2-space indentation, double quotes, semicolons, `.js` suffixes in relative imports, `import type` for type-only imports, strict compiler checks.
- Tests use `node:test` and `node:assert/strict` with real local files, processes, and host SDKs—no mocks, stubs, fake models, or personal credentials. Never assert prose wording in prompts or docs.
- Use concise `feat:` / `fix:` / `docs:` commit prefixes. Run `npm run check`, `npm test`, native plugin validations, and `git diff --check` before submission.
