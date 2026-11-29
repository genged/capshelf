import type { CheckAttrResult, GitTreeEntry } from "./git";

/** One entry of a raw tree object. `name` is not a path. */
export interface GitTreeObjectEntry {
  mode: string;
  type: string;
  object: string;
  name: string;
}

/**
 * Answers that a full object id fixes. They can outlive a command. No object's
 * presence or readability is recorded here, because `git gc` and disk damage
 * can change both.
 */
export class GitObjectFacts {
  readonly trees = new Map<string, GitTreeEntry[]>();
  readonly treeObjects = new Map<string, GitTreeObjectEntry[]>();
  readonly rootTrees = new Map<string, string>();
  /**
   * Answers are cached per path because one path's attributes do not depend on
   * the other paths in the query.
   */
  readonly attributesByPath = new Map<string, Map<string, CheckAttrResult[]>>();
}

/** Answers that hold for one observation of a repository, and not longer. */
export class GitObservedFacts {
  readonly shows = new Map<string, Buffer>();
  readonly commits = new Set<string>();
  /** Only the batched probe adds to this set. */
  readonly missingCommits = new Set<string>();
  readonly blobs = new Map<string, Buffer>();
}

export interface GitReadMemoParts {
  objects?: GitObjectFacts;
  observed?: GitObservedFacts;
  /** Holds only while the commit graph does. See `GitReadCache`. */
  lastTouching?: Map<string, string | null>;
}

export class GitReadMemo {
  readonly shows: Map<string, Buffer>;
  readonly commits: Set<string>;
  readonly missingCommits: Set<string>;
  readonly blobs: Map<string, Buffer>;
  readonly trees: Map<string, GitTreeEntry[]>;
  readonly treeObjects: Map<string, GitTreeObjectEntry[]>;
  readonly rootTrees: Map<string, string>;
  readonly attributesByPath: Map<string, Map<string, CheckAttrResult[]>>;
  readonly lastTouching: Map<string, string | null>;
  /**
   * Never shared between reports. A report that registers more paths while
   * another reads the batch would get a listing without its own paths.
   */
  readonly batchPaths = new Map<string, string[]>();
  readonly batchTrees = new Map<string, GitTreeEntry[]>();

  constructor(parts: GitReadMemoParts = {}) {
    const objects = parts.objects ?? new GitObjectFacts();
    const observed = parts.observed ?? new GitObservedFacts();
    this.shows = observed.shows;
    this.commits = observed.commits;
    this.missingCommits = observed.missingCommits;
    this.blobs = observed.blobs;
    this.trees = objects.trees;
    this.treeObjects = objects.treeObjects;
    this.rootTrees = objects.rootTrees;
    this.attributesByPath = objects.attributesByPath;
    this.lastTouching = parts.lastTouching ?? new Map();
  }
}

export function gitObjectReadKey(
  repo: string,
  object: string,
  args: readonly string[] = [],
): string | undefined {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(object)) return undefined;
  return JSON.stringify([repo, object, args]);
}
