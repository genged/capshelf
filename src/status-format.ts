import { homeRelative } from "./paths";
import { assertNever } from "./assert";
import { formatRuntimeWarnings } from "./runtime-warnings";
import { shortIdentity } from "./pin";
import { writtenByNewerBinary } from "./system-pin-age";
import { RUNTIME_TARGET_LABELS } from "./target-coverage";
import {
  CHARS_PER_TOKEN,
  LONG_DESCRIPTION_TOKENS,
  targetHasContext,
} from "./context-cost";
import type {
  ContextCostReport,
  ContextTarget,
  ContextSkillOwner,
  TargetContextCost,
} from "./context-cost";
import type {
  ExternalClaudePlugin,
  ExternalSkill,
  ExternalUserSkill,
} from "./external";
import type {
  ExternalPersonalClaudeSkill,
  State,
  StatusRow,
} from "./status-core";

export function glyph(s: State): string {
  switch (s) {
    case "ok":
      return "✓";
    case "missing_source_commit":
      return "!";
    case "source_filtered":
      return "!";
    case "update_available":
      return "⚠";
    case "drifted_local":
      return "✎";
    case "drifted_and_update":
      return "✎⚠";
    case "missing_installed":
      return "?";
    case "missing_output":
      return "?";
    case "missing_upstream":
      return "!";
    case "upstream_dirty":
      return "!";
    case "source_dirty":
      return "!";
    case "drifted_and_upstream_dirty":
      return "✎!";
    case "output_drift":
      return "✎";
    case "source_dirty_and_output_drift":
      return "✎!";
    case "kept-local":
      return "≠";
    default:
      return assertNever(s);
  }
}

export function describe(r: StatusRow, dataRepo: string | null): string {
  switch (r.state) {
    case "ok":
      return "up-to-date";
    case "missing_source_commit":
      // A remote skill's source is a local clone cache, not the shelf, so
      // naming the data repo would mislead.
      return r.source === "remote"
        ? "no clone cache on this machine — run: capshelf status --check-upstream"
        : `locked sourceCommit ${shortCommit(r.sourceCommit)} is not present in the data repo`;
    case "source_filtered":
      return "a managed path declares a git content filter — content is not portable";
    case "update_available":
      if (r.source !== "system") return `update available → ${r.upstreamSha}`;
      return r.cliVersion !== undefined && writtenByNewerBinary(r.cliVersion)
        ? `newer than this capshelf (from ${r.cliVersion}) — upgrade capshelf; do not run update`
        : `update available → ${r.upstreamSha} (cli upgraded)`;
    case "drifted_local":
      return driftDescription(r);
    case "drifted_and_update": {
      const phrase = proposalPhrase(r);
      return `drifted + update available → ${r.upstreamSha}${phrase ? ` · ${phrase}` : ""}`;
    }
    case "missing_installed":
      return "installed files missing — run: capshelf apply";
    case "missing_output":
      return "generated output missing — run: capshelf apply";
    case "missing_upstream":
      if (r.source === "data" && dataRepo === null) {
        return "data repo not available — run: capshelf data bind <path>";
      }
      return r.source === "data"
        ? "no longer in data repo"
        : r.source === "remote"
          ? "no longer in the upstream repository"
          : "no longer bundled in CLI";
    case "upstream_dirty":
      return "data repo has uncommitted changes for this item";
    case "source_dirty":
      return "data repo has uncommitted changes for this fragment";
    case "drifted_and_upstream_dirty":
      return "drifted + data repo has uncommitted changes for this item";
    case "output_drift":
      return (
        projectEditLabel(r) ?? "generated output drifted — run: capshelf apply"
      );
    case "source_dirty_and_output_drift":
      return "generated output drifted + data repo has uncommitted fragment changes";
    case "kept-local":
      return r.localReason ? `kept local (${r.localReason})` : "kept local";
    default:
      return assertNever(r.state);
  }
}

function projectEditLabel(r: StatusRow): string | null {
  const edits = r.fragmentEdits ?? [];
  const ambiguous = r.fragmentAmbiguousEdits ?? [];
  if (edits.length === 0 && ambiguous.length === 0) return null;
  const parts = [
    ...edits,
    ...ambiguous.map((edit) => `${edit} (several fragments)`),
  ];
  const sent = proposalPhrase(r);
  if (sent) return `changed in the project: ${parts.join(", ")} · ${sent}`;
  return `changed in the project: ${parts.join(", ")} — promote to share, apply to drop`;
}

/**
 * What happened to the change this project sent. The pull request number and
 * the other version appear only after `status --check-upstream`.
 */
function proposalPhrase(r: StatusRow): string | null {
  if (r.proposal === undefined) return null;
  const pull = r.review?.pullRequest;
  const number = pull ? `#${pull.number}` : null;
  let phrase: string;
  if (r.proposal === "merged") {
    phrase = `merged${number ? ` (${number})` : ""} — run: capshelf update ${r.kind}/${r.name}`;
  } else if (r.proposal === "sent") {
    phrase =
      pull?.state === "open"
        ? `waiting for review (${number})`
        : pull?.state === "closed"
          ? `closed without a merge (${number})`
          : "sent for review";
  } else {
    const review =
      pull?.state === "open"
        ? ` (${number} waiting for review)`
        : pull?.state === "closed"
          ? ` (${number} closed without a merge)`
          : pull?.state === "merged"
            ? ` (${number} merged)`
            : "";
    phrase = `changed again since you sent it${review}`;
  }
  return r.review?.otherVersion
    ? `${phrase} · the review branch has another person's version`
    : phrase;
}

function driftDescription(r: StatusRow): string {
  const phrase = proposalPhrase(r);
  const proposed = phrase ? ` · ${phrase}` : "";
  const differences = r.installDifferences ?? [];
  if (differences.length === 0) {
    return `drifted (current ${shortIdentity(r.currentSha ?? "missing")})${proposed}`;
  }
  const kinds = [...new Set(differences.map((d) => d.kind))].join(", ");
  const count = differences.length;
  return `drifted (${count} ${count === 1 ? "file" : "files"}: ${kinds})${proposed}`;
}

export interface FormatStatusHumanInput {
  project: string;
  dataRepo: string | null;
  rows: StatusRow[];
  external: ExternalSkill[];
  externalClaudePlugins: ExternalClaudePlugin[];
  personalClaudeExternal: ExternalPersonalClaudeSkill[];
  externalUserSkills?: ExternalUserSkill[];
  /** Absent when the command filters rows, because the fact is project-wide. */
  contextCost?: ContextCostReport;
}

/**
 * Returns lines instead of logging so it stays pure; the command shell joins
 * them with "\n" and prints once.
 */
export function formatStatusHuman(input: FormatStatusHumanInput): string[] {
  const context =
    input.contextCost === undefined
      ? []
      : formatContextCostHuman(input.contextCost);
  const lines = formatStatusRowsHuman(input);
  return context.length === 0 ? lines : [...lines, "", ...context];
}

const CONTEXT_TARGET_LABELS: Record<ContextTarget, string> = {
  ...RUNTIME_TARGET_LABELS,
  pi: "Pi",
};

const CONTEXT_OWNER_ORDER: readonly ContextSkillOwner[] = [
  "capshelf",
  "skills.sh",
  "project",
  "user",
];

export function formatContextCostHuman(report: ContextCostReport): string[] {
  const targets = report.targets.filter(targetHasContext);
  if (targets.length === 0) return [];
  const lines = [
    `context/  (always loaded, estimated at ${CHARS_PER_TOKEN} characters per token)`,
  ];
  for (const target of targets) lines.push(...formatTargetContext(target));
  return lines;
}

function formatTargetContext(target: TargetContextCost): string[] {
  const listed = target.skills.filter((skill) => skill.shadowed !== true);
  const owners = CONTEXT_OWNER_ORDER.map((owner) => ({
    owner,
    count: listed.filter((skill) => skill.owner === owner).length,
  }))
    .filter((entry) => entry.count > 0)
    .map((entry) => `${entry.count} ${entry.owner}`);
  const skills = `${target.skillCount} ${target.skillCount === 1 ? "skill" : "skills"} ~${target.estimatedTokens} tokens${owners.length > 0 ? ` (${owners.join(", ")})` : ""}`;
  const { mcpServers } = target;
  const servers =
    mcpServers.plugins > 0
      ? `${mcpServers.count} (${mcpServers.project} project, ${mcpServers.plugins} from plugins)`
      : `${mcpServers.count}`;
  const lines = [
    `  ${CONTEXT_TARGET_LABELS[target.target].padEnd(7)} ${skills}   MCP servers: ${servers}`,
  ];
  for (const skill of listed.filter((entry) => entry.long === true)) {
    lines.push(
      `      ! ${skill.path}: ~${skill.estimatedTokens} tokens, over the ${LONG_DESCRIPTION_TOKENS}-token warning level`,
    );
  }
  for (const note of target.notMeasured) {
    lines.push(`      not measured: ${note}`);
  }
  return lines;
}

function formatStatusRowsHuman(input: FormatStatusHumanInput): string[] {
  const {
    project,
    dataRepo,
    rows,
    external,
    externalClaudePlugins,
    personalClaudeExternal,
    externalUserSkills = [],
  } = input;
  if (
    rows.length === 0 &&
    external.length === 0 &&
    externalClaudePlugins.length === 0 &&
    personalClaudeExternal.length === 0 &&
    externalUserSkills.length === 0
  ) {
    return ["(no items tracked)"];
  }
  const lines: string[] = [];
  lines.push(
    `${project}  (${rows.length} item${rows.length === 1 ? "" : "s"})`,
  );
  lines.push("");

  const remoteRows = rows.filter((r) => r.source === "remote");
  const projectRows = rows.filter(
    (r) => r.scope === "project" && r.source !== "remote",
  );
  const localRows = rows.filter(
    (r) => r.scope === "local" && r.source !== "remote",
  );
  // Several plugin rows can share one untrusted workspace, so the hint appears
  // once, under the first plugin row.
  const firstUntrustedPluginRow = [
    ...projectRows,
    ...localRows,
    ...remoteRows,
  ].find((r) => r.kind === "plugins" && r.claudeTrust === "untrusted");
  const formatRowWithTrustHint = (r: StatusRow): string[] =>
    r === firstUntrustedPluginRow
      ? [...formatRow(r, dataRepo), `      ${CLAUDE_TRUST_HINT}`]
      : formatRow(r, dataRepo);

  if (projectRows.length > 0) {
    lines.push("project/");
    for (const r of projectRows) lines.push(...formatRowWithTrustHint(r));
  }
  if (projectRows.length > 0 && localRows.length > 0) lines.push("");
  if (localRows.length > 0) {
    const repoLabel = dataRepo
      ? `from ${homeRelative(dataRepo)}`
      : "no data repo configured — pass --data, set $CAPSHELF_HOME, or run init";
    lines.push(`local/  (${repoLabel})`);
    for (const r of localRows) lines.push(...formatRowWithTrustHint(r));
  }
  if (remoteRows.length > 0) {
    if (projectRows.length > 0 || localRows.length > 0) lines.push("");
    lines.push(REMOTE_GROUP_HEADING);
    for (const r of remoteRows) lines.push(...formatRowWithTrustHint(r));
    if (remoteRows.some((r) => r.remote?.lastChecked === null)) {
      lines.push(
        "      check for newer upstreams: capshelf status --check-upstream",
      );
    }
  }
  if (external.length > 0) {
    if (rows.length > 0) lines.push("");
    lines.push("external/  (managed by skills.sh)");
    for (const skill of external) {
      const id = `skills/${skill.name}`.padEnd(34);
      lines.push(`  •   ${id} ${skill.source}`);
    }
  }
  if (externalClaudePlugins.length > 0) {
    if (rows.length > 0 || external.length > 0) {
      lines.push("");
    }
    lines.push("external/  (Claude plugins)");
    for (const plugin of externalClaudePlugins) {
      // The external Claude marketplace plugin id collides with the `plugins`
      // item kind, so rows are prefixed `claude-plugins/`.
      const id = `claude-plugins/${plugin.id}`.padEnd(34);
      const status = plugin.enabled ? "enabled" : "disabled";
      lines.push(
        `  •   ${id} ${status} ${plugin.scope} ${homeRelative(plugin.settingsPath)}`,
      );
    }
  }
  if (personalClaudeExternal.length > 0) {
    if (
      rows.length > 0 ||
      external.length > 0 ||
      externalClaudePlugins.length > 0
    ) {
      lines.push("");
    }
    lines.push("external/  (Personal Claude)");
    for (const skill of personalClaudeExternal) {
      const id = `skills/${skill.name}`.padEnd(34);
      lines.push(`  ⚠   ${id} ${homeRelative(skill.path)}`);
      lines.push(`      ${skill.warning.message}`);
    }
  }
  if (externalUserSkills.length > 0) {
    if (
      rows.length > 0 ||
      external.length > 0 ||
      externalClaudePlugins.length > 0 ||
      personalClaudeExternal.length > 0
    ) {
      lines.push("");
    }
    lines.push(...formatUserSkillsHuman(externalUserSkills));
  }
  return lines;
}

export function formatUserSkillsHuman(
  skills: ExternalUserSkill[],
  emptyMessage = "(no user-level skills found)",
): string[] {
  if (skills.length === 0) return [emptyMessage];
  const lines: string[] = [];
  for (const surface of ["claude", "codex"] as const) {
    const surfaceSkills = skills.filter((skill) => skill.surface === surface);
    if (surfaceSkills.length === 0) continue;
    if (lines.length > 0) lines.push("");
    lines.push(
      `external/user/${surface}/  (${userSkillSurfaceLabel(surface)} user-level skills)`,
    );
    for (const skill of surfaceSkills) {
      const id = `skills/${skill.name}`.padEnd(34);
      lines.push(`  •   ${id} ${homeRelative(skill.path)}`);
      if (skill.shadows.length > 0) {
        const refs = skill.shadows
          .map(
            (shadow) => `${shadow.scope}/${shadow.source}/skills/${skill.name}`,
          )
          .join(", ");
        // Claude loads its personal skill first. Codex offers both skills.
        lines.push(
          surface === "claude"
            ? `      shadows ${refs}`
            : `      same name as ${refs}; Codex offers both`,
        );
      }
    }
  }
  return lines;
}

function userSkillSurfaceLabel(surface: ExternalUserSkill["surface"]): string {
  switch (surface) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
  }
}

export const REMOTE_GROUP_HEADING =
  "remote/  (items pinned to repos outside your shelf)";

export const CLAUDE_TRUST_HINT =
  "Claude Code does not load plugins in an untrusted workspace. Open the project in Claude Code and trust it.";

function formatRow(r: StatusRow, dataRepo: string | null): string[] {
  // Visible extras fail `status --strict`, so an otherwise clean row must not
  // show the clean glyph.
  const extras = r.visibleExtras?.length ?? 0;
  const g = (extras > 0 && r.state === "ok" ? "⚠" : glyph(r.state)).padEnd(3);
  const extrasLabel =
    extras > 0 ? `, ${extras} extra ${extras === 1 ? "file" : "files"}` : "";
  const id = (
    r.source === "remote"
      ? `${r.kind}/${r.name}`
      : `${r.source}/${r.kind}/${r.name}`
  ).padEnd(39);
  const label = r.label ? ` ${r.label}` : "";
  return [
    `  ${g} ${id} ${shortIdentity(r.lockedSha)}${label}  ${describe(r, dataRepo)}${extrasLabel}${runsSuffix(r)}`,
    ...remoteRowDetail(r),
    ...invocationDetail(r),
    ...visibleExtrasGuidance(r),
    ...targetCoverageGuidance(r),
    ...missingSourceCommitGuidance(r),
    ...needsStateGuidance(r),
    ...formatRuntimeWarnings(r.runtimeWarnings, "    "),
  ];
}

/**
 * Dates, not "N days ago", keep the output the same for the same transcripts.
 * The window starts at the oldest transcript that Claude Code still keeps.
 */
export function invocationSummary(
  invocations: NonNullable<StatusRow["invocations"]>,
): string {
  const since = invocations.since.slice(0, 10);
  if (invocations.count === 0 || invocations.last === null) {
    return `not invoked since ${since}`;
  }
  const times = invocations.count === 1 ? "time" : "times";
  return `invoked ${invocations.count} ${times} since ${since}, last ${invocations.last.slice(0, 10)} (agent ${invocations.byAgent}, user ${invocations.byUser})`;
}

function invocationDetail(r: StatusRow): string[] {
  return r.invocations === undefined
    ? []
    : [`      ${invocationSummary(r.invocations)}`];
}

const VISIBLE_EXTRAS_SHOWN = 3;

/**
 * These unpinned files are not part of the item, and `update` and `apply`
 * delete them under consent, so the row warns beforehand.
 */
function visibleExtrasGuidance(r: StatusRow): string[] {
  const extras = r.visibleExtras ?? [];
  if (extras.length === 0) return [];
  const shown = extras.slice(0, VISIBLE_EXTRAS_SHOWN).join(", ");
  const rest = extras.length - VISIBLE_EXTRAS_SHOWN;
  const count = `${extras.length} ${extras.length === 1 ? "file is" : "files are"}`;
  return [
    `    ! ${count} not part of the item, and Git can see them. update and apply delete them:`,
    `      ${shown}${rest > 0 ? `, and ${rest} more` : ""}`,
    "      To keep them, add them to a .gitignore file.",
  ];
}

function runsSuffix(r: StatusRow): string {
  const runs = r.runs;
  if (runs === undefined) return "";
  const parts = [
    ...(runs.hooks > 0 ? [`hooks: ${runs.hooks}`] : []),
    ...(runs.mcpServers > 0 ? [`MCP: ${runs.mcpServers}`] : []),
    ...(runs.unknown.length > 0 ? ["runs: unknown"] : []),
  ];
  return parts.length === 0 ? "" : `   ${parts.join("  ")}`;
}

/**
 * `promote` has nowhere to go for a remote skill or plugin, so a drifted row
 * names `share --adopt` instead.
 */
function remoteRowDetail(r: StatusRow): string[] {
  const remote = r.remote;
  if (remote === undefined) return [];
  const freshness =
    remote.lastChecked === null
      ? "never checked"
      : `checked ${remote.lastChecked.slice(0, 10)}`;
  const lines = [
    `      ${upstreamLabel(remote.upstream)} ${remote.ref} @ ${shortCommit(r.sourceCommit)}, ${freshness}`,
  ];
  if (!remote.cachePresent) {
    lines.push(
      "      no clone cache on this machine, so the installed files cannot be",
      "      compared against the pin. re-create it:",
      "        capshelf status --check-upstream",
    );
  }
  if (
    r.state === "drifted_local" ||
    r.state === "drifted_and_update" ||
    r.state === "drifted_and_upstream_dirty"
  ) {
    lines.push(
      `      a remote ${r.kind === "plugins" ? "plugin" : "skill"} cannot be promoted. to keep this edit:`,
      `        capshelf share ${r.kind}/${r.name} --adopt`,
    );
  }
  if (remote.alsoTrackedInShelf) {
    lines.push(
      `      ⚠ also tracked in your shelf as data/${r.kind}/${r.name}`,
      `        an adopt did not finish. complete it: capshelf share ${r.kind}/${r.name} --adopt`,
    );
  }
  return lines;
}

function upstreamLabel(upstream: string): string {
  try {
    const url = new URL(upstream);
    const segments = url.pathname.split("/").filter(Boolean);
    return segments.length >= 2 ? segments.slice(-2).join("/") : upstream;
  } catch {
    return upstream;
  }
}

/**
 * Full coverage prints nothing, so healthy items do not bury rows with gaps.
 * Unknown coverage prints one `targets: unknown (reason)` line. A bundle
 * install reports no per-member coverage, so this repeats `add`'s sentence.
 */
function targetCoverageGuidance(r: StatusRow): string[] {
  if (r.coverageState === "unknown") {
    return [`      targets: unknown (${r.coverageReason ?? "not readable"})`];
  }
  const rows = r.targetCoverage ?? [];
  const absent = rows.filter((row) => row.present === false);
  if (absent.length === 0) return [];
  const summary = rows
    .map(
      (row) =>
        `${RUNTIME_TARGET_LABELS[row.target]} ${row.present === true ? "✓" : "✗"}`,
    )
    .join("  ");
  const reason = absent
    .map((row) => `no ${row.target} source at the locked commit`)
    .join("; ");
  return [
    `      targets: ${summary} — ${reason}`,
    ...absent.map(
      (row) =>
        `        ${RUNTIME_TARGET_LABELS[row.target]} reads ${row.sourcePath}; once it is committed there: capshelf update ${r.kind}/${r.name}`,
    ),
  ];
}

function needsStateGuidance(r: StatusRow): string[] {
  if (r.source !== "data") return [];
  if (r.needsState === "update_available") {
    return [
      `      requirements update available — run: capshelf update ${r.kind}/${r.name}`,
    ];
  }
  if (r.needsState === "unknown") {
    return [
      `      requirements snapshot unknown — run: capshelf update ${r.kind}/${r.name}`,
    ];
  }
  if (r.needsState === "unavailable") {
    return ["      requirements freshness unavailable"];
  }
  return [];
}

function missingSourceCommitGuidance(r: StatusRow): string[] {
  if (r.state !== "missing_source_commit") return [];
  // An absent clone cache is machine state one fetch restores; `sync-data` and
  // `update` speak about the shelf, so `remoteRowDetail` says what to run.
  if (r.source === "remote") return [];
  return missingSourceCommitRepinGuidance(r.kind, r.name);
}

export function missingSourceCommitRepinGuidance(
  kind: string,
  name: string,
  indent = "      ",
): string[] {
  return [
    `${indent}if it was merged upstream (e.g. squash-merged), re-pin the lock:`,
    `${indent}  capshelf sync-data && capshelf update ${kind}/${name}`,
    `${indent}if it only exists in another clone, fetch or push that clone first.`,
  ];
}

function shortCommit(commit: string | undefined): string {
  return commit ? commit.slice(0, 7) : "(unknown)";
}
