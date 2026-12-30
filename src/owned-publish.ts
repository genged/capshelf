/**
 * One way for every command that writes the data repo to publish from the
 * capshelf-owned clone:
 *
 *   1. Lock the clone, fetch, and fast-forward the default branch.
 *   2. Run the command's own write in a detached worktree at that tip.
 *   3. Ask before the push: a terminal answers, a script passes --yes.
 *   4. pr mode: one branch `propose/<kind>-<name>` per item, plain pushes
 *      only. A new commit goes on top of the branch. Its tree merges `main`
 *      into an open branch and replaces the item with the project's copy.
 *      When another person changed the item on the branch, the person
 *      answers first (`choice`). Refs record what this project sent
 *      (src/owned-proposals.ts). direct mode: push the commit to the default
 *      branch and fast-forward the clone.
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
import {
  headSha,
  isAncestor,
  sourceRead,
  sourceReadText,
  sourceWrite,
  worktreeChangedPaths,
} from "./git";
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
  defaultBranch,
  fastForwardMain,
  openPullRequest,
  pushRef,
  withDetachedWorktree,
} from "./proposal";
import {
  commitsByProject,
  itemSignature,
  mergedHeads,
  otherItemCommits,
  proposalRef,
  provenMerged,
  readRef,
  trailerLine,
  writeRef,
} from "./owned-proposals";
import type { OtherCommit, ProposalKey } from "./owned-proposals";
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
  /** The project and item whose refs record what this project sent. */
  key: (value: T) => ProposalKey;
  /** The item's repo paths: what the question compares and the tree replaces. */
  paths: (value: T) => string[];
  /** The person's answer to the question about another version (5.3). */
  choice?: ProposalChoice;
  /**
   * Merges `theirs` into the project's copy for `--include-theirs`. Without
   * it, the item kind has no merge and the flag is refused.
   */
  includeTheirs?: (input: {
    value: T;
    base: string;
    theirs: string;
  }) => Promise<void>;
}

export type ProposalChoice = "include-theirs" | "send-mine";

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
      let { value, committed } = await input.run(worktree, mode);
      if (!committed) return { value, mode };
      const label = input.label(value);

      if (mode === "direct") {
        const commit = await headSha(worktree);
        await askBeforePush(
          input,
          upstream,
          label,
          baseBranch,
          mode,
          clone,
          base,
          commit,
        );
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

      const branch = input.branch(value);
      const key = input.key(value);
      const paths = input.paths(value);
      const pendingRef = proposalRef(key, "pending");
      const pushedRef = proposalRef(key, "pushed");
      const tip = await readRef(clone, `refs/remotes/origin/${branch}`);
      const mine = (
        await Promise.all([
          readRef(clone, pushedRef),
          readRef(clone, pendingRef),
        ])
      ).filter((ref): ref is string => ref !== null);
      let decision: OpenBranchDecision = {
        others: [],
        merged: false,
        latestSent: null,
      };
      if (tip !== null) {
        decision = await decideOnOpenBranch({
          clone,
          upstream,
          branch,
          key,
          paths,
          tip,
          base,
          mine,
          project: await headSha(worktree),
        });
        if (decision.others.length > 0) {
          if (input.choice === undefined) {
            throw anotherVersionError(input, value, label, decision.others);
          }
          if (input.choice === "include-theirs") {
            if (input.includeTheirs === undefined) {
              throw new PreconditionError(
                `${label} has no merge for --include-theirs; merge the versions in the pull request, or send yours with --send-mine`,
              );
            }
            await input.includeTheirs({
              value,
              base: decision.latestSent ?? (await mergeBase(clone, tip, base)),
              theirs: tip,
            });
            const reset = await sourceWrite(worktree, [
              "reset",
              "--quiet",
              "--hard",
              base,
            ]);
            if (reset.exitCode !== 0) throw new CliError(reset.stderr);
            ({ value, committed } = await input.run(worktree, mode));
            if (!committed) return { value, mode };
          }
        }
      }

      const projectCommit = await headSha(worktree);
      const tree =
        tip === null || decision.merged
          ? await treeOf(clone, projectCommit)
          : await treeWithItem({
              worktree,
              base,
              tip,
              projectCommit,
              paths,
              label,
            });
      if (tip !== null && tree === (await treeOf(clone, tip))) {
        // Nothing new to send: the copy holds the branch's version, so the
        // project adopts the tip.
        await writeRef(clone, pushedRef, tip);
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
            commit: tip,
            unchanged: true,
            pullRequest: { url: pullRequest.url, state: pullRequest.state },
          },
        };
      }

      const parents =
        tip === null
          ? [base]
          : (await isAncestor(clone, base, tip))
            ? [tip]
            : [tip, base];
      const replaced =
        input.choice === "send-mine" && decision.others.length > 0
          ? `\n\nReplaces the changes of ${[...new Set(decision.others.map((o) => o.author))].join(", ")} to ${label} on this branch.`
          : "";
      const commit = await commitTree(
        clone,
        tree,
        parents,
        `${input.message(value)}${replaced}\n\n${trailerLine(key)}`,
      );
      await askBeforePush(
        input,
        upstream,
        label,
        branch,
        mode,
        clone,
        base,
        commit,
      );

      const previousPending = await readRef(clone, pendingRef);
      await writeRef(clone, pendingRef, commit);
      const push = await pushRef(clone, commit, branch);
      if (!push.ok) {
        await writeRef(clone, pendingRef, previousPending);
        throw new PreconditionError(
          `could not push ${branch}: ${push.stderr}`,
          {
            hint: "if the proposal changed while you sent it, run the command again. Check also that you can push to the data repo. Forks are not supported",
          },
        );
      }
      await writeRef(clone, pushedRef, commit);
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
          commit,
          pullRequest: { url: pullRequest.url, state: pullRequest.state },
        },
      };
    });
  });
}

async function askBeforePush<T>(
  input: PublishInput<T>,
  upstream: string,
  label: string,
  branch: string,
  mode: PromoteMode,
  clone: string,
  base: string,
  commit: string,
): Promise<void> {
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
    throw new PreconditionError(`${input.verb} cancelled; nothing was pushed`);
  }
}

interface OpenBranchDecision {
  /** Another person's unmerged changes to the item that need an answer. */
  others: OtherCommit[];
  /** The branch tip is proven merged. */
  merged: boolean;
  /** The latest commit this project sent on the branch, for a merge base. */
  latestSent: string | null;
}

/**
 * 5.2 and 5.3 of the design: ask only when the branch's version of the item
 * is not the project's copy, not a version this project sent, not main's on a
 * merged branch, and another person's unmerged commit changed the item.
 */
async function decideOnOpenBranch(input: {
  clone: string;
  upstream: string;
  branch: string;
  key: ProposalKey;
  paths: string[];
  tip: string;
  base: string;
  mine: string[];
  project: string;
}): Promise<OpenBranchDecision> {
  const { clone, key, paths, tip, base } = input;
  const heads = await mergedHeads(clone, input.upstream, input.branch);
  const merged = await provenMerged(clone, tip, base, heads);
  const sentCommits = await commitsByProject(
    clone,
    key,
    [tip, ...input.mine],
    [base],
  );
  const latestSent = sentCommits[0] ?? null;
  const t = await itemSignature(clone, tip, paths);
  if (t === (await itemSignature(clone, input.project, paths))) {
    return { others: [], merged, latestSent };
  }
  for (const commit of sentCommits) {
    if ((await itemSignature(clone, commit, paths)) === t) {
      return { others: [], merged, latestSent };
    }
  }
  if (merged && t === (await itemSignature(clone, base, paths))) {
    return { others: [], merged, latestSent };
  }
  const others = await otherItemCommits({
    repo: clone,
    key,
    tip,
    main: base,
    mine: input.mine,
    mergedHeads: heads,
    paths,
  });
  return { others, merged, latestSent };
}

function anotherVersionError<T>(
  input: PublishInput<T>,
  value: T,
  label: string,
  others: OtherCommit[],
): PreconditionError {
  const listed = others
    .slice(0, 10)
    .map((o) => `    ${o.commit.slice(0, 7)}  ${o.author}: ${o.subject}`)
    .join("\n");
  const more = others.length > 10 ? `\n    and ${others.length - 10} more` : "";
  const include =
    input.includeTheirs === undefined
      ? ""
      : `\n  include it in your copy, then send: add --include-theirs`;
  return new PreconditionError(
    `${label} has another version on its proposal (${input.branch(value)}) than your copy:\n${listed}${more}`,
    {
      hint: `choose one, and run the command again with it:${include}\n  send your version: add --send-mine`,
    },
  );
}

async function treeOf(repo: string, commit: string): Promise<string> {
  return (await sourceReadText(repo, ["rev-parse", `${commit}^{tree}`])).trim();
}

async function mergeBase(repo: string, a: string, b: string): Promise<string> {
  return (await sourceReadText(repo, ["merge-base", a, b])).trim();
}

async function commitTree(
  repo: string,
  tree: string,
  parents: string[],
  message: string,
): Promise<string> {
  const made = await sourceWrite(
    repo,
    ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"],
    { stdin: message, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
  );
  if (made.exitCode !== 0) throw new CliError(made.stderr);
  return made.stdout.toString().trim();
}

/**
 * 5.4 of the design, for an open branch: merge `main` into the tip, so the
 * branch's and main's changes outside the item stay, and replace the item
 * with the project's copy. The worktree's own index builds the tree. A
 * conflict outside the item stops the publish.
 */
async function treeWithItem(input: {
  worktree: string;
  base: string;
  tip: string;
  projectCommit: string;
  paths: string[];
  label: string;
}): Promise<string> {
  const { worktree, paths } = input;
  const merged = await sourceRead(worktree, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    input.base,
    input.tip,
  ]);
  if (merged.exitCode > 1) throw new CliError(merged.stderr);
  const [tree = "", ...conflicted] = merged.stdout
    .toString()
    .split("\n")
    .filter(Boolean);
  const inItem = (path: string) =>
    paths.some((root) => path === root || path.startsWith(`${root}/`));
  const outside = conflicted.filter((path) => !inItem(path));
  if (outside.length > 0) {
    throw new PreconditionError(
      `the proposal of ${input.label} and the default branch conflict outside the item: ${outside.join(", ")}`,
      {
        hint: "resolve the conflict in the pull request, then run the command again",
      },
    );
  }
  const git = async (args: string[]) => {
    const run = await sourceWrite(worktree, args);
    if (run.exitCode !== 0) throw new CliError(run.stderr);
    return run.stdout.toString();
  };
  await git(["read-tree", tree]);
  for (const path of paths) {
    // Only the index changes, so --force skips the check against the files.
    await git([
      "rm",
      "--cached",
      "--force",
      "-r",
      "--quiet",
      "--ignore-unmatch",
      "--",
      path,
    ]);
    const entry = (
      await sourceReadText(worktree, [
        "ls-tree",
        input.projectCommit,
        "--",
        path,
      ])
    ).trim();
    if (entry.length === 0) continue;
    const [meta = ""] = entry.split("\t");
    const [mode = "", type = "", oid = ""] = meta.split(" ");
    if (type === "tree") await git(["read-tree", `--prefix=${path}/`, oid]);
    else
      await git([
        "update-index",
        "--add",
        "--cacheinfo",
        `${mode},${oid},${path}`,
      ]);
  }
  return (await git(["write-tree"])).trim();
}
