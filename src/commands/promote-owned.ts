/**
 * `promote` when the data repo is the capshelf-owned clone. The commit is made
 * in a detached worktree at the tip of the default branch, then pushed:
 *
 *   pr mode:     to `propose/<kind>-<name>`, and a pull request is opened.
 *                The project lock does not move. The project keeps the edit
 *                as a local change until `update` takes the merged version.
 *   direct mode: to the default branch, and the lock moves as before.
 *
 * Nothing is pushed without consent: a terminal answers the question, and a
 * script passes `--yes`.
 */
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteFile, ensureDir } from "../fs-utils";
import { dataRepoScope } from "../path-safety";
import { PreconditionError } from "../errors";
import { headSha, sourceWrite, worktreeChangedPaths } from "../git";
import { parseLockKey } from "../installed";
import { lockKeyForRef } from "../item-ref";
import type { parseItemRef } from "../item-ref";
import type { WritableLock } from "../lock";
import type { Manifest } from "../manifest";
import { allCanonicalItemRelPaths } from "../master";
import type { ItemKind } from "../master";
import { isFragmentKind } from "../fragments";
import { syncData } from "../data-sync";
import { confirmOrRefuse } from "../data-create";
import {
  OWNED_FETCH_TIMEOUT_MS,
  manifestUpstream,
  withCloneLock,
} from "../owned-clone";
import {
  changeSummary,
  commitOntoBranch,
  defaultBranch,
  fastForwardMain,
  openPullRequest,
  proposalBranch,
  pushRef,
  withDetachedWorktree,
} from "../proposal";
import { promoteModeFor } from "../user-config";
import type { PromoteResult } from "../promote-core";
import { PRODUCT_NAME } from "../identity";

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

function itemKindOf(input: OwnedPromoteInput): ItemKind | undefined {
  const lock = input.local ? input.localLock : input.projectLock;
  const key = lockKeyForRef(lock, input.ref, "data");
  return key === null || key === undefined ? undefined : parseLockKey(key).kind;
}

/**
 * Today a fragment is edited in its source file in the data repo. While that
 * surface exists, an edit there moves into the proposal worktree. Any other
 * change in the main worktree stops the promote, because nobody else may
 * write there.
 */
async function carriedPaths(
  clone: string,
  kind: ItemKind | undefined,
  name: string,
): Promise<string[]> {
  const changed = await worktreeChangedPaths(clone);
  if (changed.length === 0) return [];
  const allowed =
    kind !== undefined && isFragmentKind(kind)
      ? allCanonicalItemRelPaths(kind, name)
      : [];
  const outside = changed.filter(
    (path) =>
      !allowed.some((root) => path === root || path.startsWith(`${root}/`)),
  );
  if (outside.length > 0) {
    throw new PreconditionError(
      `the capshelf data repo clone has changes that no command made: ${outside.join(", ")}`,
      {
        hint: `edit items in the project, not in ${clone}. To drop these changes: git -C ${clone} checkout -- . && git -C ${clone} clean -fd`,
      },
    );
  }
  return changed;
}

async function copyCarried(
  clone: string,
  worktree: string,
  paths: string[],
): Promise<void> {
  for (const relPath of paths) {
    const from = join(clone, ...relPath.split("/"));
    const to = join(worktree, ...relPath.split("/"));
    if (existsSync(from)) {
      await ensureDir(dirname(to), dataRepoScope(worktree));
      await atomicWriteFile(to, await readFile(from), dataRepoScope(worktree));
    } else {
      await rm(to, { force: true });
    }
  }
}

async function restoreCarried(clone: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  await sourceWrite(clone, ["checkout", "--quiet", "HEAD", "--", ...paths]);
  await sourceWrite(clone, ["clean", "--quiet", "-fd", "--", ...paths]);
}

async function syncBeforePromote(clone: string): Promise<void> {
  const report = await syncData(clone, {
    fetchTimeoutMs: OWNED_FETCH_TIMEOUT_MS,
    prune: true,
  });
  switch (report.state) {
    case "up_to_date":
    case "fast_forwarded":
    case "no_tracking_ref":
    case "dirty_worktree":
      return;
    case "fetch_failed":
      throw new PreconditionError(
        `could not fetch the data repo; promote pushes, so it needs the remote: ${report.fetchStderr ?? ""}`.trim(),
      );
    case "local_ahead":
      throw new PreconditionError(
        `the capshelf data repo clone has ${report.ahead ?? "some"} commit(s) on ${report.branch} that are not on the remote`,
        {
          hint: `an older ${PRODUCT_NAME} committed them without a push. Push them first: git -C ${clone} push`,
        },
      );
    case "diverged":
      throw new PreconditionError(
        `the capshelf data repo clone and its remote have diverged on ${report.branch}`,
        { hint: `reconcile with git in ${clone}, then retry` },
      );
    case "detached_head":
    case "no_origin":
      throw new PreconditionError(
        `the capshelf data repo clone is not on a branch with a remote: ${clone}`,
      );
  }
}

export async function promoteThroughOwnedClone(
  input: OwnedPromoteInput,
): Promise<OwnedPromoteOutcome> {
  const upstream = manifestUpstream(input.manifest);
  if (upstream === null) throw new Error("owned clone without upstream");
  const { mode } = await promoteModeFor(upstream);
  const { clone } = input;
  return await withCloneLock(clone, async () => {
    await syncBeforePromote(clone);
    const kind = itemKindOf(input);
    const carried = await carriedPaths(clone, kind, input.ref.name);
    const base = await headSha(clone);
    const baseBranch = await defaultBranch(clone);
    const projectLock =
      mode === "pr" ? structuredClone(input.projectLock) : input.projectLock;
    const localLock =
      mode === "pr" ? structuredClone(input.localLock) : input.localLock;

    return await withDetachedWorktree(clone, async (worktree) => {
      await copyCarried(clone, worktree, carried);
      const result = await input.promoteIn(worktree, projectLock, localLock);
      if (!result.committed) {
        // Nothing to push. A re-pin to content that is already upstream
        // points at a commit on the default branch, so it is kept.
        return { result, projectLock, localLock };
      }
      const commit = await headSha(worktree);
      const branch =
        mode === "pr" ? proposalBranch(result.kind, result.name) : baseBranch;
      const summary = await changeSummary(clone, base, commit);
      if (!input.json) console.error(summary);
      const allowed = await confirmOrRefuse({
        question:
          mode === "pr"
            ? `push ${result.kind}/${result.name} to ${branch} on ${upstream} and open a pull request?`
            : `push ${result.kind}/${result.name} to ${branch} on ${upstream}?`,
        yes: input.yes,
        json: input.json,
        refusal: `not pushing ${result.kind}/${result.name} to ${upstream} without consent`,
      });
      if (!allowed) {
        throw new PreconditionError("promote cancelled; nothing was pushed");
      }

      if (mode === "direct") {
        const push = await pushRef(clone, commit, baseBranch);
        if (!push.ok) {
          throw new PreconditionError(
            `the remote refused the push to ${baseBranch}: ${push.stderr}`,
            {
              hint: `a protected branch needs a pull request: ${PRODUCT_NAME} config promote-mode pr`,
            },
          );
        }
        await restoreCarried(clone, carried);
        await fastForwardMain(clone, commit);
        return {
          result: {
            ...result,
            push: { mode, branch: baseBranch, commit },
          },
          projectLock,
          localLock,
        };
      }

      const proposed = await commitOntoBranch({
        clone,
        base,
        commit,
        branch,
        message: input.message ?? `capshelf: ${result.kind}/${result.name}`,
      });
      const push = await pushRef(clone, `refs/heads/${branch}`, branch);
      if (!push.ok) {
        throw new PreconditionError(
          `could not push ${branch}: ${push.stderr}`,
          {
            hint: "check that you can push to the data repo. Forks are not supported",
          },
        );
      }
      await restoreCarried(clone, carried);
      const pullRequest = await openPullRequest({
        upstream,
        branch,
        base: baseBranch,
        title: input.message ?? `${result.kind}/${result.name}`,
      });
      return {
        result: {
          ...result,
          action: "proposed",
          sha: result.sha,
          push: {
            mode,
            branch,
            commit: proposed,
            pullRequest: { url: pullRequest.url, state: pullRequest.state },
          },
        },
        // The lock stays on the default branch until the merge.
        projectLock: input.projectLock,
        localLock: input.localLock,
      };
    });
  });
}
