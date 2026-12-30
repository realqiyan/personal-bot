# Repository Guidelines

Personal Bot provides a harness-agnostic workspace/context layer (Pi, dsh, Claude Code, Antigravity, Codex, Qoder CLI, and extensible hook-based plugin hosts) and a unified stdio MCP server (`pbot mcp` / `lib/extension/mcp.js`) for cross-harness ACP v1 delegation, shared workspace MCP tools, and unified workspace search (`.pbot/messages/` and workspace documents).

## Core principles and scope

- **KISS / DRY / YAGNI**: Choose the simplest readable solution that solves the problem correctly and optimize only with evidence. Centralize duplicate implementations of the same rule in the owning module, without merging logic that changes for different reasons. Implement only current requirements; introduce abstractions or adapters only when a real extension or replacement need exists.
- Change code only for explicit requirements, existing contracts or demonstrated issues. Reject patch-style fixes; use the smallest sufficient solution. Keep small changes within the existing structure, remove dead code within the change scope, and when replacing internal interfaces migrate all callers and tests together and remove obsolete entry points.
- Verify synthetic counterexamples against real call paths, interface contracts or representative data so their premises hold in the target environment. When reviewing or investigating issues, state the trigger, reachability, expected behavior, actual behavior and impact, distinguishing new regressions from pre-existing issues.
- Normalize external data at existing boundaries or new external integrations so core logic accepts only the agreed format. Fail fast on missing required fields or contract violations; do not guess fallback values or add redundant compatibility paths.

## Architecture & Layout

Top-level layers are strictly unidirectional and enforced by `dependency-cruiser`. Read [docs/architecture/principles.md](docs/architecture/principles.md), [docs/architecture/design.md](docs/architecture/design.md), and [docs/architecture/extensibility.md](docs/architecture/extensibility.md) as well as the relevant module design before changing module boundaries, host registries, or the MCP/ACP bridge. Update the owning module design with its behavior and the overview when dependencies change.

- `src/*.ts`: host and protocol entrypoints (`pbot.ts`, `dsh.ts`, `plugin.ts`, `claude.ts`, `mcp.ts`).
- `src/extension/`: runtime orchestration (`hosts/`, `mcp/`, `acp/`, `messages/`, `cli/`).
- `src/integrations/`: external adapters (`hosts/`, `acp/`, `installation/`, shared `agent-resources.ts`).
- `src/services/` & `src/storage/`: host-neutral business rules and atomic JSON / YAML / worker control / message storage.
- `src/model/` & `src/common/`: plain data types and narrow capability contracts (no business logic or host SDK types in `model/`), plus shared helpers.
- `src/tools/` & `src/ui/`: `workspace_search` / `workspace_thread` command contracts, MCP field descriptions and host-specific UI (`dsh/`).
- `resources/`: model-facing prompts, roles, bundled skills (`resources/skills/`), and templates.
- `plugin/`: tracked unified Git marketplace package shared by Claude Code, Codex, and Qoder (hooks, MCP configs, launchers, manifests, and generated native skill entries live here; `npm run build:plugins` refreshes generated assets in `plugin/` and builds `lib/antigravity-plugin/`). Commit `plugin/` updates with the source changes that require them.
- `lib/` and `dist/`: generated outputs (`npm run build` / `npm run build:plugins`). Do not edit them directly.
- Documentation index: [docs/README.md](docs/README.md).

## Invariants & Constraints

- **Workspace opt-in & user data**: All hosts check `<workspace>/.pbot/config.json` only at the bound workspace root. Missing, disabled, or invalid config keeps business behavior inactive. Never migrate configuration automatically or delete user materials, archives, or backups.
- Define **workspace switches and defaults** in `src/model/workspace-config.ts`. Apply them at host registration, discovery, and execution. Cover new switches in `tests/integration/feature-combinations.test.mjs`.
- When implementing or reviewing workspace search, follow the [Search responsibilities and trade-offs](docs/architecture/messages.md#search-的职责与取舍). `features.messages` controls capture only. `features.search` controls retrieval, thread access and indexing of existing archives and workspace documents. Apply `search.extensions` to text documents only.
- **Dependencies & bundling**: Keep host SDKs as optional peer dependencies, never runtime dependencies. Do not add `@modelcontextprotocol/sdk` as a runtime dependency; the stdio MCP server uses Node built-ins and bundles `@agentclientprotocol/sdk` into `lib/extension/acp-worker.js` so plugin caches run without `node_modules`.
- **Complement, never override host-native subagents**: Leave Claude `Agent`/teams, Antigravity `invoke_subagent`/`/swarm`, and dsh `subagent` untouched. Do not ship overriding `general-purpose` agents or intercept native subagent hooks. Use one `pbot` MCP server for Worker, Search and Tools on every host. Keep `workspace_search` and `workspace_thread` on that server. Access `.pbot/mcp.json` only through `shared_tool_discover` and `shared_tool_call`. ACP members get only these two tools in their execution workspace. Enforce `workerTools` on both discovery and direct calls. Leave host-configured MCP servers alone. Keep Pi `/pbot` to `init|status|search|message|worker`, dsh Web UI to Workspace and Messages views, and routing preferences in workspace materials rather than hardcoded logic.
- **Worker tasks** require a `message` on every `worker_send`. For a new task, supply `templateId`, `backend`, or both, and optionally `workspace`. Follow up with only `taskId` and `message`. Resolve model settings from the template, workspace defaults and host. Keep the task configuration and ID stable through worker restarts. Correlate reports and interactions with the original turn. [Worker design](docs/architecture/acp.md)
- **Runtime-agnostic extensibility**: Add a plugin host by registering a `PluginHostAdapter` in `PluginHostRegistry` and a target in `scripts/build-plugins.mjs`. Add an ACP harness via `.pbot/config.json` `acp` config (`{ command, args, env? }`) or an `AcpHarnessAdapter` in `AcpHarnessRegistry` without modifying runtime code.
- **Persisted contracts & versioning**: Control-record compatibility follows the minor line when major is `0`, then the major line. Keep persisted contracts stable within a line; do not add storage/workspace upgrade version counters, upgrade frameworks, or file-hash checks. Use `node bump-version.mjs patch|minor|major|<version>` to set the npm package, all host plugins, and their minimum CLI requirement to the same release. Commit the generated manifests with the release. [Release guide](docs/maintainers/release.md)
- Every version bump must update the root [CHANGELOG.md](CHANGELOG.md) with a separate entry for the new version.

## Style, Tests & Docs

- TypeScript ESM, 2-space indentation, double quotes, semicolons, `.js` suffixes in relative imports, `import type` for type-only imports, strict compiler checks.
- Tests use `node:test` and `node:assert/strict` with real local files, processes, and host SDKs—no mocks, stubs, fake models, personal credentials, or real external side effects. Test observable behavior and concrete risks; do not test the wording or layout of prompts, docs, skills, or UI labels. During refactors, verify new code against the existing test suite first and do not weaken existing tests to mask behavior changes.
- Update affected docs (`AGENTS.md`, `docs/`, `scripts/README.md`) in place with code changes, removing obsolete text and keeping links valid. Do not add patch docs, phase plans, acceptance logs, test-count ledgers or troubleshooting diaries. Keep `README*.md` focused on product positioning, setup and a minimal example; do not update user docs for internal details or changes unless needed.

## Verification & Commits

Run before submission (see [scripts/README.md](scripts/README.md) for granular build, packaging, and consumer-check scripts):

- `npm run check`: version sync check, TypeScript typecheck, and `dependency-cruiser` boundaries.
- `npm test`: builds `dist/` and `lib/`, then runs all Node tests serially.
- In the checkout, rebuild changed sources with `npm run build` and set `repo=$(git rev-parse --show-toplevel)` before entering a fixture. Run CLI tests with `node "$repo/bin/pbot.mjs"`.
  - For direct MCP probes, launch `node "$repo/lib/extension/mcp.js"` and send calls over its stdio. Set `PBOT_WORKSPACE_ROOT` for a fixed workspace. Keep the coding session's existing Personal Bot tools out of these probes. The checkout provides a stdio client in `tests/helpers/mcp-client.mjs`.
  - Load the checkout plugin in an isolated host profile. Match the running server's path and version to the checkout or fixture package. For normal launches, link `pbot` to the checkout CLI in a temporary directory first on the launcher's `PATH`. For `npx` fallback, use a fixture with no compatible `pbot` on that `PATH`. Isolate installation and upgrade tests.
- Native plugin validations (when `plugin/` or `lib/antigravity-plugin/` changes):
  - `agy plugin validate --strict ./lib/antigravity-plugin --json`
  - `qodercli plugin validate --strict ./plugin --json`
  - `claude plugin validate --json ./plugin`
- `git diff --check`, and use concise `feat:` / `fix:` / `docs:` commit prefixes.
