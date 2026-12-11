/**
 * What a project's local copy has to do with the proposal branches in the
 * capshelf-owned clone. Only local reads: no fetch, so `status` stays offline.
 */
import { existsSync } from "node:fs";
import { isAncestor, sourceReadText, sourceWrite } from "./git";
import { installedSnapshot, namedFilesAtCommit } from "./item-snapshot";
import { namedFilesFromInstalledSnapshot } from "./item-snapshot";
import { isCopyDirectoryItemKind, itemRepoRelPath } from "./master";
import type { ItemKind } from "./master";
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
  if (!isCopyDirectoryItemKind(kind)) return null;
  const branch = proposalBranch(kind, name);
  const tip = await branchTip(dataRepo, `refs/heads/${branch}`);
  if (tip === null) return null;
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
  if (!isCopyDirectoryItemKind(input.kind)) return;
  if (await proposalFinished(input)) {
    await sourceWrite(input.dataRepo, [
      "branch",
      "--quiet",
      "-D",
      proposalBranch(input.kind, input.name),
    ]);
  }
}
