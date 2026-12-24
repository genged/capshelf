/**
 * Proposal branches in the capshelf-owned clone. A promote commits in a
 * separate worktree that starts at the tip of the default branch, so the main
 * worktree never changes. In pr mode the commit goes on top of
 * `propose/<kind>-<name>` with a plain push (src/owned-publish.ts); in direct
 * mode it is pushed to the default branch.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { CliError } from "./errors";
import { runGh } from "./data-create";
import { currentBranch, sourceRead, sourceWrite } from "./git";
import type { ItemKind } from "./master";
import { PRODUCT_NAME } from "./identity";

export const PROPOSAL_PREFIX = "propose/";

const NO_PROMPT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

/** Characters that a ref name cannot hold become `-`. */
function refSafeCharacter(character: string): string {
  const code = character.codePointAt(0) ?? 0;
  // Git refuses control characters, space, DEL, and ~ ^ : ? * [ \ in refs.
  return code <= 0x20 || code === 0x7f || "~^:?*[\\".includes(character)
    ? "-"
    : character;
}

export function proposalBranchFor(label: string): string {
  const safe = [...label]
    .map(refSafeCharacter)
    .join("")
    .replace(/\.\.+/g, "-")
    .replace(/@\{/g, "-")
    .replace(/\.lock(\/|$)/g, "-lock$1")
    .replace(/\/\.+/g, "/-")
    .replace(/[./]+$/g, "");
  return `${PROPOSAL_PREFIX}${safe}`;
}

export function proposalBranch(kind: ItemKind, name: string): string {
  return proposalBranchFor(`${kind}-${name}`);
}

export async function refExists(repo: string, ref: string): Promise<boolean> {
  return (
    (await sourceRead(repo, ["rev-parse", "--verify", "--quiet", ref]))
      .exitCode === 0
  );
}

export async function defaultBranch(clone: string): Promise<string> {
  return (await currentBranch(clone)) ?? "main";
}

function workRoot(env: Record<string, string | undefined> = process.env) {
  const xdg = env.XDG_DATA_HOME;
  const base =
    xdg && xdg.trim().length > 0 ? xdg : join(homedir(), ".local", "share");
  return join(base, PRODUCT_NAME, "work");
}

/**
 * Runs `action` in a detached worktree at the clone's HEAD and always removes
 * the worktree. The objects it makes stay in the shared object store.
 */
export async function withDetachedWorktree<T>(
  clone: string,
  action: (worktree: string) => Promise<T>,
): Promise<T> {
  const root = workRoot();
  await mkdir(root, { recursive: true });
  const worktree = await mkdtemp(join(root, "promote-"));
  const add = await sourceWrite(clone, [
    "worktree",
    "add",
    "--quiet",
    "--detach",
    worktree,
    "HEAD",
  ]);
  if (add.exitCode !== 0) {
    await rm(worktree, { recursive: true, force: true });
    throw new CliError(`could not make a proposal worktree: ${add.stderr}`);
  }
  try {
    return await action(worktree);
  } finally {
    await sourceWrite(clone, ["worktree", "remove", "--force", worktree]);
    await rm(worktree, { recursive: true, force: true });
    await sourceWrite(clone, ["worktree", "prune"]);
  }
}

/**
 * A plain push: the remote takes it only as a fast-forward. Capshelf never
 * force-pushes a proposal branch.
 */
export async function pushRef(
  clone: string,
  source: string,
  target: string,
): Promise<{ ok: boolean; stderr: string }> {
  const run = await sourceWrite(
    clone,
    ["push", "--quiet", "origin", `${source}:refs/heads/${target}`],
    { env: NO_PROMPT_ENV },
  );
  return { ok: run.exitCode === 0, stderr: run.stderr };
}

/** owner/repo of a github.com upstream, or null for any other host. */
export function githubRepo(upstream: string): string | null {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(upstream);
  return match ? match[1]! : null;
}

export interface PullRequestOutcome {
  url: string | null;
  state: "opened" | "updated" | "open-manually" | "no-host-support";
  detail?: string;
}

export async function openPullRequest(input: {
  upstream: string;
  branch: string;
  base: string;
  title: string;
}): Promise<PullRequestOutcome> {
  const repo = githubRepo(input.upstream);
  if (repo === null) return { url: null, state: "no-host-support" };
  const manual = `https://github.com/${repo}/pull/new/${input.branch}`;
  const existing = await runGh([
    "pr",
    "view",
    input.branch,
    "-R",
    repo,
    "--json",
    "url,state",
    "-q",
    'select(.state == "OPEN") | .url',
  ]);
  if (existing.exitCode === 127) {
    return { url: manual, state: "open-manually", detail: existing.stderr };
  }
  if (existing.exitCode === 0 && existing.stdout.trim().length > 0) {
    return { url: existing.stdout.trim(), state: "updated" };
  }
  const created = await runGh([
    "pr",
    "create",
    "-R",
    repo,
    "--head",
    input.branch,
    "--base",
    input.base,
    "--title",
    input.title,
    "--body",
    `Proposed with ${PRODUCT_NAME} promote.`,
  ]);
  if (created.exitCode !== 0) {
    return { url: manual, state: "open-manually", detail: created.stderr };
  }
  const url = created.stdout
    .split(/\s+/)
    .find((word) => word.startsWith("https://"));
  return { url: url ?? manual, state: "opened" };
}

/** `git diff --stat` of the proposed change, for the question before a push. */
export async function changeSummary(
  clone: string,
  base: string,
  commit: string,
): Promise<string> {
  const stat = await sourceRead(clone, [
    "diff",
    "--stat",
    "--no-color",
    base,
    commit,
  ]);
  return stat.stdout.toString().trimEnd();
}

export async function fastForwardMain(
  clone: string,
  commit: string,
): Promise<void> {
  const run = await sourceWrite(clone, [
    "merge",
    "--quiet",
    "--ff-only",
    commit,
  ]);
  if (run.exitCode !== 0) throw new CliError(run.stderr);
}
