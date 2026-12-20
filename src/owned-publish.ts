/**
 * One way for every command that writes the data repo to publish from the
 * capshelf-owned clone:
 *
 *   1. Lock the clone, fetch, and fast-forward the default branch.
 *   2. Run the command's own write in a detached worktree at that tip.
 *   3. Ask before the push: a terminal answers, a script passes --yes.
 *   4. pr mode: move `propose/<kind>-<name>` to the commit, push it, open a
 *      pull request. direct mode: push the commit to the default branch and
 *      fast-forward the clone.
 *
 * The caller decides what its own project files do in each mode.
 */
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { confirmOrRefuse } from "./data-create";
import { syncData } from "./data-sync";
import { CliError, PreconditionError } from "./errors";
import { atomicWriteFile, ensureDir } from "./fs-utils";
import { headSha, sourceWrite, worktreeChangedPaths } from "./git";
import { PRODUCT_NAME } from "./identity";
import type { Manifest } from "./manifest";
import {
  OWNED_FETCH_TIMEOUT_MS,
  manifestUpstream,
  withCloneLock,
} from "./owned-clone";
import { dataRepoScope } from "./path-safety";
import type { PushOutcome } from "./promote-core";
import {
  changeSummary,
  commitForBranch,
  defaultBranch,
  fastForwardMain,
  openPullRequest,
  pushRef,
  recordPushedBranch,
  withDetachedWorktree,
} from "./proposal";
import { promoteModeFor } from "./user-config";
import type { PromoteMode } from "./user-config";

export interface PublishInput<T> {
  clone: string;
  manifest: Manifest;
  yes: boolean;
  json: boolean;
  /** The verb in messages, such as "promote" or "share". */
  verb: string;
  /** Paths in the main worktree that may hold an edit to carry over. */
  carryRoots?: string[];
  /** Writes and commits in `worktree`. `committed: false` publishes nothing. */
  run: (
    worktree: string,
    mode: PromoteMode,
  ) => Promise<{ value: T; committed: boolean }>;
  /** What the push carries, such as "skills/hello". */
  label: (value: T) => string;
  /** The proposal branch for pr mode. */
  branch: (value: T) => string;
  message: (value: T) => string;
}

export interface PublishOutcome<T> {
  value: T;
  mode: PromoteMode;
  push?: PushOutcome;
}

async function syncBeforePublish(clone: string, verb: string): Promise<void> {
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
        `could not fetch the data repo; ${verb} pushes, so it needs the remote: ${report.fetchStderr ?? ""}`.trim(),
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

/**
 * An edit in the main worktree under `allowed` moves into the worktree. Any
 * other change stops the command, because nobody else may write there.
 */
async function carriedPaths(
  clone: string,
  allowed: readonly string[],
): Promise<string[]> {
  const changed = await worktreeChangedPaths(clone);
  if (changed.length === 0) return [];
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
  const run = async (args: string[]): Promise<Buffer> => {
    const result = await sourceWrite(clone, args);
    if (result.exitCode !== 0) {
      throw new CliError(
        `could not restore the carried files in ${clone}: ${result.stderr.trim() || `git ${args[0]} exited ${result.exitCode}`}`,
      );
    }
    return result.stdout;
  };
  await run(["reset", "--quiet", "HEAD", "--", ...paths]);
  // `git checkout HEAD -- <path>` fails for the whole call if one path is not in HEAD.
  const listed = await run([
    "ls-tree",
    "-z",
    "--name-only",
    "HEAD",
    "--",
    ...paths,
  ]);
  const trackedInHead = listed.toString("utf-8").split("\0").filter(Boolean);
  if (trackedInHead.length > 0) {
    await run(["checkout", "--quiet", "HEAD", "--", ...trackedInHead]);
  }
  await run(["clean", "--quiet", "-fd", "--", ...paths]);
}

export async function publishThroughOwnedClone<T>(
  input: PublishInput<T>,
): Promise<PublishOutcome<T>> {
  const upstream = manifestUpstream(input.manifest);
  if (upstream === null) throw new Error("owned clone without upstream");
  const { mode } = await promoteModeFor(upstream);
  const { clone } = input;
  return await withCloneLock(clone, async () => {
    await syncBeforePublish(clone, input.verb);
    const carried = await carriedPaths(clone, input.carryRoots ?? []);
    const base = await headSha(clone);
    const baseBranch = await defaultBranch(clone);
    return await withDetachedWorktree(clone, async (worktree) => {
      await copyCarried(clone, worktree, carried);
      const { value, committed } = await input.run(worktree, mode);
      if (!committed) return { value, mode };
      const commit = await headSha(worktree);
      const label = input.label(value);
      const branch = mode === "pr" ? input.branch(value) : baseBranch;
      const summary = await changeSummary(clone, base, commit);
      if (!input.json && summary.length > 0) console.error(summary);
      const allowed = await confirmOrRefuse({
        question:
          mode === "pr"
            ? `push ${label} to ${branch} on ${upstream} and open a pull request?`
            : `push ${label} to ${branch} on ${upstream}?`,
        yes: input.yes,
        json: input.json,
        refusal: `not pushing ${label} to ${upstream} without consent`,
      });
      if (!allowed) {
        throw new PreconditionError(
          `${input.verb} cancelled; nothing was pushed`,
        );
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
        return { value, mode, push: { mode, branch: baseBranch, commit } };
      }

      const proposed = await commitForBranch({
        clone,
        base,
        commit,
        branch,
        message: input.message(value),
      });
      const push = await pushRef(
        clone,
        proposed.commit,
        branch,
        proposed.lease,
      );
      if (!push.ok) {
        throw new PreconditionError(
          `could not push ${branch}: ${push.stderr}`,
          {
            hint: "check that you can push to the data repo. Forks are not supported",
          },
        );
      }
      await recordPushedBranch(clone, branch, proposed.commit);
      await restoreCarried(clone, carried);
      const pullRequest = await openPullRequest({
        upstream,
        branch,
        base: baseBranch,
        title: input.message(value),
      });
      return {
        value,
        mode,
        push: {
          mode,
          branch,
          commit: proposed.commit,
          pullRequest: { url: pullRequest.url, state: pullRequest.state },
        },
      };
    });
  });
}
