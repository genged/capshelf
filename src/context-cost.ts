/**
 * The always-loaded context of a project: what each agent runtime puts in
 * its context before the first prompt. The agent lists every skill by name
 * and description, and it configures every MCP server it finds.
 *
 * The fact reads the files the runtime reads, not the locks, so it also
 * counts skills that capshelf does not manage. Those are reported, never
 * changed. Token values are an estimate: the characters of the name and the
 * description, divided by four. MCP servers are counted, not measured,
 * because their tool definitions are known only after the server starts.
 */
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, relative } from "node:path";
import { isConfigObject, isConfigString } from "./config-values";
import type { ConfigObject } from "./config-values";
import type { ExternalClaudePlugin, ExternalUserSkill } from "./external";
import { listUserSkills } from "./external";
import { parseJsonConfigObject } from "./json-fragments";
import type { Lock } from "./lock";
import { parseLockKey } from "./installed";
import { installsAtSkillTarget, PLUGIN_MANIFEST_REL } from "./master";
import {
  claudeDir,
  codexDir,
  codexProjectConfigDir,
  homeRelative,
  piDir,
} from "./paths";
import { normalizeCatalogPath } from "./plugin-discovery";
import { itemPluginRunsOnDisk } from "./plugin-runs";
import { parseRemoteKey } from "./remotes-lock";
import type { RemotesLock } from "./remotes-lock";
import { parseTomlConfigObject } from "./toml-fragments";
import { extractFrontmatter } from "./metadata";
import { parseYamlDocument } from "./yaml-document";

export type ContextTarget = "claude" | "codex" | "pi";

/**
 * `project` is a skill folder in the project that no tool records. `user` is
 * a skill in a user-level folder, outside the project.
 */
export type ContextSkillOwner = "capshelf" | "skills.sh" | "project" | "user";

export const CHARS_PER_TOKEN = 4;
/** About four times the ~100 tokens that one skill entry usually costs. */
export const LONG_DESCRIPTION_TOKENS = 250;
/** Frontmatter is at the top of SKILL.md, so a read stops here. */
const HEAD_BYTES = 64 * 1024;

export interface ContextSkill {
  name: string;
  /** Project-relative for a project skill, home-relative for a user skill. */
  path: string;
  owner: ContextSkillOwner;
  /** The plugin folder when the skill ships inside a plugin. */
  plugin?: string;
  estimatedTokens: number;
  /** Over `LONG_DESCRIPTION_TOKENS`. */
  long?: true;
  /** The frontmatter could not be read, so only the name is counted. */
  unreadable?: true;
  /**
   * The runtime loads another skill of the same name instead, so this entry
   * adds nothing to the total. Claude prefers a personal skill. Pi keeps the
   * first skill that it finds.
   */
  shadowed?: true;
}

export interface ContextMcpServers {
  /** `project` plus `plugins`. */
  count: number;
  /**
   * Servers in the project MCP file (`.mcp.json`, `.codex/config.toml`, or
   * `.pi/mcp.json`).
   */
  project: number;
  /** Servers that plugin folders in the skills folder declare. */
  plugins: number;
}

export interface TargetContextCost {
  target: ContextTarget;
  /** Sum over the skills that the runtime lists. */
  estimatedTokens: number;
  skillCount: number;
  skills: ContextSkill[];
  mcpServers: ContextMcpServers;
  /** Things the runtime loads that this estimate does not include. */
  notMeasured: string[];
}

export interface ContextCostReport {
  estimate: { method: "characters/4"; longDescriptionTokens: number };
  targets: TargetContextCost[];
}

export interface ContextCostInput {
  project: string;
  projectLock: Lock;
  localLock: Lock;
  remotes: RemotesLock;
  skillsShNames: ReadonlySet<string>;
  externalClaudePlugins: readonly ExternalClaudePlugin[];
  /** Tests pass this; the default reads the user-level skill folders. */
  userSkills?: readonly ExternalUserSkill[];
  /** Tests pass this; the default is `~/.pi/agent/skills` and `~/.agents/skills`. */
  piUserSkillRoots?: readonly PiSkillRoot[];
}

/** A folder that Pi searches for skills, in the order that Pi searches. */
export interface PiSkillRoot {
  path: string;
  /** Pi also loads a bare `<name>.md` file directly in this folder. */
  markdownFiles: boolean;
}

export function estimateTokens(text: string): number {
  return Math.ceil([...text].length / CHARS_PER_TOKEN);
}

export async function buildContextCost(
  input: ContextCostInput,
): Promise<ContextCostReport> {
  const { project } = input;
  const managed = managedSkillFolders(
    input.projectLock,
    input.localLock,
    input.remotes,
  );
  const ownerOf = (folder: string): ContextSkillOwner =>
    managed.has(folder)
      ? "capshelf"
      : input.skillsShNames.has(folder)
        ? "skills.sh"
        : "project";
  const userSkills = input.userSkills ?? (await listUserSkills());

  const targets: TargetContextCost[] = [];
  for (const target of ["claude", "codex"] as const) {
    const root = join(
      target === "claude" ? claudeDir(project) : codexDir(project),
      "skills",
    );
    const projectSkills = await skillsInRoot(root, ownerOf, (path) =>
      relative(project, path),
    );
    const userEntries: ContextSkill[] = [];
    for (const skill of userSkills.filter((s) => s.surface === target)) {
      const entry = await skillEntry(
        join(skill.path, "SKILL.md"),
        skill.name,
        "user",
        homeRelative(skill.path),
      );
      if (entry !== null) userEntries.push(entry);
    }
    // Claude loads its personal skill first, so a project skill of the same
    // name is not listed. Codex offers both.
    if (target === "claude") {
      const personal = new Set(userEntries.map((entry) => entry.name));
      for (const entry of projectSkills.skills) {
        if (entry.plugin === undefined && personal.has(entry.name)) {
          entry.shadowed = true;
        }
      }
    }
    const skills = [...projectSkills.skills, ...userEntries];
    const listed = skills.filter((skill) => skill.shadowed !== true);

    const projectServers = await projectMcpServers(project, target);
    const notMeasured = [...projectServers.notMeasured];
    let pluginServers = 0;
    if (target === "claude") {
      pluginServers = projectSkills.pluginServers;
      notMeasured.push(...projectSkills.pluginNotMeasured);
      const enabled = input.externalClaudePlugins.filter((p) => p.enabled);
      if (enabled.length > 0) {
        notMeasured.push(
          `${enabled.length} enabled Claude marketplace ${enabled.length === 1 ? "plugin" : "plugins"} (${enabled.map((p) => p.id).join(", ")})`,
        );
      }
    }
    targets.push({
      target,
      estimatedTokens: listed.reduce(
        (sum, skill) => sum + skill.estimatedTokens,
        0,
      ),
      skillCount: listed.length,
      skills,
      mcpServers: {
        count: projectServers.count + pluginServers,
        project: projectServers.count,
        plugins: pluginServers,
      },
      notMeasured,
    });
  }
  targets.push(await piContextCost(input, ownerOf));
  return {
    estimate: {
      method: "characters/4",
      longDescriptionTokens: LONG_DESCRIPTION_TOKENS,
    },
    targets,
  };
}

/**
 * Pi lists a skill as name, description, and absolute path, so the estimate
 * counts all three. Pi searches the project before the user folders and
 * `.pi/skills` before `.agents/skills`. It keeps the first skill for each
 * name. Pi reads the project folders only after the user trusts the
 * project. The estimate does not check trust.
 */
async function piContextCost(
  input: ContextCostInput,
  ownerOf: (folder: string) => ContextSkillOwner,
): Promise<TargetContextCost> {
  const { project } = input;
  const projectRel = (path: string) => relative(project, path);
  const skills = [
    ...(await piSkillsInRoot(
      { path: join(piDir(project), "skills"), markdownFiles: true },
      () => "project",
      projectRel,
    )),
    ...(await piSkillsInRoot(
      { path: join(codexDir(project), "skills"), markdownFiles: false },
      ownerOf,
      projectRel,
    )),
  ];
  for (const root of input.piUserSkillRoots ?? defaultPiUserSkillRoots()) {
    skills.push(...(await piSkillsInRoot(root, () => "user", homeRelative)));
  }
  const seen = new Set<string>();
  for (const skill of skills) {
    if (seen.has(skill.name)) skill.shadowed = true;
    seen.add(skill.name);
  }
  const listed = skills.filter((skill) => skill.shadowed !== true);
  const servers = await projectMcpServers(project, "pi");
  const notMeasured = [
    ...servers.notMeasured,
    ...(await piExtensionsNote(project)),
  ];
  return {
    target: "pi",
    estimatedTokens: listed.reduce(
      (sum, skill) => sum + skill.estimatedTokens,
      0,
    ),
    skillCount: listed.length,
    skills,
    mcpServers: { count: servers.count, project: servers.count, plugins: 0 },
    notMeasured,
  };
}

function defaultPiUserSkillRoots(): PiSkillRoot[] {
  const agentDir =
    process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  return [
    { path: join(agentDir, "skills"), markdownFiles: true },
    { path: join(homedir(), ".agents", "skills"), markdownFiles: false },
  ];
}

/**
 * Pi searches a skills folder recursively. A folder with a `SKILL.md` is one
 * skill, and Pi does not look inside it. Pi skips hidden entries and a skill
 * without a description.
 */
async function piSkillsInRoot(
  root: PiSkillRoot,
  ownerOf: (folder: string) => ContextSkillOwner,
  display: (path: string) => string,
): Promise<ContextSkill[]> {
  const out: ContextSkill[] = [];
  const visit = async (dir: string, top: string | null): Promise<void> => {
    let names: string[];
    try {
      names = (await readdir(dir)).filter((name) => !name.startsWith("."));
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      if (info === null) continue;
      const folder = top ?? name;
      if (info.isFile()) {
        if (top !== null || !root.markdownFiles || extname(name) !== ".md") {
          continue;
        }
        const entry = await piSkillEntry(
          path,
          basename(name, ".md"),
          ownerOf(basename(name, ".md")),
          display(path),
        );
        if (entry !== null) out.push(entry);
        continue;
      }
      if (!info.isDirectory()) continue;
      const skillMd = join(path, "SKILL.md");
      if (await isFile(skillMd)) {
        const entry = await piSkillEntry(
          skillMd,
          name,
          ownerOf(folder),
          display(path),
        );
        if (entry !== null) out.push(entry);
        continue;
      }
      await visit(path, folder);
    }
  };
  await visit(root.path, null);
  return out;
}

async function piSkillEntry(
  file: string,
  fallbackName: string,
  owner: ContextSkillOwner,
  path: string,
): Promise<ContextSkill | null> {
  const text = await readHead(file);
  if (text === null) return null;
  const front = readFrontmatter(text);
  if (front?.description === undefined || front.description.length === 0) {
    return null;
  }
  const name = front.name ?? fallbackName;
  const estimatedTokens = estimateTokens(`${name}${front.description}${file}`);
  return {
    name,
    path,
    owner,
    estimatedTokens,
    ...(estimatedTokens > LONG_DESCRIPTION_TOKENS && { long: true as const }),
  };
}

/** Pi extensions run code and can add tools and prompt text. */
async function piExtensionsNote(project: string): Promise<string[]> {
  let names: string[];
  try {
    names = (await readdir(join(piDir(project), "extensions"))).filter(
      (name) => !name.startsWith("."),
    );
  } catch {
    return [];
  }
  if (names.length === 0) return [];
  return [
    `${names.length} Pi ${names.length === 1 ? "extension" : "extensions"} in .pi/extensions`,
  ];
}

/** A target with nothing loaded has nothing to report. */
export function targetHasContext(target: TargetContextCost): boolean {
  return (
    target.skills.length > 0 ||
    target.mcpServers.count > 0 ||
    target.notMeasured.length > 0
  );
}

function managedSkillFolders(
  projectLock: Lock,
  localLock: Lock,
  remotes: RemotesLock,
): Set<string> {
  const names = new Set<string>();
  for (const lock of [projectLock, localLock]) {
    for (const key of Object.keys(lock.items)) {
      const parsed = parseLockKey(key);
      if (installsAtSkillTarget(parsed.kind)) names.add(parsed.name);
    }
  }
  for (const key of Object.keys(remotes.items)) {
    names.add(parseRemoteKey(key).name);
  }
  return names;
}

interface RootSkills {
  skills: ContextSkill[];
  pluginServers: number;
  pluginNotMeasured: string[];
}

async function skillsInRoot(
  root: string,
  ownerOf: (folder: string) => ContextSkillOwner,
  display: (path: string) => string,
): Promise<RootSkills> {
  const out: RootSkills = {
    skills: [],
    pluginServers: 0,
    pluginNotMeasured: [],
  };
  let names: string[];
  try {
    names = (await readdir(root)).filter((name) => !name.startsWith("."));
  } catch {
    return out;
  }
  for (const folder of names.sort()) {
    const dir = join(root, folder);
    const info = await stat(dir).catch(() => null);
    if (info === null || !info.isDirectory()) continue;
    const owner = ownerOf(folder);
    const self = await skillEntry(
      join(dir, "SKILL.md"),
      folder,
      owner,
      display(dir),
    );
    if (self !== null) out.skills.push(self);
    // A folder with a plugin manifest is a plugin to Claude Code. Its skills
    // are in `skills/<name>/` and in the paths that the manifest lists.
    const runs = await itemPluginRunsOnDisk("skills", dir);
    if (runs === null) continue;
    out.pluginServers += runs.mcpServers.length;
    if (runs.unknown.length > 0) {
      out.pluginNotMeasured.push(
        `plugin ${display(dir)}: ${runs.unknown.length} ${runs.unknown.length === 1 ? "declaration" : "declarations"} that capshelf cannot read`,
      );
    }
    for (const skillDir of await pluginSkillDirs(dir)) {
      const entry = await skillEntry(
        join(skillDir, "SKILL.md"),
        basename(skillDir),
        owner,
        display(skillDir),
      );
      if (entry !== null) out.skills.push({ ...entry, plugin: folder });
    }
  }
  return out;
}

async function pluginSkillDirs(pluginDir: string): Promise<string[]> {
  const dirs = new Set<string>();
  const addChildren = async (parent: string): Promise<void> => {
    let children: string[];
    try {
      children = await readdir(parent);
    } catch {
      return;
    }
    for (const child of children.sort()) {
      if (await isFile(join(parent, child, "SKILL.md"))) {
        dirs.add(join(parent, child));
      }
    }
  };
  await addChildren(join(pluginDir, "skills"));
  for (const raw of await manifestSkillPaths(pluginDir)) {
    const normalized = normalizeCatalogPath(raw);
    if (normalized === null) continue;
    const joined =
      normalized === "."
        ? pluginDir
        : join(pluginDir, ...normalized.split("/"));
    // The plugin folder's own SKILL.md is already counted as the folder.
    if (joined === pluginDir) continue;
    if (await isFile(join(joined, "SKILL.md"))) dirs.add(joined);
    else await addChildren(joined);
  }
  return [...dirs];
}

async function manifestSkillPaths(pluginDir: string): Promise<string[]> {
  const text = await readHead(join(pluginDir, PLUGIN_MANIFEST_REL));
  if (text === null) return [];
  let manifest: ConfigObject;
  try {
    manifest = parseJsonConfigObject(text, PLUGIN_MANIFEST_REL);
  } catch {
    return [];
  }
  const raw = manifest.skills;
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return list.filter(isConfigString);
}

async function skillEntry(
  skillMd: string,
  folder: string,
  owner: ContextSkillOwner,
  path: string,
): Promise<ContextSkill | null> {
  const text = await readHead(skillMd);
  if (text === null) return null;
  const front = readFrontmatter(text);
  const name = front?.name ?? folder;
  const estimatedTokens = estimateTokens(`${name}${front?.description ?? ""}`);
  return {
    name,
    path,
    owner,
    estimatedTokens,
    ...(estimatedTokens > LONG_DESCRIPTION_TOKENS && { long: true as const }),
    ...(front === null && { unreadable: true as const }),
  };
}

function readFrontmatter(
  text: string,
): { name?: string; description?: string } | null {
  const block = extractFrontmatter(text);
  if (block.text === null) return null;
  const doc = parseYamlDocument(block.text, "SKILL.md", "frontmatter");
  if (!doc.ok || !isConfigObject(doc.value)) return null;
  const { name, description } = doc.value;
  return {
    ...(isConfigString(name) && name.length > 0 && { name }),
    ...(isConfigString(description) && { description }),
  };
}

async function projectMcpServers(
  project: string,
  target: ContextTarget,
): Promise<{ count: number; notMeasured: string[] }> {
  const path =
    target === "claude"
      ? join(project, ".mcp.json")
      : target === "pi"
        ? join(piDir(project), "mcp.json")
        : join(codexProjectConfigDir(project), "config.toml");
  const label = relative(project, path);
  let text: string;
  try {
    if (!(await stat(path)).isFile()) return { count: 0, notMeasured: [] };
    text = await readFile(path, "utf-8");
  } catch {
    return { count: 0, notMeasured: [] };
  }
  let doc: ConfigObject;
  try {
    doc =
      target === "codex"
        ? parseTomlConfigObject(text, label)
        : parseJsonConfigObject(text, label);
  } catch {
    return { count: 0, notMeasured: [`${label} could not be read`] };
  }
  const servers = doc[target === "codex" ? "mcp_servers" : "mcpServers"];
  if (!isConfigObject(servers)) return { count: 0, notMeasured: [] };
  const entries = Object.values(servers);
  return {
    // Pi skips a server with `enabled: false`. A Pi entry without `command`,
    // `url`, or `type` only changes a user-level server of the same name.
    count:
      target === "pi"
        ? entries.filter(
            (entry) =>
              isConfigObject(entry) &&
              entry.enabled !== false &&
              (entry.command !== undefined ||
                entry.url !== undefined ||
                entry.type !== undefined),
          ).length
        : entries.length,
    notMeasured: [],
  };
}

async function readHead(path: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, "r");
  } catch {
    return null;
  }
  try {
    if (!(await handle.stat()).isFile()) return null;
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString("utf-8");
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
