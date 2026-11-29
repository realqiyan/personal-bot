import { rm } from "node:fs/promises";

const output = process.argv[2];
if (output !== "dist" && output !== "lib") throw new Error("Expected a build directory: dist or lib");
await rm(new URL(`../${output}/`, import.meta.url), { recursive: true, force: true });
