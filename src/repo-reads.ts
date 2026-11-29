import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  headSha,
  isAtOrUnder,
  isGitRepo,
  isGitWorkTreeRoot,
  originRemoteUrl,
  repositoryObjectsDirectory,
  worktreeChangedPaths,
} from "./git";
import { treeEntryCount, TREE_ENTRY_LIMIT } from "./git-prefetch";
import { GitObjectFacts, GitObservedFacts, GitReadMemo } from "./git-read-memo";
import { isErrno } from "./fs-utils";
import { listMasterItems } from "./master";
import type { ItemKind, MasterItem } from "./master";

/** The listings kept by item path and commit before the cache starts again. */
const LISTING_LIMIT = 50_000;

/**
 * Keeps what cannot change between reads, for a process that reads many times.
 * `gc`, `fetch --unshallow`, and disk damage can change whether an object is
 * present and where history ends. So presence and file content are never kept
 * here, and a commit walk is kept only for one `HEAD` and one history boundary.
 */
export class GitReadCache {
  private objects = new GitObjectFacts();
  private readonly walks = new Map<
    string,
    { state: string; lastTouching: Map<string, string | null> }
  >();
  private readonly tails = new Map<string, Promise<void>>();

  currentObjects(): GitObjectFacts {
    if (
      this.objects.trees.size > LISTING_LIMIT ||
      this.objects.attributesByPath.size > LISTING_LIMIT ||
      treeEntryCount(this.objects.treeObjects) > TREE_ENTRY_LIMIT
    ) {
      this.objects = new GitObjectFacts();
    }
    return this.objects;
  }

  lastTouching(repo: string, state: string): Map<string, string | null> {
    const kept = this.walks.get(repo);
    if (kept?.state === state) return kept.lastTouching;
    const lastTouching = new Map<string, string | null>();
    this.walks.set(repo, { state, lastTouching });
    return lastTouching;
  }

  /**
   * Runs one prefetch for a repository at a time, so a report that waits finds
   * the answers of the report before it.
   */
  async exclusive(repo: string, task: () => Promise<void>): Promise<void> {
    const before = this.tails.get(repo) ?? Promise.resolve();
    const run = before.then(task);
    this.tails.set(
      repo,
      run.catch(() => undefined),
    );
    await run;
  }
}

/** Concurrent callers with one key share one read. A failure is not kept. */
export class OncePerKey<T> {
  private readonly answers = new Map<string, Promise<T>>();

  async get(key: string, read: () => Promise<T>): Promise<T> {
    const kept = this.answers.get(key);
    if (kept !== undefined) return await kept;
    const answer = read();
    this.answers.set(key, answer);
    try {
      return await answer;
    } catch (error) {
      if (this.answers.get(key) === answer) this.answers.delete(key);
      throw error;
    }
  }
}

/**
 * One observation of the data repos: `HEAD`, the changed paths, the binding,
 * and which commits and blobs are readable. One command, or one refresh of the
 * web UI, uses one instance. All its reports then describe the same state. A
 * failed read is not kept. Never use it for a plan that a later pass
 * revalidates.
 */
export class RepoReads {
  private readonly heads = new OncePerKey<string>();
  private readonly objectsDirectories = new OncePerKey<string>();
  private readonly changes = new OncePerKey<string[]>();
  private readonly repositories = new OncePerKey<boolean>();
  private readonly roots = new OncePerKey<boolean>();
  private readonly origins = new OncePerKey<string | null>();
  private readonly histories = new OncePerKey<string>();
  private readonly listings = new OncePerKey<MasterItem[]>();
  private readonly observed = new GitObservedFacts();
  private readonly objects: GitObjectFacts;
  private readonly cache: GitReadCache | undefined;

  constructor(cache?: GitReadCache) {
    this.cache = cache;
    this.objects = cache?.currentObjects() ?? new GitObjectFacts();
  }

  async head(repo: string): Promise<string | undefined> {
    return await this.heads
      .get(repo, () => headSha(repo))
      .catch(() => undefined);
  }

  async objectsDirectory(repo: string): Promise<string> {
    return await this.objectsDirectories.get(repo, () =>
      repositoryObjectsDirectory(repo),
    );
  }

  async isPathClean(repo: string, relPath: string): Promise<boolean> {
    const changed = await this.changedPaths(repo);
    return !changed.some((path) => isAtOrUnder(path, relPath));
  }

  async isRepoClean(repo: string): Promise<boolean> {
    return (await this.changedPaths(repo)).length === 0;
  }

  private async changedPaths(repo: string): Promise<string[]> {
    return await this.changes.get(repo, () => worktreeChangedPaths(repo));
  }

  async isGitRepo(path: string): Promise<boolean> {
    return await this.repositories.get(path, () => isGitRepo(path));
  }

  async isGitWorkTreeRoot(path: string): Promise<boolean> {
    return await this.roots.get(path, () => isGitWorkTreeRoot(path));
  }

  async originRemoteUrl(repo: string): Promise<string | null> {
    return await this.origins.get(repo, () => originRemoteUrl(repo));
  }

  async listItems(repo: string, kind: ItemKind): Promise<MasterItem[]> {
    return await this.listings.get(JSON.stringify([repo, kind]), () =>
      listMasterItems(repo, kind),
    );
  }

  async memo(repo: string): Promise<GitReadMemo> {
    const state = this.cache ? await this.historyState(repo) : undefined;
    return new GitReadMemo({
      objects: this.objects,
      observed: this.observed,
      ...(state !== undefined && {
        lastTouching: this.cache?.lastTouching(repo, state),
      }),
    });
  }

  async prefetch(repo: string, task: () => Promise<void>): Promise<void> {
    if (this.cache) await this.cache.exclusive(repo, task);
    else await task();
  }

  /**
   * A shallow boundary and a graft change which commits a walk from one `HEAD`
   * reaches. Returns undefined when it cannot be read, and then no walk is
   * kept.
   */
  private async historyState(repo: string): Promise<string | undefined> {
    return await this.histories
      .get(repo, async () => {
        const gitDir = dirname(await this.objectsDirectory(repo));
        return JSON.stringify([
          await this.head(repo),
          await contentOrNull(join(gitDir, "shallow")),
          await contentOrNull(join(gitDir, "info", "grafts")),
        ]);
      })
      .catch(() => undefined);
  }
}

async function contentOrNull(path: string): Promise<string | null> {
  if (!existsSync(path)) return null;
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if (isErrno(error) && error.code === "ENOENT") return null;
    throw error;
  }
}
