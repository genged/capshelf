import type {
  ExternalClaudePlugin,
  ExternalSkill,
  ExternalUserSkill,
} from "../../external";
import type { ItemKind } from "../../master";
import type { State } from "../../status-core";
import type { ContextCostReport } from "../../context-cost";
import type {
  UiItem,
  UiItemUsage,
  UiProjectStatus,
  UiShelfItem,
} from "./api-types";
import { KIND_ORDER, kindLabel } from "./kind-label";

export interface ProjectCounts {
  items: number;
  attention: number;
  ok: number;
  kept: number;
}

export function projectCounts(items: readonly UiItem[]): ProjectCounts {
  let attention = 0;
  let kept = 0;
  for (const item of items) {
    if (item.attention) attention += 1;
    else if (item.tone === "kept") kept += 1;
  }
  return {
    items: items.length,
    attention,
    ok: items.length - attention - kept,
    kept,
  };
}

const TONE_ORDER = { attention: 0, kept: 1, ok: 2 } as const;

export function sortItems(items: readonly UiItem[]): UiItem[] {
  return [...items].sort((a, b) => {
    const toneA = a.attention ? 0 : TONE_ORDER[a.tone];
    const toneB = b.attention ? 0 : TONE_ORDER[b.tone];
    if (toneA !== toneB) return toneA - toneB;
    if (a.ref !== b.ref) return a.ref < b.ref ? -1 : 1;
    return a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0;
  });
}

export interface KindGroup<Row extends { kind: ItemKind }> {
  kind: ItemKind;
  label: string;
  rows: Row[];
}

export function groupByKind<Row extends { kind: ItemKind }>(
  rows: readonly Row[],
): KindGroup<Row>[] {
  const groups: KindGroup<Row>[] = [];
  for (const kind of KIND_ORDER) {
    const members = rows.filter((row) => row.kind === kind);
    if (members.length > 0) {
      groups.push({ kind, label: kindLabel(kind), rows: members });
    }
  }
  return groups;
}

export interface StatusRead {
  state: "loading" | "ready" | "error";
  data: UiProjectStatus | null;
  stale: boolean;
}

/**
 * A failed read's old data stays out of cross-project views until a new read
 * succeeds, so they never show stale state.
 */
export function currentStatus(read: StatusRead): UiProjectStatus | null {
  return read.state === "error" || read.stale ? null : read.data;
}

export function awaitingStatus(read: StatusRead): boolean {
  return read.state === "loading" && currentStatus(read) === null;
}

/**
 * An unread, failed, or missing project can hold findings, so an all-clear
 * claim needs every project read.
 */
export function findingsAllClear(summary: {
  discovering: boolean;
  found: number;
  pending: number;
  unread: number;
}): boolean {
  return (
    !summary.discovering &&
    summary.found === 0 &&
    summary.pending === 0 &&
    summary.unread === 0
  );
}

export function changedItemIds(
  previous: readonly UiItem[] | undefined,
  next: readonly UiItem[],
): Set<string> {
  const out = new Set<string>();
  if (!previous) return out;
  const before = new Map(previous.map((item) => [item.id, item]));
  for (const item of next) {
    const old = before.get(item.id);
    if (!old) {
      out.add(item.id);
      continue;
    }
    if (
      old.row.state !== item.row.state ||
      old.row.lockedSha !== item.row.lockedSha ||
      old.row.currentSha !== item.row.currentSha ||
      old.row.upstreamSha !== item.row.upstreamSha ||
      old.row.needsState !== item.row.needsState
    ) {
      out.add(item.id);
    }
  }
  return out;
}

export type TreeState = "loading" | "ready" | "error" | "missing";

export interface TreeEntry {
  path: string;
  display: string;
  state: TreeState;
  counts: ProjectCounts | null;
}

export function sortTree(entries: readonly TreeEntry[]): TreeEntry[] {
  return [...entries].sort((a, b) => {
    const attentionA = a.counts?.attention ?? -1;
    const attentionB = b.counts?.attention ?? -1;
    if (attentionA !== attentionB) return attentionB - attentionA;
    return a.display < b.display ? -1 : a.display > b.display ? 1 : 0;
  });
}

export function shortDigest(value: string | null | undefined): string {
  if (!value) return "(missing)";
  return value.length === 64 ? value.slice(0, 12) : value;
}

export function shortCommit(value: string | null | undefined): string {
  if (!value) return "";
  return value.length >= 40 ? value.slice(0, 7) : value;
}

export function shortenDigests(text: string): string {
  return text.replace(/\b[0-9a-f]{64}\b/g, (digest) => digest.slice(0, 12));
}

export interface ProjectFindings {
  project: string;
  display: string;
  name: string;
  /** The shelf the project reads, so equal refs on two shelves stay apart. */
  dataRepo: string | null;
  rows: UiItem[];
}

export function findingsAcrossProjects(
  statuses: readonly UiProjectStatus[],
): ProjectFindings[] {
  return statuses
    .map((status) => ({
      project: status.project,
      display: status.display,
      name: splitDisplayPath(status.display).name,
      dataRepo: status.dataRepo,
      rows: sortItems(status.items.filter((item) => item.attention)),
    }))
    .filter((group) => group.rows.length > 0)
    .sort(
      (a, b) =>
        b.rows.length - a.rows.length || a.display.localeCompare(b.display),
    );
}

export interface SharedFinding {
  ref: string;
  projects: string[];
}

/**
 * Each project still updates on its own; the shared note only says the change
 * is identical.
 */
export function sharedFindings(
  groups: readonly ProjectFindings[],
): SharedFinding[] {
  // One change means one shelf and one ref: `skills/foo` on two shelves is
  // two items. A project with no data repo shares nothing.
  const behind = new Map<string, SharedFinding>();
  for (const group of groups) {
    if (group.dataRepo === null) continue;
    for (const row of group.rows) {
      if (
        row.source !== "data" ||
        (row.row.state !== "update_available" &&
          row.row.state !== "drifted_and_update")
      ) {
        continue;
      }
      const key = `${group.dataRepo}\t${row.ref}`;
      const entry = behind.get(key) ?? { ref: row.ref, projects: [] };
      entry.projects.push(group.name);
      behind.set(key, entry);
    }
  }
  return [...behind.values()]
    .filter((entry) => entry.projects.length > 1)
    .sort((a, b) => a.ref.localeCompare(b.ref));
}

export type JumpTarget =
  | { type: "item"; project: string; item: string }
  | { type: "project"; project: string }
  | { type: "shelf"; repo: string; ref: string }
  | { type: "machine"; entry: string };

/**
 * Two harnesses can hold a skill with the same name, so the key carries surface
 * and path.
 */
export function machineSkillKey(
  skill: Pick<ExternalUserSkill, "surface" | "path">,
): string {
  return `skill:${skill.surface}:${skill.path}`;
}

export function machinePluginKey(
  plugin: Pick<ExternalClaudePlugin, "scope" | "id">,
): string {
  return `plugin:${plugin.scope}:${plugin.id}`;
}

export type JumpGroup =
  | "Findings"
  | "Projects"
  | "Items"
  | "Shelf"
  | "This machine";

export interface JumpRow {
  ref: string;
  tags: string[];
  description?: string;
  group: JumpGroup;
  detail: string;
  command: string | null;
  target: JumpTarget;
  key: string;
}

export const JUMP_GROUPS: readonly JumpGroup[] = [
  "Findings",
  "Projects",
  "Items",
  "Shelf",
  "This machine",
];

export interface JumpShelf {
  dataRepo: string;
  items: ReadonlyArray<{
    ref: string;
    name: string;
    tags: string[];
    description?: string;
    usage: readonly unknown[];
  }>;
}

export function jumpCandidates(
  projects: ReadonlyArray<{ path: string; display: string }>,
  statuses: readonly UiProjectStatus[],
  shelves: readonly JumpShelf[],
): JumpRow[] {
  const rows: JumpRow[] = [];
  for (const project of projects) {
    rows.push({
      ref: splitDisplayPath(project.display).name,
      tags: [],
      description: project.display,
      group: "Projects",
      detail: project.display,
      command: null,
      target: { type: "project", project: project.path },
      key: `project:${project.path}`,
    });
  }
  for (const status of statuses) {
    const projectName = splitDisplayPath(status.display).name;
    for (const item of status.items) {
      rows.push({
        ref: item.name,
        tags: [projectName, item.kind],
        description: item.ref,
        group: item.attention ? "Findings" : "Items",
        detail: item.attention
          ? `${projectName} · ${item.stateLabel}`
          : projectName,
        command: item.attention ? (item.actions[0]?.command ?? null) : null,
        target: { type: "item", project: status.project, item: item.id },
        key: `item:${status.project}:${item.id}`,
      });
    }
  }
  for (const shelf of shelves) {
    // Two shelves can hold one item, so the row names its shelf, and the
    // shelf's name is searchable.
    const shelfName = splitDisplayPath(shelf.dataRepo).name;
    for (const item of shelf.items) {
      rows.push({
        ref: item.name,
        tags: [...item.tags, shelfName],
        ...(item.description !== undefined && {
          description: item.description,
        }),
        group: "Shelf",
        detail:
          item.usage.length === 0
            ? `${shelfName} · ${item.ref} · used nowhere`
            : `${shelfName} · ${item.ref} · ${item.usage.length} ${item.usage.length === 1 ? "project" : "projects"}`,
        command: null,
        target: { type: "shelf", repo: shelf.dataRepo, ref: item.ref },
        key: `shelf:${shelf.dataRepo}:${item.ref}`,
      });
    }
  }
  const seen = new Set<string>();
  for (const status of statuses) {
    for (const skill of status.externalUserSkills) {
      const entry = machineSkillKey(skill);
      if (seen.has(entry)) continue;
      seen.add(entry);
      rows.push({
        ref: skill.name,
        tags: [skill.surface],
        group: "This machine",
        detail: `${skill.surface === "claude" ? "Claude" : "Codex"} user skill`,
        command: null,
        target: { type: "machine", entry },
        key: `machine:${entry}`,
      });
    }
  }
  return rows;
}

export function stateSentence(label: string, detail: string): string | null {
  const words = (text: string): string =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const sentence = shortenDigests(detail).trim();
  if (sentence.length === 0) return null;
  return words(sentence) === words(label) ? null : sentence;
}

export interface DisplayPathParts {
  name: string;
  parent: string;
}

export function splitDisplayPath(display: string): DisplayPathParts {
  const trimmed = display.length > 1 ? display.replace(/\/+$/, "") : display;
  const slash = trimmed.lastIndexOf("/");
  if (slash === -1) return { name: trimmed, parent: "" };
  return {
    name: trimmed.slice(slash + 1) || trimmed,
    parent: slash === 0 ? "/" : trimmed.slice(0, slash),
  };
}

export type ListGroupId = "attention" | "kept" | "ok";

export interface ListGroup {
  id: ListGroupId;
  label: string;
  rows: UiItem[];
}

const LIST_GROUPS: ReadonlyArray<{ id: ListGroupId; label: string }> = [
  { id: "attention", label: "Needs attention" },
  { id: "kept", label: "Kept local" },
  { id: "ok", label: "Up to date" },
];

export function listGroups(items: readonly UiItem[]): ListGroup[] {
  const sorted = sortItems(items);
  const groupOf = (item: UiItem): ListGroupId =>
    item.attention ? "attention" : item.tone === "kept" ? "kept" : "ok";
  return LIST_GROUPS.map((group) => ({
    ...group,
    rows: sorted.filter((item) => groupOf(item) === group.id),
  })).filter((group) => group.rows.length > 0);
}

/**
 * The id is a route segment and must not collide with an item id
 * (`<scope>/<source>/<kind>/<name>`).
 */
export type ExternalEntry =
  | { type: "skills.sh"; id: string; name: string; skill: ExternalSkill }
  | {
      type: "plugin";
      id: string;
      name: string;
      plugin: ExternalClaudePlugin;
    }
  | {
      type: "user-skill";
      id: string;
      name: string;
      skill: ExternalUserSkill;
    };

export function externalEntries(
  status: Pick<
    UiProjectStatus,
    "external" | "externalClaudePlugins" | "externalUserSkills"
  >,
): ExternalEntry[] {
  const entries: ExternalEntry[] = [
    ...status.external.map(
      (skill): ExternalEntry => ({
        type: "skills.sh",
        id: `external/skills/${skill.name}`,
        name: skill.name,
        skill,
      }),
    ),
    ...status.externalClaudePlugins.map(
      (plugin): ExternalEntry => ({
        type: "plugin",
        id: `plugin/${plugin.scope}/${plugin.id}`,
        name: plugin.name,
        plugin,
      }),
    ),
    ...status.externalUserSkills.map(
      (skill): ExternalEntry => ({
        type: "user-skill",
        // Codex reads two skill roots, so a name can repeat; the path makes the
        // id unique.
        id: `user/${skill.surface}:${skill.path}`,
        name: skill.name,
        skill,
      }),
    ),
  ];
  return entries.sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

/**
 * `pin-current` and `pin-behind` come from the lock alone while a project has
 * no current status read, so no view may call them up to date or free of edits.
 */
export type UsageState =
  | "current"
  | "behind"
  | "behind-edited"
  | "kept"
  | "other"
  | "pin-current"
  | "pin-behind"
  | "unknown";

export interface ProjectUsage {
  project: string;
  name: string;
  scope: "project" | "local";
  state: UsageState;
  label: string | null;
  rowState: State | null;
  /**
   * Kept apart from `state` because a row can show another finding, such as a
   * missing install, while its pin is also behind.
   */
  pinCurrent: boolean | null;
  itemId: string | null;
}

/**
 * The status row is the CLI's own state and wins; the shelf's `current` flag
 * only stands in while the project is loading.
 */
export function usageState(
  ref: string,
  usage: UiItemUsage,
  statuses: ReadonlyMap<string, UiProjectStatus>,
  source: UiShelfItem["source"] = "data",
  /**
   * Only pending projects use the shelf flag; a failed read or omitted item
   * stays unknown so no view shows a state or command the CLI did not compute.
   */
  pending: ReadonlySet<string> = new Set(),
): ProjectUsage {
  const name = splitDisplayPath(usage.display).name;
  const row = statuses
    .get(usage.project)
    ?.items.find(
      (entry) =>
        entry.ref === ref &&
        entry.scope === usage.scope &&
        entry.source === source,
    );
  const base = {
    project: usage.project,
    name,
    scope: usage.scope,
    pinCurrent: usage.current,
  };
  if (!row) {
    const loading = pending.has(usage.project);
    return {
      ...base,
      // The lock's kept-local marker is not a state: the installed copy can be
      // gone, and only the pin's commit is known until the row arrives.
      state: !loading
        ? "unknown"
        : usage.current === true
          ? "pin-current"
          : usage.current === false
            ? "pin-behind"
            : "unknown",
      label: null,
      rowState: null,
      itemId: null,
    };
  }
  // "behind" promises a plain update only takes the new version, but update
  // also deletes visible extra files, so a row with them must be resolved
  // first.
  const state: UsageState =
    row.row.state === "update_available" &&
    (row.row.visibleExtras?.length ?? 0) === 0
      ? "behind"
      : row.row.state === "drifted_and_update"
        ? "behind-edited"
        : row.row.state === "kept-local"
          ? "kept"
          : row.attention
            ? "other"
            : "current";
  return {
    ...base,
    state,
    label: row.stateLabel,
    rowState: row.row.state,
    itemId: row.id,
  };
}

export interface Rollout {
  ref: string;
  name: string;
  kind: ItemKind;
  commit: string | null;
  subject: string | null;
  projects: ProjectUsage[];
  behind: number;
}

/**
 * A row with another finding, such as a missing install, can hide an old pin,
 * so the shelf's flag decides there.
 */
export function isBehind(usage: ProjectUsage): boolean {
  return (
    usage.state === "behind" ||
    usage.state === "behind-edited" ||
    usage.state === "pin-behind" ||
    (usage.state === "other" && usage.pinCurrent === false)
  );
}

/**
 * Each project keeps its pin until it updates, so a rollout lists who is
 * behind, blocked by a local edit, or current.
 */
export function shelfRollouts(
  items: readonly UiShelfItem[],
  statuses: ReadonlyMap<string, UiProjectStatus>,
  pending: ReadonlySet<string> = new Set(),
): Rollout[] {
  const rollouts: Rollout[] = [];
  for (const item of items) {
    if (item.source !== "data") continue;
    const projects = item.usage.map((usage) =>
      usageState(item.ref, usage, statuses, "data", pending),
    );
    const behind = projects.filter(isBehind).length;
    if (behind === 0) continue;
    rollouts.push({
      ref: item.ref,
      name: item.name,
      kind: item.kind,
      commit: item.lastCommit?.short ?? null,
      subject: item.lastCommit?.subject ?? null,
      projects,
      behind,
    });
  }
  return rollouts.sort(
    (a, b) => b.behind - a.behind || a.ref.localeCompare(b.ref),
  );
}

/**
 * Old pins in a project whose status read failed cannot join a rollout because
 * their state is unknown, but Rollouts must not claim every project is current
 * while one exists.
 */
export function unreadOldPins(
  items: readonly UiShelfItem[],
  statuses: ReadonlyMap<string, UiProjectStatus>,
  pending: ReadonlySet<string> = new Set(),
): string[] {
  const names = new Set<string>();
  for (const item of items) {
    if (item.source !== "data") continue;
    for (const usage of item.usage) {
      const joined = usageState(item.ref, usage, statuses, "data", pending);
      if (joined.state === "unknown" && usage.current === false) {
        names.add(joined.name);
      }
    }
  }
  return [...names].sort();
}

export interface CoverageRow {
  ref: string;
  name: string;
  kind: ItemKind;
  cells: Array<ProjectUsage | null>;
  used: number;
}

export function shelfCoverage(
  items: readonly UiShelfItem[],
  projects: readonly string[],
  statuses: ReadonlyMap<string, UiProjectStatus>,
  pending: ReadonlySet<string> = new Set(),
): CoverageRow[] {
  return items
    .filter((item) => item.source === "data")
    .map((item) => {
      const cells = projects.map((project) => {
        const usages = item.usage.filter((usage) => usage.project === project);
        // Project scope wins because it is the copy the project commits.
        const chosen =
          usages.find((usage) => usage.scope === "project") ?? usages[0];
        return chosen
          ? usageState(item.ref, chosen, statuses, "data", pending)
          : null;
      });
      return {
        ref: item.ref,
        name: item.name,
        kind: item.kind,
        cells,
        used: cells.filter((cell) => cell !== null).length,
      };
    })
    .sort((a, b) => {
      const kinds = KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind);
      return kinds !== 0 ? kinds : a.name.localeCompare(b.name);
    });
}

export type ContextOwner = "capshelf" | "skills.sh" | "project" | "user";

export interface ContextCostSegment {
  owner: ContextOwner;
  label: string;
  skills: number;
  tokens: number;
  /** Share of the target total, 0 to 100. */
  percent: number;
}

export interface ContextCostSkillBar {
  name: string;
  path: string;
  owner: ContextOwner;
  tokens: number;
  /** Width relative to the largest skill of the target, 0 to 100. */
  percent: number;
  long: boolean;
}

export interface ContextCostLine {
  target: string;
  estimatedTokens: number;
  skillCount: number;
  /** One entry per owner that has skills, in a fixed order. */
  segments: ContextCostSegment[];
  /** The largest skills first, at most `CONTEXT_TOP_SKILLS`. */
  topSkills: ContextCostSkillBar[];
  /** Skills not in `topSkills`. */
  otherSkills: number;
  mcpServers: { count: number; project: number; plugins: number };
  /** Skills over the warning level that `topSkills` does not show. */
  longSkills: Array<{ path: string; estimatedTokens: number }>;
  notMeasured: string[];
}

export const CONTEXT_TOP_SKILLS = 5;

const CONTEXT_TARGET_LABELS: Record<"claude" | "codex" | "pi", string> = {
  claude: "Claude",
  codex: "Codex",
  pi: "Pi",
};

const CONTEXT_OWNERS: Array<{ owner: ContextOwner; label: string }> = [
  { owner: "capshelf", label: "capshelf" },
  { owner: "skills.sh", label: "skills.sh" },
  { owner: "project", label: "Project" },
  { owner: "user", label: "Personal" },
];

function percentOf(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0;
}

/**
 * The browser bundle cannot import `status-format.ts`, so this repeats its
 * rules: a target with nothing loaded is left out, and a shadowed skill is
 * not counted.
 */
export function contextCostLines(report: ContextCostReport): ContextCostLine[] {
  return report.targets
    .filter(
      (target) =>
        target.skills.length > 0 ||
        target.mcpServers.count > 0 ||
        target.notMeasured.length > 0,
    )
    .map((target) => {
      const listed = target.skills.filter((skill) => skill.shadowed !== true);
      const segments = CONTEXT_OWNERS.flatMap(({ owner, label }) => {
        const owned = listed.filter((skill) => skill.owner === owner);
        if (owned.length === 0) return [];
        const tokens = owned.reduce(
          (sum, skill) => sum + skill.estimatedTokens,
          0,
        );
        return [
          {
            owner,
            label,
            skills: owned.length,
            tokens,
            percent: percentOf(tokens, target.estimatedTokens),
          },
        ];
      });
      const sorted = [...listed].sort(
        (a, b) =>
          b.estimatedTokens - a.estimatedTokens || a.name.localeCompare(b.name),
      );
      const top = sorted.slice(0, CONTEXT_TOP_SKILLS);
      const largest = top[0]?.estimatedTokens ?? 0;
      const { mcpServers } = target;
      return {
        target: CONTEXT_TARGET_LABELS[target.target],
        estimatedTokens: target.estimatedTokens,
        skillCount: target.skillCount,
        segments,
        topSkills: top.map((skill) => ({
          name: skill.name,
          path: skill.path,
          owner: skill.owner,
          tokens: skill.estimatedTokens,
          percent: percentOf(skill.estimatedTokens, largest),
          long: skill.long === true,
        })),
        otherSkills: sorted.length - top.length,
        mcpServers: {
          count: mcpServers.count,
          project: mcpServers.project,
          plugins: mcpServers.plugins,
        },
        longSkills: sorted
          .slice(CONTEXT_TOP_SKILLS)
          .filter((skill) => skill.long === true)
          .map((skill) => ({
            path: skill.path,
            estimatedTokens: skill.estimatedTokens,
          })),
        notMeasured: target.notMeasured,
      };
    });
}
