/**
 * What a project's local copy has to do with the proposal branches in the
 * capshelf-owned clone. Only local reads: no fetch, so `status` stays offline.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  isAncestor,
  showAtCommit,
  sourceRead,
  sourceReadText,
  sourceWrite,
} from "./git";
import { subagentSourceCandidates } from "./subagents";
import { stableStringifyConfig } from "./config-values";
import { fragmentProjectEdits } from "./fragment-project-edits";
import { fragmentValuesForTarget, parseFragmentSourceText } from "./fragments";
import type { FragmentTarget } from "./fragments";
import type { Lock } from "./lock";
import { installedSnapshot, namedFilesAtCommit } from "./item-snapshot";
import { namedFilesFromInstalledSnapshot } from "./item-snapshot";
import { isCopyDirectoryItemKind, itemRepoRelPath } from "./master";
import type { FragmentItemKind, ItemKind } from "./master";
import type { Manifest } from "./manifest";
import { namedFilesEqual } from "./merge-tree";
import { isOwnedClone } from "./owned-clone";
import type { Scope } from "./promote-core";
import { proposalBranch, refExists } from "./proposal";

export interface ProposalFacts {
  branch: string;
  /** The project's files equal the content on the branch. */
  matchesLocal: boolean;
}

async function branchTip(clone: string, ref: string): Promise<string | null> {
  if (!(await refExists(clone, ref))) return null;
  return (await sourceReadText(clone, ["rev-parse", ref])).trim();
}

/**
 * The proposal branch of one item, when this machine made one. Copy-directory
 * items only: their project files are the item, so the comparison is exact.
 */
export async function proposalFor(input: {
  project: string;
  dataRepo: string | null | undefined;
  manifest: Manifest;
  kind: ItemKind;
  name: string;
  scope: Scope;
}): Promise<ProposalFacts | null> {
  const { dataRepo, kind, name } = input;
  if (!dataRepo || !existsSync(dataRepo)) return null;
  if (!isOwnedClone(input.manifest, dataRepo)) return null;
  const branch = proposalBranch(kind, name);
  const tip = await branchTip(dataRepo, `refs/heads/${branch}`);
  if (tip === null) return null;
  if (kind === "subagents") {
    return {
      branch,
      matchesLocal: await subagentOutputsMatch(
        input.project,
        dataRepo,
        name,
        tip,
      ),
    };
  }
  if (!isCopyDirectoryItemKind(kind)) return null;
  const snapshot = await installedSnapshot(
    input.project,
    kind,
    name,
    input.scope,
  );
  if (snapshot === null) return { branch, matchesLocal: false };
  try {
    const [local, proposed] = await Promise.all([
      namedFilesFromInstalledSnapshot(snapshot),
      namedFilesAtCommit(dataRepo, itemRepoRelPath(kind, name), tip),
    ]);
    return { branch, matchesLocal: namedFilesEqual(local, proposed) };
  } catch {
    return { branch, matchesLocal: false };
  }
}

/**
 * A subagent's source files are byte copies of its runtime outputs, so every
 * output that exists must equal its source on the branch.
 */
async function subagentOutputsMatch(
  project: string,
  dataRepo: string,
  name: string,
  tip: string,
): Promise<boolean> {
  let compared = 0;
  for (const source of subagentSourceCandidates(project, name)) {
    if (!existsSync(source.outputPath)) continue;
    const proposed = await sourceRead(dataRepo, [
      "cat-file",
      "blob",
      `${tip}:${source.relPath}`,
    ]);
    if (proposed.exitCode !== 0) return false;
    if (!(await readFile(source.outputPath)).equals(proposed.stdout)) {
      return false;
    }
    compared++;
  }
  return compared > 0;
}

/**
 * A proposal is finished when the remote branch is gone, when the default
 * branch contains it, or when the default branch holds the same item content.
 */
export async function proposalFinished(input: {
  dataRepo: string;
  kind: ItemKind;
  name: string;
}): Promise<boolean> {
  const branch = proposalBranch(input.kind, input.name);
  const tip = await branchTip(input.dataRepo, `refs/heads/${branch}`);
  if (tip === null) return false;
  if (!(await refExists(input.dataRepo, `refs/remotes/origin/${branch}`))) {
    return true;
  }
  if (await isAncestor(input.dataRepo, tip, "HEAD")) return true;
  try {
    const path = itemRepoRelPath(input.kind, input.name);
    const [proposed, main] = await Promise.all([
      namedFilesAtCommit(input.dataRepo, path, tip),
      namedFilesAtCommit(input.dataRepo, path, "HEAD"),
    ]);
    return namedFilesEqual(proposed, main);
  } catch {
    return false;
  }
}

/** Deletes the local proposal branch of one item when its proposal is done. */
export async function removeFinishedProposal(input: {
  dataRepo: string;
  manifest: Manifest;
  kind: ItemKind;
  name: string;
}): Promise<void> {
  if (!isOwnedClone(input.manifest, input.dataRepo)) return;
  if (await proposalFinished(input)) {
    await sourceWrite(input.dataRepo, [
      "branch",
      "--quiet",
      "-D",
      proposalBranch(input.kind, input.name),
    ]);
  }
}

/**
 * For a fragment: the project's edits to its values equal the source on its
 * proposal branch. Values that several fragments give never match.
 */
export async function fragmentProposalMatches(input: {
  project: string;
  dataRepo: string;
  manifest: Manifest;
  lock: Lock;
  kind: FragmentItemKind;
  name: string;
}): Promise<{ branch: string; matches: boolean } | null> {
  if (!isOwnedClone(input.manifest, input.dataRepo)) return null;
  const branch = proposalBranch(input.kind, input.name);
  const tip = await branchTip(input.dataRepo, `refs/heads/${branch}`);
  if (tip === null) return null;
  try {
    const { edits, ambiguous } = await fragmentProjectEdits(input);
    if (edits.length === 0 || ambiguous.length > 0) {
      return { branch, matches: false };
    }
    for (const edit of edits) {
      const raw = await showAtCommit(input.dataRepo, tip, edit.source.relPath);
      const proposed = parseFragmentSourceText(
        edit.source,
        raw.toString("utf-8"),
      );
      if (
        stableStringifyConfig(proposed) !== stableStringifyConfig(edit.value)
      ) {
        return { branch, matches: false };
      }
    }
    return { branch, matches: true };
  } catch {
    return { branch, matches: false };
  }
}

/**
 * Every fragment of one output file whose values the project changed has
 * those changes on its proposal branch, and at least one fragment changed.
 * Then the edits were proposed, and `update` may replace them.
 */
export async function outputEditsProposed(input: {
  project: string;
  dataRepo: string;
  manifest: Manifest;
  lock: Lock;
  target: FragmentTarget;
}): Promise<boolean> {
  if (!isOwnedClone(input.manifest, input.dataRepo)) return false;
  const fragments = await fragmentValuesForTarget(input);
  const seen = new Set<string>();
  let edited = 0;
  for (const fragment of fragments) {
    const { kind, name } = fragment.source;
    const key = `${kind}/${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const { edits, ambiguous } = await fragmentProjectEdits({
      ...input,
      kind,
      name,
    });
    if (ambiguous.length > 0) return false;
    if (edits.length === 0) continue;
    edited++;
    const proposal = await fragmentProposalMatches({ ...input, kind, name });
    if (proposal?.matches !== true) return false;
  }
  return edited > 0;
}
