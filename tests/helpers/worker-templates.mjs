import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function writeWorkerTemplates(root, entries) {
  const directory = join(root, ".pbot", "worker");
  await mkdir(directory, { recursive: true });
  const path = join(directory, "templates.json");
  await writeFile(path, JSON.stringify(entries));
  return path;
}
