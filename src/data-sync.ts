import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import {
  aheadBehind,
  currentBranch,
  fastForwardTo,
  fetchOrigin,
  headSha,
  isRepoClean,
  originRemoteUrl,
  projectPolicy,
  trackingRef,
} from "./git";
import { LOCAL_CONFIG_FILE, METADATA_DIR, PRODUCT_NAME } from "./identity";
import { loadLocalConfig } from "./local-config";
import { homeRelative } from "./paths";
import { sanitizeDisplayText } from "./pick-core";
import { shellQuote } from "./shell-quote";
import { assertNever } from "./assert";

/**
 * The clone is user-owned: only `git fetch` and a provably safe fast-forward of
 * the current branch are performed; everything else stops with guidance.
 */

/**
 * `git fetch` runs programs named in the repository's config, such as
 * `core.sshCommand`. A cloned project can carry both a crafted repository and a
 * `local.json` that selects it, so a fetch needs a binding the project's own
 * files cannot have supplied, or a `--data` path on the command line.
 * Returns the reason the project could have selected this repository.
 */
export async function projectSelectedBinding(
  project: string,
  dataRepo: string,
): Promise<string | null> {
  const config = await loadLocalConfig(project);
  if (config !== null) {
    if (!isAbsolute(config.dataRepo)) return "its binding is a relative path";
    const tracked = await projectPolicy(project, [
      "ls-files",
      "--error-unmatch",
      "--",
      join(METADATA_DIR, LOCAL_CONFIG_FILE),
    ]);
    if (tracked.exitCode === 0) return "the project's Git tracks its binding";
  }
  const [root, repo] = await Promise.all([
    realpath(project),
    realpath(dataRepo),
  ]);
  const fromRoot = relative(root, repo);
  return fromRoot === "" ||
    (!fromRoot.startsWith("..") && !isAbsolute(fromRoot))
    ? "it is inside this project"
    : null;
}

/** The path comes from a project file, so it is unsafe to print or paste raw. */
export function explicitSyncCommand(dataRepo: string): string {
  return sanitizeDisplayText(
    `${PRODUCT_NAME} data sync --data ${shellQuote(dataRepo)}`,
  );
}

export type SyncState =
  | "up_to_date"
  | "fast_forwarded"
  | "local_ahead"
  | "diverged"
  | "dirty_worktree"
  | "detached_head"
  | "no_tracking_ref"
  | "no_origin"
  | "fetch_failed";

export type SyncExitCode = 0 | 1 | 3 | 4;

export interface SyncFacts {
  hasOrigin: boolean;
  fetchOk: boolean;
  detached: boolean;
  branch: string | null;
  trackingRef: string | null;
  ahead: number | null;
  behind: number | null;
  dirty: boolean;
}

export interface SyncDecision {
  state: SyncState;
  integrate: boolean;
  exitCode: SyncExitCode;
}

/**
 * Precedence follows the I/O sequence; diverged beats dirty_worktree, and
 * dirtiness picks a state only when behind > 0 and ahead == 0, since it blocks
 * the fast-forward.
 */
export function decideSync(facts: SyncFacts): SyncDecision {
  if (!facts.hasOrigin) {
    return { state: "no_origin", integrate: false, exitCode: 3 };
  }
  if (!facts.fetchOk) {
    return { state: "fetch_failed", integrate: false, exitCode: 1 };
  }
  if (facts.detached) {
    return { state: "detached_head", integrate: false, exitCode: 3 };
  }
  if (facts.trackingRef === null) {
    return { state: "no_tracking_ref", integrate: false, exitCode: 3 };
  }
  const ahead = facts.ahead ?? 0;
  const behind = facts.behind ?? 0;
  if (ahead > 0 && behind > 0) {
    return { state: "diverged", integrate: false, exitCode: 4 };
  }
  if (facts.dirty && behind > 0) {
    return { state: "dirty_worktree", integrate: false, exitCode: 4 };
  }
  if (ahead > 0) {
    return { state: "local_ahead", integrate: false, exitCode: 0 };
  }
  if (behind > 0) {
    return { state: "fast_forwarded", integrate: true, exitCode: 0 };
  }
  return { state: "up_to_date", integrate: false, exitCode: 0 };
}

export interface SyncReport {
  dataRepo: string;
  origin: string | null;
  branch: string | null;
  trackingRef: string | null;
  fetched: boolean;
  state: SyncState;
  before: string | null;
  after: string | null;
  ahead: number | null;
  behind: number | null;
  dirty: boolean;
  guidance: string;
  fetchStderr?: string;
  exitCode: SyncExitCode;
}

/**
 * Fetch runs before the detached-HEAD check so remote-tracking refs are fresh
 * even when nothing is moved.
 */
export async function syncData(
  dataRepo: string,
  opts: { fetchTimeoutMs?: number; prune?: boolean } = {},
): Promise<SyncReport> {
  const originRaw = await originRemoteUrl(dataRepo);
  const origin = originRaw === null ? null : originRaw.trim();
  if (origin === null) {
    return buildReport({
      dataRepo,
      origin,
      facts: emptyFacts(),
      fetched: false,
    });
  }

  const fetch = await fetchOrigin(dataRepo, {
    ...(opts.fetchTimeoutMs !== undefined && {
      timeoutMs: opts.fetchTimeoutMs,
    }),
    ...(opts.prune === true && { prune: true }),
  });
  if (!fetch.ok) {
    return buildReport({
      dataRepo,
      origin,
      facts: { ...emptyFacts(), hasOrigin: true },
      fetched: false,
      fetchStderr: fetch.stderr,
    });
  }

  const branch = await currentBranch(dataRepo);
  const dirty = !(await isRepoClean(dataRepo));
  if (branch === null) {
    return buildReport({
      dataRepo,
      origin,
      facts: {
        ...emptyFacts(),
        hasOrigin: true,
        fetchOk: true,
        detached: true,
        dirty,
      },
      fetched: true,
    });
  }

  const target = await trackingRef(dataRepo, branch);
  if (target === null) {
    return buildReport({
      dataRepo,
      origin,
      facts: { ...emptyFacts(), hasOrigin: true, fetchOk: true, branch, dirty },
      fetched: true,
    });
  }

  const { ahead, behind } = await aheadBehind(dataRepo, target);
  const facts: SyncFacts = {
    hasOrigin: true,
    fetchOk: true,
    detached: false,
    branch,
    trackingRef: target,
    ahead,
    behind,
    dirty,
  };
  const decision = decideSync(facts);
  const before = await headSha(dataRepo);
  let after = before;
  if (decision.integrate) {
    await fastForwardTo(dataRepo, target);
    after = await headSha(dataRepo);
  }
  return buildReport({ dataRepo, origin, facts, fetched: true, before, after });
}

function emptyFacts(): SyncFacts {
  return {
    hasOrigin: false,
    fetchOk: false,
    detached: false,
    branch: null,
    trackingRef: null,
    ahead: null,
    behind: null,
    dirty: false,
  };
}

function buildReport(input: {
  dataRepo: string;
  origin: string | null;
  facts: SyncFacts;
  fetched: boolean;
  before?: string;
  after?: string;
  fetchStderr?: string;
}): SyncReport {
  const decision = decideSync(input.facts);
  return {
    dataRepo: input.dataRepo,
    origin: input.origin,
    branch: input.facts.branch,
    trackingRef: input.facts.trackingRef,
    fetched: input.fetched,
    state: decision.state,
    before: input.before ?? null,
    after: input.after ?? null,
    ahead: input.facts.ahead,
    behind: input.facts.behind,
    dirty: input.facts.dirty,
    guidance: syncGuidance(decision.state, input.dataRepo),
    ...(input.fetchStderr !== undefined && { fetchStderr: input.fetchStderr }),
    exitCode: decision.exitCode,
  };
}

export function syncGuidance(state: SyncState, dataRepo: string): string {
  const repo = homeRelative(dataRepo);
  switch (state) {
    case "up_to_date":
      return "already up to date";
    case "fast_forwarded":
      return "run `capshelf status` in each bound project";
    case "local_ahead":
      return `to share your promoted commits: git -C ${repo} push`;
    case "diverged":
      return "reconcile in the data repo with git (rebase or merge), then re-run sync-data";
    case "dirty_worktree":
      return "commit, stash, or discard the data-repo changes, then re-run sync-data";
    case "detached_head":
      return "check out a branch in the data repo, then re-run sync-data";
    case "no_tracking_ref":
      return "push the branch or switch to a shared branch, then re-run sync-data";
    case "no_origin":
      return `add a remote and retry: git -C ${repo} remote add origin <url>`;
    case "fetch_failed":
      return "check the network, authentication, or the remote URL, then retry";
    default:
      return assertNever(state);
  }
}

/**
 * `update` continues from the local clone after any of these states, so each
 * one needs a warning: a silent stop would report old content as up to date.
 */
export function syncWarning(report: SyncReport): string | null {
  switch (report.state) {
    case "up_to_date":
    case "fast_forwarded":
    case "local_ahead":
    case "no_origin":
      return null;
    case "fetch_failed":
      return "could not fetch the data repo; using the local copy";
    case "diverged":
    case "dirty_worktree":
    case "detached_head":
    case "no_tracking_ref":
      return `did not move the data repo (${report.state}); using the local copy. ${report.guidance}`;
    default:
      return assertNever(report.state);
  }
}

const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Returns lines so the command prints the full report, including stop-state
 * lines, before signaling a non-zero exit.
 */
export function formatSyncHuman(report: SyncReport): string[] {
  const repo = homeRelative(report.dataRepo);
  const lines: string[] = [];
  if (report.fetched && report.origin !== null) {
    lines.push("fetched origin:", `  ${report.origin}`, "");
  }
  switch (report.state) {
    case "up_to_date":
      lines.push(`${report.branch} is up to date with ${report.trackingRef}.`);
      break;
    case "fast_forwarded":
      lines.push(
        `fast-forwarded ${report.branch}:`,
        `  ${shortSha(report.before)} -> ${shortSha(report.after)}  (${plural(report.behind ?? 0, "new commit")})`,
        "",
        "next, in each project bound to this data repo:",
        "  capshelf status            # see update_available items",
        "  capshelf update <item>     # opt in per item",
      );
      break;
    case "local_ahead":
      lines.push(
        `${report.branch} is ahead of ${report.trackingRef} by ${plural(report.ahead ?? 0, "commit")} (nothing to pull).`,
        "",
        "to share your promoted commits:",
        `  git -C ${repo} push`,
      );
      break;
    case "diverged":
      lines.push(
        `✗ ${report.branch} and ${report.trackingRef} have diverged (${plural(report.ahead ?? 0, "local commit")}, ${plural(report.behind ?? 0, "upstream commit")}).`,
        "",
        "  capshelf never rewrites or merges your data-repo history.",
        "  reconcile with git, then re-run sync-data:",
        `    git -C ${repo} status`,
        `    git -C ${repo} rebase ${report.trackingRef}    # or merge`,
        `    git -C ${repo} push`,
      );
      break;
    case "dirty_worktree":
      lines.push(
        `✗ ${report.trackingRef} has ${plural(report.behind ?? 0, "new commit")}, but the data repo worktree has`,
        "  uncommitted changes; not fast-forwarding over them.",
        "",
        "  commit, stash, or discard first:",
        `    git -C ${repo} status --short`,
        "  then re-run: capshelf sync-data",
      );
      break;
    case "detached_head":
      lines.push(
        "✗ the data repo is on a detached HEAD; capshelf will not move it.",
        "",
        "  check out a branch, then re-run sync-data:",
        `    git -C ${repo} switch <branch>`,
      );
      break;
    case "no_tracking_ref":
      lines.push(
        `✗ branch ${report.branch} has no upstream tracking ref and origin has no`,
        "  branch of that name; nothing to fast-forward.",
        "",
        "  if this is a proposal branch, push it:",
        `    git -C ${repo} push -u origin ${report.branch}`,
        "  or switch back to a shared branch:",
        `    git -C ${repo} switch <shared-branch>`,
      );
      break;
    case "no_origin":
      lines.push(
        `✗ data repo at ${repo} has no \`origin\` remote to sync from.`,
        "",
        "  add one and retry:",
        `    git -C ${repo} remote add origin <url>`,
        "    capshelf sync-data",
      );
      break;
    case "fetch_failed":
      lines.push(
        `✗ failed to fetch origin for ${repo}`,
        "",
        "  git reported:",
        ...(report.fetchStderr ?? "")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => `    ${line}`),
        "",
        "  check the network, authentication, or the remote URL, then retry.",
      );
      break;
    default:
      return assertNever(report.state);
  }
  return lines;
}

function shortSha(sha: string | null): string {
  return (sha ?? "").slice(0, 7);
}
