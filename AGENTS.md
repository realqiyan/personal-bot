# Repository Guidelines

Personal Bot provides a harness-agnostic workspace/context layer (Pi, dsh, Claude Code, Antigravity, Codex, Qoder CLI, and extensible hook-based plugin hosts) and a unified stdio MCP server (`pbot mcp` / `lib/extension/mcp.js`) for cross-harness ACP v1 delegation, shared workspace MCP tools, and cross-host history queries.

## Architecture & Layout

Top-level layers are strictly unidirectional and enforced by `dependency-cruiser`. Read [docs/architecture/principles.md](docs/architecture/principles.md), [docs/architecture/design.md](docs/architecture/design.md), and [docs/architecture/extensibility.md](docs/architecture/extensibility.md) before changing module boundaries, host registries, or the MCP/ACP bridge.

- `src/*.ts`: host and protocol entrypoints (`pbot.ts`, `dsh.ts`, `plugin.ts`, `claude.ts`, `mcp.ts`).
- `src/extension/`: runtime orchestration (`hosts/`, `mcp/`, `acp/`, `history/`, `cli/`).
- `src/integrations/`: external adapters (`hosts/`, `acp/`, `installation/`, shared `agent-resources.ts`).
- `src/services/` & `src/storage/`: host-neutral business rules and atomic JSON / worker control / history storage.
- `src/model/` & `src/common/`: plain data types and narrow capability contracts (no business logic or host SDK types in `model/`), plus shared helpers.
- `src/tools/` & `src/ui/`: `pbot_history` contracts/registrations and host-specific UI (`pi/`, `dsh/`).
- `resources/`: model-facing prompts, roles, bundled skills (`resources/skills/`), and templates.
- `plugin/`: tracked unified Git marketplace package shared by Claude Code, Codex, and Qoder (hooks, MCP configs, launchers, and manifests live here without static skills; `npm run build:plugins` refreshes generated assets in `plugin/` and builds `lib/antigravity-plugin/`). Commit `plugin/` updates with the source changes that require them.
- `lib/` and `dist/`: generated outputs (`npm run build` / `npm run build:plugins`). Do not edit them directly.
- Documentation index: [docs/README.md](docs/README.md).

## Invariants & Constraints

- **Workspace opt-in & user data**: All hosts check `<workspace>/.pbot/config.json` only at the bound workspace root. Missing, disabled, or invalid config keeps business behavior inactive. Never migrate configuration automatically or delete user materials, archives, or backups.
- Define **workspace switches and defaults** in `src/model/workspace-config.ts`. Apply them at host registration, discovery, and execution. Cover new switches in `tests/integration/feature-combinations.test.mjs`.
- **Dependencies & bundling**: Keep host SDKs as optional peer dependencies, never runtime dependencies. Do not add `@modelcontextprotocol/sdk` as a runtime dependency; the stdio MCP server uses Node built-ins and bundles `@agentclientprotocol/sdk` into `lib/extension/acp-worker.js` so plugin caches run without `node_modules`.
- **Complement, never override host-native subagents**: Leave Claude `Agent`/teams, Antigravity `invoke_subagent`/`/swarm`, and dsh `subagent` untouched. Do not ship overriding `general-purpose` agents or intercept native subagent hooks. Keep Pi/dsh native tools limited to `pbot_history`, Pi `/pbot` to `init|status|history|worker`, dsh Web UI to Workspace and History views, and routing preferences in workspace materials rather than hardcoded logic.
- **Runtime-agnostic extensibility**: Add a plugin host by registering a `PluginHostAdapter` in `PluginHostRegistry` and a target in `scripts/build-plugins.mjs`. Add an ACP harness via `.pbot/config.json` `acp` config (`{ command, args, env? }`) or an `AcpHarnessAdapter` in `AcpHarnessRegistry` without modifying runtime code.
- **Persisted contracts & versioning**: Control-record compatibility follows the minor line when major is `0`, then the major line. Keep persisted contracts stable within a line; do not add storage/workspace upgrade version counters, upgrade frameworks, or file-hash checks. Use `node bump-version.mjs patch|minor|major|<version>` to set the npm package, all host plugins, and their minimum CLI requirement to the same release. Commit the generated manifests with the release. [Release guide](docs/maintainers/release.md)

## Style, Tests & Docs

- TypeScript ESM, 2-space indentation, double quotes, semicolons, `.js` suffixes in relative imports, `import type` for type-only imports, strict compiler checks.
- Tests use `node:test` and `node:assert/strict` with real local files, processes, and host SDKs—no mocks, stubs, fake models, personal credentials, or assertions on prose wording in prompts or docs.
- Update relevant sections of `AGENTS.md`, `README*.md`, `docs/`, or `scripts/README.md` when design decisions, module boundaries, build steps, or usage change.

## Verification & Commits

Run before submission (see [scripts/README.md](scripts/README.md) for granular build, packaging, and consumer-check scripts):

- `npm run check`: version sync check, TypeScript typecheck, and `dependency-cruiser` boundaries.
- `npm test`: builds `dist/` and `lib/`, then runs all Node tests serially.
- Test Personal Bot with the build and plugin files from the current checkout. Invoke `node ./bin/pbot.mjs` directly, or put a temporary `pbot` link to that entrypoint first on `PATH` for host and launcher tests. Verify the resolved executable and version before running tests. Do not use a pre-existing local or global Personal Bot installation. Tests that exercise installation or upgrades should use isolated fixtures.
- Native plugin validations (when `plugin/` or `lib/antigravity-plugin/` changes):
  - `agy plugin validate --strict ./lib/antigravity-plugin --json`
  - `qodercli plugin validate --strict ./plugin --json`
  - `claude plugin validate --json ./plugin`
- `git diff --check`, and use concise `feat:` / `fix:` / `docs:` commit prefixes.
