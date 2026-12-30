# Personal Bot Plugin

Personal Bot connects Claude Code, Codex, and Qoder to shared workspace instructions, archived conversation messages, and MCP tools for workspace search and cross-harness delegation. It runs locally on Linux and macOS with Node.js and npm, delegating runtime execution to the installed `pbot` CLI (with `npx personal-bot` fallback).

- Install at project scope with `pbot install all` (or `pbot install claude|codex|qoder`).
- Upgrade with `pbot upgrade`, and inspect all hosts with `pbot doctor`.
- In Qoder desktop, import the ZIP from `npm run pack:qoder` under **Extensions → Plugins → Add Plugins**; in Qoder IDE, import this `plugin/` directory under **Settings → Plugins** with **Project** scope.

The plugin provides native entries for `design-discussion`, `project-maintenance`, `tool-connections`, and `workspace-maintenance`. Each entry uses the matching method from the current session when workspace skills are enabled.

Open a workspace and run `pbot init` to create `.pbot/config.json`.
