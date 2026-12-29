import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { LOCAL_CONFIG_FILE, LOCAL_LOCK_FILE, METADATA_DIR } from "./identity";
import { expandTilde } from "./paths";
import { atomicWriteFile, ensureDir } from "./fs-utils";
import { rememberDocument, saveMergedDocument } from "./merged-save";
import type { MutationScope } from "./path-safety";

/**
 * Git decides where info/exclude lives, and a worktree or submodule puts it
 * outside the project folder on purpose.
 */
const GIT_DIR_EXEMPTION: MutationScope = {
  exempt: "the Git exclude file path comes from git rev-parse --git-path",
};
import { isConfigObject, type ConfigValue } from "./config-values";
import { assertFenceOrFederation, fenceFor } from "./manifest-fence";
import { PreconditionError } from "./errors";
import { assertNever, isSafeItemName } from "./assert";
import type { ItemKind } from "./master";
import {
  gitInfoExcludePath,
  projectPolicy,
  isGitWorkTreeRoot,
  literalPathspec,
} from "./git";

const localItemNames = z.array(
  z.string().refine(isSafeItemName, { message: "unsafe local item name" }),
);

const LocalConfigSchema = z.object({
  dataRepo: z.string().min(1),
  skills: localItemNames.default([]),
  plugins: localItemNames.default([]),
  piExtensions: localItemNames.default([]),
  settings: localItemNames.default([]),
  mcp: localItemNames.default([]),
});

export interface LocalConfig {
  dataRepo: string;
  skills: string[];
  plugins: string[];
  piExtensions: string[];
  settings: string[];
  mcp: string[];
}

export function localConfigPath(project: string): string {
  return join(project, METADATA_DIR, LOCAL_CONFIG_FILE);
}

export async function loadLocalConfig(
  project: string,
): Promise<LocalConfig | null> {
  const path = localConfigPath(project);
  if (!existsSync(path)) return null;
  const raw: ConfigValue = JSON.parse(await readFile(path, "utf-8"));
  rememberDocument(path, raw);
  // "shelves" is reserved for federation, except the plugin fence. Any other
  // use fails loudly before zod strips it, because a later save would silently
  // delete the federation config or the fence.
  assertFenceOrFederation(path, raw);
  if (isConfigObject(raw)) delete raw.shelves;
  const parsed = LocalConfigSchema.parse(raw);
  return {
    dataRepo: expandTilde(parsed.dataRepo),
    skills: parsed.skills,
    plugins: parsed.plugins,
    piExtensions: parsed.piExtensions,
    settings: parsed.settings,
    mcp: parsed.mcp,
  };
}

export async function saveLocalConfig(
  project: string,
  cfg: LocalConfig,
): Promise<void> {
  const path = localConfigPath(project);
  await ensureDir(dirname(path), { root: project });
  await saveMergedDocument({
    project,
    path,
    ours: JSON.parse(
      serializeLocalConfigDocument(JSON.parse(JSON.stringify(cfg))),
    ),
    serialize: serializeLocalConfigDocument,
  });
  await ensureGitignored(project, LOCAL_CONFIG_FILE);
  await ensureGitignored(project, LOCAL_LOCK_FILE);
}

function serializeLocalConfigDocument(document: ConfigValue): string {
  if (!isConfigObject(document))
    throw new Error("local config is not an object");
  const { shelves: _fence, ...rest } = document;
  const cfg = LocalConfigSchema.parse(rest);
  const out = { ...fenceFor(cfg.plugins.length), ...cfg };
  return `${JSON.stringify(out, null, 2)}\n`;
}

export async function ensureGitignored(
  project: string,
  entry: string,
): Promise<void> {
  const path = join(project, METADATA_DIR, ".gitignore");
  await ensureDir(dirname(path), { root: project });
  if (!existsSync(path)) {
    await atomicWriteFile(path, `${entry}\n`, { root: project });
    return;
  }

  const raw = await readFile(path, "utf-8");
  if (raw.split(/\r?\n/).some((line) => line.trim() === entry)) return;
  const separator = raw.length === 0 || raw.endsWith("\n") ? "" : "\n";
  await atomicWriteFile(path, `${raw}${separator}${entry}\n`, {
    root: project,
  });
}

export function localConfigNamesForKind(
  config: LocalConfig,
  kind: ItemKind,
): string[] {
  switch (kind) {
    case "skills":
      return config.skills;
    case "plugins":
      return config.plugins;
    case "pi-extensions":
      return config.piExtensions;
    case "subagents":
    case "settings":
    case "mcp":
    case "codex-config":
      throw new Error(`local intent is not supported for ${kind}`);
  }
}

export function addLocalConfigName(
  config: LocalConfig,
  kind: ItemKind,
  name: string,
): void {
  const names = localConfigNamesForKind(config, kind);
  if (!names.includes(name)) names.push(name);
}

export function removeLocalConfigName(
  config: LocalConfig,
  kind: ItemKind,
  name: string,
): void {
  const names = localConfigNamesForKind(config, kind);
  const index = names.indexOf(name);
  if (index !== -1) names.splice(index, 1);
}

export async function ensureLocalExcludes(
  project: string,
  kind: ItemKind,
  name: string,
): Promise<void> {
  const excludePath = await gitInfoExcludePath(project);
  if (!excludePath) return;
  await assertLocalInstallPathsUntracked(project, kind, name);
  const entries = localInstallPaths(kind, name, true);
  for (const entry of entries) {
    if (/\r|\n/u.test(entry)) {
      throw new PreconditionError(
        `refusing to write a line break to the Git exclude file: ${JSON.stringify(entry)}`,
      );
    }
  }

  await ensureDir(dirname(excludePath), GIT_DIR_EXEMPTION);
  const raw = existsSync(excludePath)
    ? await readFile(excludePath, "utf-8")
    : "";
  const existing = new Set(raw.split(/\r?\n/).map((line) => line.trim()));
  const additions = entries.filter((entry) => !existing.has(entry));
  if (additions.length === 0) return;
  const separator = raw.length === 0 || raw.endsWith("\n") ? "" : "\n";
  await atomicWriteFile(
    excludePath,
    `${raw}${separator}${additions.join("\n")}\n`,
    GIT_DIR_EXEMPTION,
  );
}

export function localExcludeLines(kind: ItemKind, name: string): string[] {
  return localInstallPaths(kind, name, true);
}

export async function removeLocalExcludes(
  project: string,
  kind: ItemKind,
  name: string,
): Promise<boolean> {
  const entries = new Set(localInstallPaths(kind, name, true));
  const excludePath = await gitInfoExcludePath(project);
  if (!excludePath || !existsSync(excludePath)) return false;

  const raw = await readFile(excludePath, "utf-8");
  const trailingNewline = raw.endsWith("\n");
  const lines = raw.split(/\r?\n/);
  if (trailingNewline) lines.pop();
  const nextLines = lines.filter((line) => !entries.has(line.trim()));
  if (nextLines.length === lines.length) return false;
  const next = nextLines.join("\n");
  await atomicWriteFile(
    excludePath,
    trailingNewline ? `${next}\n` : next,
    GIT_DIR_EXEMPTION,
  );
  return true;
}

export async function trackedLocalInstallPath(
  project: string,
  kind: ItemKind,
  name: string,
): Promise<string | null> {
  if (!(await isGitWorkTreeRoot(project))) return null;
  for (const relPath of localInstallPaths(kind, name, false)) {
    if (await trackedPathExists(project, relPath)) return relPath;
  }
  return null;
}

export async function assertLocalInstallPathsUntracked(
  project: string,
  kind: ItemKind,
  name: string,
): Promise<void> {
  const relPath = await trackedLocalInstallPath(project, kind, name);
  if (relPath !== null) {
    throw new PreconditionError(
      `local install path is already tracked by git: ${relPath}`,
      {
        hint: ".git/info/exclude cannot protect tracked files; remove it from git or use project scope",
      },
    );
  }
}

export function assertLocalScopeSupported(
  kind: ItemKind,
  _name: string,
  verb: string,
  mcpMessage = "local scope is not supported for mcp fragments; keep project-local values in .mcp.json or .codex/config.toml",
): void {
  switch (kind) {
    case "skills":
    case "plugins":
    case "pi-extensions":
      return;
    case "subagents":
      throw new PreconditionError(
        `${verb} is not supported for subagents; subagents are project scope only`,
      );
    case "settings":
      throw new PreconditionError(
        `${verb} is not supported for settings fragments; keep project-local values in .claude/settings.json`,
      );
    case "mcp":
      throw new PreconditionError(mcpMessage);
    case "codex-config":
      throw new PreconditionError(
        `${verb} is not supported for codex-config fragments; keep project-local values in .codex/config.toml`,
      );
    default:
      assertNever(kind);
  }
}

function localInstallPaths(
  kind: ItemKind,
  name: string,
  directorySuffix: boolean,
): string[] {
  const suffix = directorySuffix ? "/" : "";
  switch (kind) {
    case "skills":
    case "plugins":
      return [`.agents/skills/${name}${suffix}`, `.claude/skills/${name}`];
    case "pi-extensions":
      return [`.pi/extensions/${name}${suffix}`];
    case "subagents":
    case "settings":
    case "mcp":
    case "codex-config":
      throw new Error(`local install paths are not supported for ${kind}`);
    default:
      return assertNever(kind);
  }
}

async function trackedPathExists(
  repo: string,
  relPath: string,
): Promise<boolean> {
  const r = await projectPolicy(repo, [
    "ls-files",
    "--",
    literalPathspec(relPath),
  ]);
  if (r.exitCode !== 0) return false;
  return r.stdout.toString().trim().length > 0;
}
