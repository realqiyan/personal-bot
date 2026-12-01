import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packageReleaseFiles } from "../bump-version.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const destination = resolve(process.argv[2] ?? ".");
const temp = await mkdtemp(join(tmpdir(), "pbot-dev-pack-"));
try {
  // Run the release prepack checks and build. Reserve stdout for the final tarball filename.
  execFileSync("npm", ["pack", "--loglevel=warn", "--pack-destination", temp], { cwd: root, stdio: ["inherit", 2, 2] });
  const [archive] = await readdir(temp);
  execFileSync("tar", ["-xzf", join(temp, archive), "-C", temp]);
  const stage = join(temp, "package");
  const packed = JSON.parse(await readFile(join(stage, "package.json"), "utf8"));
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "");
  const version = `${packed.version}-dev.${timestamp}`;
  const files = await packageReleaseFiles(stage, packed, version);
  for (const name of ["package.json", "plugin.json"]) {
    const path = join("lib/antigravity-plugin", name);
    const manifest = JSON.parse(await readFile(join(stage, path), "utf8"));
    files.set(path, JSON.stringify({ ...manifest, version }, null, 2) + "\n");
  }
  for (const [path, content] of files) await writeFile(join(stage, path), content);
  execFileSync("npm", ["pack", "--ignore-scripts", "--no-json", "--loglevel=warn", "--pack-destination", destination],
    { cwd: stage, stdio: "inherit" });
} finally {
  await rm(temp, { recursive: true, force: true });
}
