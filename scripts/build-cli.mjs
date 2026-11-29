import { resolve } from "node:path";
import { rm } from "node:fs/promises";
import { bundleNode, root } from "./compile-project.mjs";

export async function buildCli(directory) {
  await bundleNode("src/extension/cli/index.ts", resolve(directory, "extension/cli.js"));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(root, "scripts/build-cli.mjs")) {
  await rm(new URL("../lib/", import.meta.url), { recursive: true, force: true });
  await buildCli(resolve(root, "lib"));
}
