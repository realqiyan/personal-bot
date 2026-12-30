import { basename, dirname, join, matchesGlob, normalize, relative, resolve, sep } from "node:path";
import { getAgentDir, loadSkillsFromDir, parseArgs, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bundledSkillsRoot, resourceRoot } from "../../../common/paths.js";

/** Pi appends extension resources to its loaded skills and diagnoses duplicate names. */
export function workspaceSkillPaths(pi: ExtensionAPI, cwd: string, workspaceRoot: string): string[] {
  if (parseArgs(process.argv.slice(2)).noSkills) return [];
  const commands = pi.getCommands();
  const registered = new Set(commands.filter(command => command.source === "skill").map(command => command.name));
  const collect = (dir: string) => {
    const paths: string[] = [];
    for (const skill of loadSkillsFromDir({ dir, source: "pbot" }).skills) {
      const command = `skill:${skill.name}`;
      if (registered.has(command)) continue;
      registered.add(command);
      paths.push(skill.filePath);
    }
    return paths;
  };
  const managed = collect(join(workspaceRoot, ".pbot", "skills"));
  const files = collect(bundledSkillsRoot);

  // Package include/exclude settings apply only to the remaining bundled methods.
  const root = resolve(resourceRoot, ".."), origin = commands.find(command => command.name === "pbot")?.sourceInfo;
  const posix = (path: string) => normalize(path).split(sep).join("/");
  const matches = (file: string, pattern: string, exact = false) => {
    const target = posix(pattern), parent = dirname(file);
    // Existing Pi package filters can still refer to the previous bundled skill directory.
    const previous = join(root, "plugin/skills/shared", relative(bundledSkillsRoot, file));
    const paths = [file, parent, previous, dirname(previous)].flatMap(path => [path, relative(root, path)]);
    if (!exact) paths.push(basename(file), basename(parent));
    return paths.some(path => exact ? posix(path) === target : matchesGlob(posix(path), target));
  };
  const own = (entry: string | { source: string }) => {
    const source = typeof entry === "string" ? entry : entry.source;
    return source === origin?.source || [join(cwd, ".pi"), getAgentDir(), cwd].some(base => resolve(base, source) === root);
  };
  let entries = (pi.getSettings().packages ?? []).filter(own);
  if (origin?.origin === "package" && (!entries.length || entries.every(entry => typeof entry !== "string" && entry.autoload === false))) {
    const global = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: false }).getGlobalSettings();
    entries = [...(global.packages ?? []).filter(own), ...entries];
  }
  let selected = new Set(entries.length && entries.every(entry => typeof entry !== "string" && entry.autoload === false) ? [] : files);
  for (const entry of entries) {
    if (typeof entry === "string" || entry.skills === undefined) continue;
    const patterns = entry.skills;
    if (entry.autoload === false) {
      for (const pattern of patterns) {
        const exact = /^[+-]/.test(pattern), target = pattern.replace(/^[!+-]/, "");
        for (const file of files.filter(file => matches(file, target, exact))) {
          if (/^[!-]/.test(pattern)) selected.delete(file); else selected.add(file);
        }
      }
      continue;
    }
    if (!patterns.length) { selected.clear(); continue; }
    const includes = patterns.filter(pattern => !/^[!+-]/.test(pattern));
    selected = new Set(files.filter(file => !includes.length || includes.some(pattern => matches(file, pattern))));
    for (const prefix of ["!", "+", "-"]) {
      for (const pattern of patterns.filter(pattern => pattern.startsWith(prefix))) {
        for (const file of files.filter(file => matches(file, pattern.slice(1), prefix !== "!"))) {
          if (prefix === "+") selected.add(file); else selected.delete(file);
        }
      }
    }
  }
  return [...managed, ...selected];
}
