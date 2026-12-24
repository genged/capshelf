/**
 * `promote` when the data repo is the capshelf-owned clone. The publish step
 * is shared with `share` and `marketplace` (src/owned-publish.ts). Here:
 *
 *   pr mode:     the project lock does not move. The project keeps the edit
 *                as a local change until `update` takes the merged version.
 *   direct mode: the lock moves as before.
 */
import { PreconditionError } from "../errors";
import { parseLockKey } from "../installed";
import {
  installedSnapshot,
  namedFilesAtCommit,
  namedFilesFromInstalledSnapshot,
} from "../item-snapshot";
import { lockKeyForRef } from "../item-ref";
import type { parseItemRef } from "../item-ref";
import type { WritableLock } from "../lock";
import type { Manifest } from "../manifest";
import {
  allCanonicalItemRelPaths,
  isCopyDirectoryItemKind,
  itemRepoRelPath,
} from "../master";
import { mergeNamedTrees } from "../merge-tree";
import type { NamedFile } from "../merge-tree";
import { isFragmentKind } from "../fragments";
import { publishThroughOwnedClone } from "../owned-publish";
import type { ProposalChoice } from "../owned-publish";
import { itemLabel, itemPaths, proposalKey } from "../owned-proposals";
import { beginInstalledReconciliation } from "../promote-transaction";
import { proposalBranch } from "../proposal";
import type { PromoteResult, PushOutcome } from "../promote-core";

export interface OwnedPromoteInput {
  project: string;
  clone: string;
  manifest: Manifest;
  projectLock: WritableLock;
  localLock: WritableLock;
  ref: ReturnType<typeof parseItemRef>;
  local: boolean;
  yes: boolean;
  json: boolean;
  message?: string;
  /** The answer to the question about another version on the branch. */
  choice?: ProposalChoice;
  /** Runs the existing promote against a data repo path and the given locks. */
  promoteIn: (
    dataRepo: string,
    projectLock: WritableLock,
    localLock: WritableLock,
  ) => Promise<PromoteResult>;
}

export interface OwnedPromoteOutcome {
  result: PromoteResult;
  /** The locks to save. pr mode returns the untouched ones. */
  projectLock: WritableLock;
  localLock: WritableLock;
}

/**
 * Today a fragment is edited in its source file in the data repo. While that
 * surface exists, an edit there moves into the proposal worktree.
 */
function fragmentCarryRoots(input: OwnedPromoteInput): string[] {
  const lock = input.local ? input.localLock : input.projectLock;
  const key = lockKeyForRef(lock, input.ref, "data");
  if (key === null || key === undefined) return [];
  const { kind, name } = parseLockKey(key);
  return isFragmentKind(kind) ? allCanonicalItemRelPaths(kind, name) : [];
}

export async function promoteThroughOwnedClone(
  input: OwnedPromoteInput,
): Promise<OwnedPromoteOutcome> {
  let projectLock = input.projectLock;
  let localLock = input.localLock;
  const outcome = await publishThroughOwnedClone<PromoteResult>({
    clone: input.clone,
    manifest: input.manifest,
    yes: input.yes,
    json: input.json,
    verb: "promote",
    carryRoots: fragmentCarryRoots(input),
    run: async (worktree, mode) => {
      // In pr mode the lock must not pin a commit that is not on the default
      // branch, so promote writes into copies.
      projectLock =
        mode === "pr" ? structuredClone(input.projectLock) : input.projectLock;
      localLock =
        mode === "pr" ? structuredClone(input.localLock) : input.localLock;
      const value = await input.promoteIn(worktree, projectLock, localLock);
      return { value, committed: value.committed };
    },
    label: (value) => `${value.kind}/${value.name}`,
    branch: (value) => proposalBranch(value.kind, value.name),
    message: (value) =>
      input.message ?? `capshelf: ${value.kind}/${value.name}`,
    key: (value) =>
      proposalKey(input.project, itemLabel(value.kind, value.name)),
    paths: (value) => itemPaths(value.kind, value.name),
    ...(input.choice !== undefined && { choice: input.choice }),
    includeTheirs: async ({ value, base, theirs }) =>
      await includeTheirs({
        ...input,
        kind: value.kind,
        name: value.name,
        base,
        theirs,
      }),
  });
  if (outcome.push === undefined) {
    // Nothing was pushed. A re-pin to content that is already upstream points
    // at a commit on the default branch, so it is kept.
    return { result: outcome.value, projectLock, localLock };
  }
  if (outcome.mode === "direct") {
    return {
      result: { ...outcome.value, push: outcome.push },
      projectLock,
      localLock,
    };
  }
  return {
    result: { ...outcome.value, action: "proposed", push: outcome.push },
    // The lock stays on the default branch until the merge.
    projectLock: input.projectLock,
    localLock: input.localLock,
  };
}

async function filesAt(
  clone: string,
  path: string,
  commit: string,
): Promise<NamedFile[]> {
  try {
    return await namedFilesAtCommit(clone, path, commit);
  } catch {
    // The item does not exist at that commit.
    return [];
  }
}

/**
 * `--include-theirs`: a three-way merge of the branch's version into the
 * project's copy. The base is the latest version this project sent, or the
 * merge base of the branch and main. Copy-directory items only: the merge of
 * `update --merge` supports those kinds.
 */
async function includeTheirs(
  input: OwnedPromoteInput & {
    kind: PromoteResult["kind"];
    name: string;
    base: string;
    theirs: string;
  },
): Promise<void> {
  const { kind, name } = input;
  if (!isCopyDirectoryItemKind(kind)) {
    throw new PreconditionError(
      `${kind}/${name} has no merge for --include-theirs; merge the versions in the pull request, or send yours with --send-mine`,
    );
  }
  const snapshot = await installedSnapshot(
    input.project,
    kind,
    name,
    input.local ? "local" : "project",
  );
  if (snapshot === null) {
    throw new PreconditionError(
      `${kind}/${name} is not installed in this project`,
    );
  }
  const repoPath = itemRepoRelPath(kind, name);
  const ours = await namedFilesFromInstalledSnapshot(snapshot);
  const merged = await mergeNamedTrees(
    await filesAt(input.clone, repoPath, input.base),
    ours,
    await filesAt(input.clone, repoPath, input.theirs),
  );
  if (!merged.ok) {
    throw new PreconditionError(
      `your copy of ${kind}/${name} and the version on its proposal conflict in: ${merged.conflicts.join(", ")}; nothing changed`,
      {
        hint: "merge the versions in the pull request, or send yours with --send-mine",
      },
    );
  }
  const transaction = await beginInstalledReconciliation(
    snapshot.localPath,
    ours,
    merged.files,
    { root: input.project },
  );
  try {
    await transaction.commit();
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}

/** The pull request line of a pr-mode push, in plain words. */
export function printPullRequestLine(push: PushOutcome): void {
  const pr = push.pullRequest;
  if (pr?.state === "opened" || pr?.state === "updated") {
    console.log(`  pull request ${pr.url}`);
  } else if (pr?.state === "open-manually") {
    console.log(`  open the pull request: ${pr.url}`);
  } else {
    console.log(
      `  open a pull request from ${push.branch} on the data repo host`,
    );
  }
}
