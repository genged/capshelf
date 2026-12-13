/**
 * `promote` when the data repo is the capshelf-owned clone. The publish step
 * is shared with `share` and `marketplace` (src/owned-publish.ts). Here:
 *
 *   pr mode:     the project lock does not move. The project keeps the edit
 *                as a local change until `update` takes the merged version.
 *   direct mode: the lock moves as before.
 */
import { parseLockKey } from "../installed";
import { lockKeyForRef } from "../item-ref";
import type { parseItemRef } from "../item-ref";
import type { WritableLock } from "../lock";
import type { Manifest } from "../manifest";
import { allCanonicalItemRelPaths } from "../master";
import { isFragmentKind } from "../fragments";
import { publishThroughOwnedClone } from "../owned-publish";
import { proposalBranch } from "../proposal";
import type { PromoteResult } from "../promote-core";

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
