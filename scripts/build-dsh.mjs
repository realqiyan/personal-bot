import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
import { compileProject, root } from "./compile-project.mjs";
import { build } from "esbuild";

compileProject("tsconfig.dsh.json");
compileProject("tsconfig.dsh-client.json");

// Pi supplies TypeBox through its loader; dsh needs a bundled copy without a package peer install.
await build({
  absWorkingDir: root, entryPoints: ["src/tools/typebox.ts"], outfile: "lib/tools/typebox.js",
  bundle: true, platform: "node", format: "esm", target: "es2022",
});
await copyFile(resolve(root, "node_modules/typebox/license"), resolve(root, "lib/tools/typebox.LICENSE"));

await build({
  absWorkingDir: root, entryPoints: ["src/ui/dsh/index.ts"], outfile: "lib/client.js",
  bundle: true, platform: "browser", format: "cjs", target: "es2022", packages: "external",
  banner: { js: 'window.__ModuleLoader__.load({ id: "personal-bot", factory: (require) => { var module = { exports: {} }; var exports = module.exports;' },
  footer: { js: "return module.exports; } });" },
});
