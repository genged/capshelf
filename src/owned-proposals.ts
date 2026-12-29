/**
 * Proposals in the capshelf-owned clone keep one fact per project and item:
 * which commits this project sent. Everything else, such as whether a
 * proposal is merged or whether someone else changed it, is read from the
 * remote, `main`, and the host when a command needs it.
 *
 *   refs/capshelf/proposals/<project-id>/<kind>-<name>/pending
 *       written before a push, put back when the remote refuses it
 *   refs/capshelf/proposals/<project-id>/<kind>-<name>/pushed
 *       written after the push succeeds
 *
 * Every commit that a publish pushes also carries the trailer
 * `Capshelf-Project: <project-id>`, so "a commit this project made" can be
 * read from Git, also after a host rebase and after the refs are lost.
 *
 * TLA+ model: tla/OwnedProposal.tla.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { stableStringifyConfig } from "./config-values";
import { runGh } from "./data-create";
import { fragmentProjectEdits } from "./fragment-project-edits";
import { fragmentValuesForTarget, parseFragmentSourceText } from "./fragments";
import type { FragmentTarget } from "./fragments";
import {
  isAncestor,
  showAtCommit,
  sourceRead,
  sourceReadText,
  sourceWrite,
} from "./git";
import {
  installedSnapshot,
  namedFilesAtCommit,
  namedFilesFromInstalledSnapshot,
} from "./item-snapshot";
import type { Lock } from "./lock";
import type { Manifest } from "./manifest";
import {
  allCanonicalItemRelPaths,
  isCopyDirectoryItemKind,
  isCopyTargetFileItemKind,
  isFragmentItemKind,
  itemRepoRelPath,
} from "./master";
import type { FragmentItemKind, ItemKind } from "./master";
import { namedFilesEqual } from "./merge-tree";
import { isOwnedClone, manifestUpstream } from "./owned-clone";
import { projectIdFor } from "./project-lock";
import type { Scope } from "./promote-core";
import { githubRepo, proposalBranch, refExists } from "./proposal";
import { subagentSourceCandidates } from "./subagents";

export const PROJECT_TRAILER = "Capshelf-Project";

export type ProposalRefName = "pushed" | "pending";

/** The key of one project and item: a project id plus `<kind>-<name>`. */
export interface ProposalKey {
  projectId: string;
  /** `<kind>-<name>`, or a catalog label for marketplace publishes. */
  label: string;
}

export function proposalKey(project: string, label: string): ProposalKey {
  return { projectId: projectIdFor(project), label };
}

export function itemLabel(kind: ItemKind, name: string): string {
  return `${kind}-${name}`;
}

export function proposalRef(key: ProposalKey, which: ProposalRefName): string {
  return `refs/capshelf/proposals/${key.projectId}/${key.label}/${which}`;
}

export function trailerLine(key: ProposalKey): string {
  return `${PROJECT_TRAILER}: ${key.projectId}`;
}

export async function readRef(
  clone: string,
  ref: string,
): Promise<string | null> {
  if (!(await refExists(clone, ref))) return null;
  return (await sourceReadText(clone, ["rev-parse", ref])).trim();
}

/** Points `ref` at `commit`, or deletes it when `commit` is null. */
export async function writeRef(
  clone: string,
  ref: string,
  commit: string | null,
): Promise<void> {
  const args =
    commit === null ? ["update-ref", "-d", ref] : ["update-ref", ref, commit];
  const run = await sourceWrite(clone, args);
  if (run.exitCode !== 0 && commit !== null) {
    throw new Error(`could not write ${ref}: ${run.stderr.trim()}`);
  }
}

/**
 * The object ids of an item's paths at a commit, as one comparable string. A
 * missing path is `-`. Two commits with equal signatures hold the same item.
 */
export async function itemSignature(
  repo: string,
  commit: string,
  paths: readonly string[],
): Promise<string> {
  const ids: string[] = [];
  for (const path of paths) {
    const run = await sourceRead(repo, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${commit}:${path}`,
    ]);
    ids.push(run.exitCode === 0 ? run.stdout.toString().trim() : "-");
  }
  return ids.join(",");
}

/** Commits reachable from `heads` and not from `exclude` that this project made. */
export async function commitsByProject(
  repo: string,
  key: ProposalKey,
  heads: readonly string[],
  exclude: readonly string[],
): Promise<string[]> {
  if (heads.length === 0) return [];
  const run = await sourceRead(repo, [
    "log",
    "--format=%H",
    "--fixed-strings",
    `--grep=${trailerLine(key)}`,
    ...heads,
    "--not",
    ...exclude,
    "--",
  ]);
  return run.stdout.toString().split("\n").filter(Boolean);
}

export interface OtherCommit {
  commit: string;
  author: string;
  subject: string;
}

/**
 * Commits on the branch that change the item, are not merges, are not in
 * `main` or a merged head, are not reachable from this project's refs, and
 * were not made by this project.
 */
export async function otherItemCommits(input: {
  repo: string;
  key: ProposalKey;
  tip: string;
  main: string;
  mine: readonly string[];
  mergedHeads: readonly string[];
  paths: readonly string[];
}): Promise<OtherCommit[]> {
  const exclude = [input.main, ...input.mine, ...input.mergedHeads];
  const run = await sourceRead(input.repo, [
    "log",
    "--no-merges",
    "--format=%H%x09%an%x09%s",
    input.tip,
    "--not",
    ...exclude,
    "--",
    ...input.paths,
  ]);
  const ours = new Set(
    await commitsByProject(input.repo, input.key, [input.tip], exclude),
  );
  return run.stdout
    .toString()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [commit = "", author = "", ...subject] = line.split("\t");
      return { commit, author, subject: subject.join("\t") };
    })
    .filter((entry) => !ours.has(entry.commit));
}

/**
 * Heads of pull requests that the host reports as merged for a branch, as far
 * as the clone has their objects. Empty without `gh` or for other hosts.
 */
export async function mergedHeads(
  clone: string,
  upstream: string | null,
  branch: string,
): Promise<string[]> {
  const repo = upstream === null ? null : githubRepo(upstream);
  if (repo === null) return [];
  const listed = await runGh([
    "pr",
    "list",
    "-R",
    repo,
    "--head",
    branch,
    "--state",
    "merged",
    "--json",
    "headRefOid",
    "-q",
    ".[].headRefOid",
  ]);
  if (listed.exitCode !== 0) return [];
  const heads: string[] = [];
  for (const head of listed.stdout.split("\n").map((line) => line.trim())) {
    if (!/^[0-9a-f]{40,64}$/.test(head)) continue;
    const present = await sourceRead(clone, [
      "cat-file",
      "-e",
      `${head}^{commit}`,
    ]);
    if (present.exitCode === 0) heads.push(head);
  }
  return heads;
}

/** Proven merged: an ancestor of `main`, or of a merged pull request head. */
export async function provenMerged(
  repo: string,
  commit: string,
  main: string,
  heads: readonly string[],
): Promise<boolean> {
  if (await isAncestor(repo, commit, main)) return true;
  for (const head of heads) {
    if (head === commit || (await isAncestor(repo, commit, head))) return true;
  }
  return false;
}

// ------------------------------------------------------------ the project side

/**
 * The project's copy of an item equals the item at `commit`. Copy-directory
 * items compare files; subagents compare each output that exists with its
 * source file.
 */
export async function localMatchesCommit(input: {
  project: string;
  dataRepo: string;
  kind: ItemKind;
  name: string;
  scope: Scope;
  commit: string;
}): Promise<boolean> {
  const { project, dataRepo, kind, name, commit } = input;
  if (isCopyTargetFileItemKind(kind)) {
    let compared = 0;
    for (const source of subagentSourceCandidates(project, name)) {
      if (!existsSync(source.outputPath)) continue;
      const atCommit = await sourceRead(dataRepo, [
        "cat-file",
        "blob",
        `${commit}:${source.relPath}`,
      ]);
      if (atCommit.exitCode !== 0) return false;
      if (!(await readFile(source.outputPath)).equals(atCommit.stdout)) {
        return false;
      }
      compared++;
    }
    return compared > 0;
  }
  if (!isCopyDirectoryItemKind(kind)) return false;
  const snapshot = await installedSnapshot(project, kind, name, input.scope);
  if (snapshot === null) return false;
  try {
    const [local, atCommit] = await Promise.all([
      namedFilesFromInstalledSnapshot(snapshot),
      namedFilesAtCommit(dataRepo, itemRepoRelPath(kind, name), commit),
    ]);
    return namedFilesEqual(local, atCommit);
  } catch {
    return false;
  }
}

/**
 * Each value that the project edits in a fragment's output equals the source
 * value at `commit`. Values from different commits are never combined. False
 * when nothing is edited or an edit is ambiguous.
 */
export async function fragmentEditsMatchCommit(input: {
  project: string;
  dataRepo: string;
  manifest: Manifest;
  lock: Lock;
  kind: FragmentItemKind;
  name: string;
  commit: string;
}): Promise<boolean> {
  try {
    const { edits, ambiguous } = await fragmentProjectEdits(input);
    if (edits.length === 0 || ambiguous.length > 0) return false;
    for (const edit of edits) {
      const raw = await showAtCommit(
        input.dataRepo,
        input.commit,
        edit.source.relPath,
      );
      const atCommit = parseFragmentSourceText(
        edit.source,
        raw.toString("utf-8"),
      );
      if (
        stableStringifyConfig(atCommit) !== stableStringifyConfig(edit.value)
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export type TakeMainReason =
  { reason: "in-main" } | { reason: "merged"; pushed: string };

/**
 * Rule R of `update`: take `main` with no question when the project's copy
 * equals `main` (R-a), or equals what this project sent and that was merged
 * (R-b). `selectedCommit` is the commit that `update` is about to pin.
 */
export async function takeMainReason(input: {
  project: string;
  dataRepo: string;
  manifest: Manifest;
  kind: ItemKind;
  name: string;
  scope: Scope;
  selectedCommit: string;
}): Promise<TakeMainReason | null> {
  const { project, dataRepo, kind, name, scope } = input;
  if (
    await localMatchesCommit({
      project,
      dataRepo,
      kind,
      name,
      scope,
      commit: input.selectedCommit,
    })
  ) {
    return { reason: "in-main" };
  }
  if (!isOwnedClone(input.manifest, dataRepo)) return null;
  const key = proposalKey(project, itemLabel(kind, name));
  const pushed = await readRef(dataRepo, proposalRef(key, "pushed"));
  if (pushed === null) return null;
  if (
    !(await localMatchesCommit({
      project,
      dataRepo,
      kind,
      name,
      scope,
      commit: pushed,
    }))
  ) {
    return null;
  }
  const heads = await mergedHeads(
    dataRepo,
    manifestUpstream(input.manifest),
    proposalBranch(kind, name),
  );
  return (await provenMerged(dataRepo, pushed, input.selectedCommit, heads))
    ? { reason: "merged", pushed }
    : null;
}

/**
 * Rule R for one fragment output file: every fragment whose values the
 * project changed passes R-a or R-b, and at least one changed.
 */
export async function outputEditsTakeMain(input: {
  project: string;
  dataRepo: string;
  manifest: Manifest;
  lock: Lock;
  target: FragmentTarget;
  selectedCommit: string;
}): Promise<boolean> {
  const fragments = await fragmentValuesForTarget(input);
  const seen = new Set<string>();
  let edited = 0;
  for (const fragment of fragments) {
    const { kind, name } = fragment.source;
    const label = `${kind}/${name}`;
    if (seen.has(label)) continue;
    seen.add(label);
    const { edits, ambiguous } = await fragmentProjectEdits({
      ...input,
      kind,
      name,
    });
    if (ambiguous.length > 0) return false;
    if (edits.length === 0) continue;
    edited++;
    const base = { ...input, kind, name };
    if (
      await fragmentEditsMatchCommit({ ...base, commit: input.selectedCommit })
    ) {
      continue;
    }
    if (!isOwnedClone(input.manifest, input.dataRepo)) return false;
    const key = proposalKey(input.project, itemLabel(kind, name));
    const pushed = await readRef(input.dataRepo, proposalRef(key, "pushed"));
    if (pushed === null) return false;
    if (!(await fragmentEditsMatchCommit({ ...base, commit: pushed }))) {
      return false;
    }
    const heads = await mergedHeads(
      input.dataRepo,
      manifestUpstream(input.manifest),
      proposalBranch(kind, name),
    );
    if (
      !(await provenMerged(input.dataRepo, pushed, input.selectedCommit, heads))
    ) {
      return false;
    }
  }
  return edited > 0;
}

export type SentState = "sent" | "changed-since";

/**
 * Offline facts for `status`: the project sent this item, and its copy still
 * equals what it sent, or it changed since. Null when the project never sent
 * it, or what it sent is in `main` already.
 */
export async function sentState(input: {
  project: string;
  dataRepo: string | null | undefined;
  manifest: Manifest;
  lock: Lock;
  kind: ItemKind;
  name: string;
  scope: Scope;
}): Promise<SentState | null> {
  const { dataRepo, kind, name } = input;
  if (!dataRepo || !existsSync(dataRepo)) return null;
  if (!isOwnedClone(input.manifest, dataRepo)) return null;
  const key = proposalKey(input.project, itemLabel(kind, name));
  const pushed = await readRef(dataRepo, proposalRef(key, "pushed"));
  if (pushed === null) return null;
  if (await isAncestor(dataRepo, pushed, "HEAD")) return null;
  const matches = isFragmentItemKind(kind)
    ? await fragmentEditsMatchCommit({
        ...input,
        dataRepo,
        kind,
        commit: pushed,
      })
    : await localMatchesCommit({ ...input, dataRepo, commit: pushed });
  return matches ? "sent" : "changed-since";
}

/** The repo paths of an item, for `git log -- <paths>` and tree edits. */
export function itemPaths(kind: ItemKind, name: string): string[] {
  return allCanonicalItemRelPaths(kind, name);
}
