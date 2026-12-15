import { lstat, readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readBoundedRegularFile } from "./runtime-primitives.ts";

const MAX_PLUGIN_METADATA_BYTES = 1024 * 1024;

/**
 * Skill roots of the agy plugins that are enabled for one workspace, read the way agy
 * loads them: global plugins in `<geminiDir>/config/plugins` and `<appDataDir>/plugins`,
 * workspace plugins in `.agents/plugins` and `.agent/plugins` of every directory from the
 * workspace up to its repository root. A plugin's `skills/` directory always counts, and
 * each `skills` entry of its manifest adds one skill (a directory holding `SKILL.md`) or a
 * one-level directory of skills. agy lists plugin skills under their own names, so the
 * roots carry no name prefix.
 */

type Origin = "user" | "project";

export interface AgyPluginSkillRoot {
  path: string;
  origin: Origin;
  shape: "skill" | "skills";
}

export interface AgyPluginSkillRootsArgs {
  /** The workspace, or null when bb lists without one. */
  cwd: string | null;
  geminiDir: string;
  appDataDir: string;
}

const MANIFEST_DIRS = ["", ".antigravity-plugin", ".gemini-plugin"];
const WORKSPACE_PLUGIN_DIRS = [".agents", ".agent"];
const REPO_ROOT_MARKERS = [".git", ".jj"];

type Kind = "file" | "directory" | "missing";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `base` is the workspace directory a project path lies in, or null for user paths, whose symlinks are followed. */
async function kind(path: string, base: string | null): Promise<Kind> {
  try {
    // Workspace content is untrusted: a symlink anywhere below the workspace, not only the last component,
    // could point anywhere on the host.
    for (let dir = path; base !== null && dir.length > base.length; dir = dirname(dir)) {
      if ((await lstat(dir)).isSymbolicLink()) return "missing";
    }
    const entry = await stat(path);
    return entry.isFile() ? "file" : entry.isDirectory() ? "directory" : "missing";
  } catch {
    return "missing";
  }
}

function parseJson(text: string): unknown {
  return JSON.parse(text.replace(/^﻿/, ""));
}

/** `config.json` `plugins.<dir>.enabled`, keyed by plugin directory name. */
async function readEnabledOverrides(geminiDir: string): Promise<Map<string, boolean>> {
  const path = join(geminiDir, "config", "config.json");
  const read = readBoundedRegularFile(path, MAX_PLUGIN_METADATA_BYTES, { followSymlinks: true });
  if (!read.ok) {
    if (read.reason === "missing") return new Map();
    throw new Error(`Could not read Antigravity config (${read.reason})`);
  }
  const config = parseJson(read.content);
  const plugins = isRecord(config) && isRecord(config.plugins) ? config.plugins : {};
  const overrides = new Map<string, boolean>();
  for (const [dir, entry] of Object.entries(plugins)) {
    if (isRecord(entry) && typeof entry.enabled === "boolean") overrides.set(dir, entry.enabled);
  }
  return overrides;
}

/** The plugin's manifest; undefined when the directory is no plugin, null when its manifest is unreadable. */
async function readManifest(pluginDir: string, base: string | null): Promise<Record<string, unknown> | null | undefined> {
  for (const manifestDir of MANIFEST_DIRS) {
    const dir = join(pluginDir, manifestDir);
    if (manifestDir && (await kind(dir, base)) !== "directory") continue;
    const names = await readdir(dir).catch(() => [] as string[]);
    // agy matches the manifest name case-insensitively (`Plugin.json`).
    const name = names.find(candidate => candidate.toLowerCase() === "plugin.json");
    if (!name || (await kind(join(dir, name), base)) !== "file") continue;
    const read = readBoundedRegularFile(join(dir, name), MAX_PLUGIN_METADATA_BYTES, {
      followSymlinks: base === null,
    });
    if (!read.ok) return null;
    try {
      const manifest = parseJson(read.content);
      return isRecord(manifest) ? manifest : null;
    } catch {
      return null;
    }
  }
  return undefined;
}

function manifestSkillEntries(manifest: Record<string, unknown>): string[] {
  const skills = manifest.skills;
  if (typeof skills === "string") return [skills];
  return Array.isArray(skills) ? skills.filter((entry): entry is string => typeof entry === "string") : [];
}

/** The entry's path inside the plugin, or null when it is absolute or leaves the plugin. */
function pluginRelativePath(pluginDir: string, entry: string): string | null {
  if (isAbsolute(entry)) return null;
  const path = resolve(pluginDir, entry);
  const rel = relative(pluginDir, path);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : path;
}

async function workspaceDirs(cwd: string): Promise<string[]> {
  const start = resolve(cwd);
  const dirs: string[] = [];
  for (let dir = start; ; dir = dirname(dir)) {
    dirs.push(dir);
    for (const marker of REPO_ROOT_MARKERS) {
      if ((await kind(join(dir, marker), dir)) !== "missing") return dirs;
    }
    // Outside a repository agy treats the workspace itself as the project root.
    if (dirname(dir) === dir) return [start];
  }
}

export async function resolveAgyPluginSkillRoots(args: AgyPluginSkillRootsArgs): Promise<AgyPluginSkillRoot[]> {
  const overrides = await readEnabledOverrides(args.geminiDir);
  const pluginParents: { path: string; origin: Origin; base: string | null }[] = [
    ...(args.cwd === null ? [] : await workspaceDirs(args.cwd)).flatMap(dir =>
      WORKSPACE_PLUGIN_DIRS.map(name => ({ path: join(dir, name, "plugins"), origin: "project" as const, base: dir })),
    ),
    { path: join(args.geminiDir, "config", "plugins"), origin: "user", base: null },
    { path: join(args.appDataDir, "plugins"), origin: "user", base: null },
  ];

  const roots: AgyPluginSkillRoot[] = [];
  const seen = new Set<string>();
  const add = (root: AgyPluginSkillRoot) => {
    if (seen.has(root.path)) return;
    seen.add(root.path);
    roots.push(root);
  };

  for (const parent of pluginParents) {
    if ((await kind(parent.path, parent.base)) !== "directory") continue;
    const names = (await readdir(parent.path).catch(() => [] as string[])).sort();
    for (const name of names) {
      const pluginDir = join(parent.path, name);
      if ((await kind(pluginDir, parent.base)) !== "directory") continue;
      const manifest = await readManifest(pluginDir, parent.base);
      if (!manifest) continue;
      if (!(overrides.get(name) ?? manifest.disabled !== true)) continue;

      const defaultSkills = join(pluginDir, "skills");
      if ((await kind(defaultSkills, parent.base)) === "directory") {
        add({ path: defaultSkills, origin: parent.origin, shape: "skills" });
      }
      for (const entry of manifestSkillEntries(manifest)) {
        const path = pluginRelativePath(pluginDir, entry);
        if (path === null || (await kind(path, parent.base)) !== "directory") continue;
        const shape = (await kind(join(path, "SKILL.md"), parent.base)) === "file" ? "skill" : "skills";
        add({ path, origin: parent.origin, shape });
      }
    }
  }
  return roots;
}
