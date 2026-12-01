import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { object } from "../../common/json.js";
import type { HostUpgradeContext } from "../../model/installation.js";

/** Use an installed npm release or extract only the requested plugin from its published tarball. */
export async function installNpmPlugin(context: HostUpgradeContext, version: string, bundle: string, manifest: string,
  install: (directory: string) => Promise<string>): Promise<void> {
  const matches = async (directory: string) => {
    try {
      const data: unknown = JSON.parse(await readFile(join(directory, manifest), "utf8"));
      return object(data) && data.name === "personal-bot" && data.version === version;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };
  const local = join(context.packageRoot, "lib", bundle);
  if ((context.developmentPackage || basename(dirname(context.packageRoot)) === "node_modules") && await matches(local)) {
    await install(local);
    return;
  }
  if (context.developmentPackage) throw new Error(`开发包缺少匹配 ${version} 的 ${bundle}。`);
  const temp = await mkdtemp(join(tmpdir(), "pbot-npm-plugin-"));
  try {
    const raw = await context.run("npm", ["pack", `personal-bot@${version}`, "--ignore-scripts", "--prefer-offline",
      "--json", "--pack-destination", temp], context.workspace);
    const [packed] = JSON.parse(raw);
    if (packed?.name !== "personal-bot" || packed.version !== version || packed.filename !== `personal-bot-${version}.tgz`) {
      throw new Error(`npm 返回的发布包与 personal-bot@${version} 不匹配。`);
    }
    const relative = "package/lib/" + bundle;
    await context.run("tar", ["-xzf", join(temp, packed.filename), relative], temp);
    const directory = join(temp, relative);
    if (!await matches(directory)) throw new Error(`npm 发布包中的 ${bundle} 与目标版本 ${version} 不匹配。`);
    await install(directory);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
