import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Install the bundled CLI and selected plugin through real offline npm in the test's private prefix. */
export async function installPluginTestCli(root, bundle) {
  const source = join(root, "npm-source"), prefix = join(root, "npm-prefix");
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  await mkdir(source);
  await cp("bin/pbot.mjs", join(source, "bin/pbot.mjs"));
  await cp("lib/extension/cli.js", join(source, "lib/extension/cli.js"));
  await cp(join("lib", bundle), join(source, "lib", bundle), { recursive: true });
  await writeFile(join(source, "package.json"), JSON.stringify({ name: pkg.name, version: pkg.version, type: "module", bin: pkg.bin }));
  const options = { cwd: source, encoding: "utf8", env: { HOME: root, PATH: process.env.PATH, npm_config_cache: join(root, "npm-cache") } };
  const archive = execFileSync("npm", ["pack", "--offline", "--silent", "--ignore-scripts", "--pack-destination", root], options).trim();
  execFileSync("npm", ["install", "--global", "--prefix", prefix, "--offline", "--ignore-scripts", "--no-fund", "--no-audit", join(root, archive)], options);
  return join(prefix, "bin/pbot");
}
