/**
 * Batched forms of the reads that `status` makes at pinned commits. Each
 * function only fills a memo. When a read fails, it keeps nothing, and the
 * caller's own read asks Git and reports its own error.
 */
import {
  batchKey,
  isNormalRelPath,
  runCheckAttr,
  sourceReadBuffer,
  sourceReadText,
} from "./git";
import type { CheckAttrResult, GitTreeEntry } from "./git";
import { gitObjectReadKey } from "./git-read-memo";
import type { GitReadMemo, GitTreeObjectEntry } from "./git-read-memo";

/** Bounds the output that one `cat-file --batch` process can return. */
const TREES_PER_PROCESS = 500;

/** Above this size, the remaining trees are read per commit by `ls-tree`. */
export const TREE_ENTRY_LIMIT = 1_000_000;

const ATTRIBUTES_FILE = ".gitattributes";

function fullIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].filter(
    (id) => gitObjectReadKey("", id) !== undefined,
  );
}

/** One process answers `commitExists` for every commit. */
export async function prefetchCommits(
  repo: string,
  commits: Iterable<string>,
  memo: GitReadMemo,
): Promise<void> {
  const wanted = fullIds(commits).filter((commit) => {
    const key = gitObjectReadKey(repo, commit)!;
    return !memo.commits.has(key) && !memo.missingCommits.has(key);
  });
  if (wanted.length < 2) return;
  const out = await sourceReadText(repo, ["cat-file", "--batch-check"], {
    stdin: wanted.map((commit) => `${commit}^{commit}\n`).join(""),
  });
  const lines = out.split("\n").slice(0, -1);
  if (lines.length !== wanted.length) return;
  for (const [index, commit] of wanted.entries()) {
    const key = gitObjectReadKey(repo, commit)!;
    const line = lines[index]!;
    if (/^[0-9a-f]+ commit \d+$/.test(line)) memo.commits.add(key);
    else if (line === `${commit}^{commit} missing`) {
      memo.missingCommits.add(key);
    }
  }
}

interface CanonicalMode {
  mode: string;
  type: string;
}

/** `ls-tree` prints the canonical mode, and an old tree can hold another. */
function canonicalMode(raw: string): CanonicalMode {
  const mode = Number.parseInt(raw, 8);
  switch (mode & 0o170000) {
    case 0o100000:
      return { mode: mode & 0o100 ? "100755" : "100644", type: "blob" };
    case 0o120000:
      return { mode: "120000", type: "blob" };
    case 0o040000:
      return { mode: "040000", type: "tree" };
    default:
      return { mode: "160000", type: "commit" };
  }
}

export function parseTreeObject(
  bytes: Buffer,
  idBytes: number,
): GitTreeObjectEntry[] {
  const entries: GitTreeObjectEntry[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(0x20, offset);
    const nul = space === -1 ? -1 : bytes.indexOf(0, space);
    const end = nul + 1 + idBytes;
    if (nul === -1 || end > bytes.length) {
      throw new Error("truncated git tree object");
    }
    entries.push({
      ...canonicalMode(bytes.toString("latin1", offset, space)),
      object: bytes.toString("hex", nul + 1, end),
      name: bytes.toString("utf-8", space + 1, nul),
    });
    offset = end;
  }
  return entries;
}

interface ReadTree {
  id: string;
  entries: GitTreeObjectEntry[];
}

/** The answers are in the order of `names`. A missing object gives null. */
async function readTreeObjects(
  repo: string,
  names: readonly string[],
): Promise<Array<ReadTree | null>> {
  const out: Array<ReadTree | null> = [];
  for (let start = 0; start < names.length; start += TREES_PER_PROCESS) {
    const chunk = names.slice(start, start + TREES_PER_PROCESS);
    const stdout = await sourceReadBuffer(repo, ["cat-file", "--batch"], {
      stdin: chunk.map((name) => `${name}\n`).join(""),
    });
    let offset = 0;
    for (const name of chunk) {
      const newline = stdout.indexOf(0x0a, offset);
      if (newline === -1) throw new Error(`no git answer for ${name}`);
      const header = stdout.toString("utf-8", offset, newline);
      offset = newline + 1;
      const match = /^([0-9a-f]+) (\S+) (\d+)$/.exec(header);
      if (!match) {
        out.push(null);
        continue;
      }
      const id = match[1]!;
      const end = offset + Number(match[3]);
      if (end > stdout.length) throw new Error(`truncated answer for ${name}`);
      out.push(
        match[2] === "tree"
          ? {
              id,
              entries: parseTreeObject(
                stdout.subarray(offset, end),
                id.length / 2,
              ),
            }
          : null,
      );
      offset = end + 1;
    }
  }
  return out;
}

export function treeEntryCount(
  trees: ReadonlyMap<string, readonly GitTreeObjectEntry[]>,
): number {
  let count = 0;
  for (const entries of trees.values()) count += entries.length;
  return count;
}

type TreeLookup = (id: string) => GitTreeObjectEntry[] | undefined;

/**
 * Runs `visit` until every tree it looks up is in the memo. Each round reads
 * one more level of every commit in one process. A tree that several commits
 * share is read once.
 */
async function loadTrees(
  repo: string,
  commits: readonly string[],
  memo: GitReadMemo,
  visit: (lookup: TreeLookup) => void,
): Promise<void> {
  const roots = commits.filter(
    (commit) => !memo.rootTrees.has(gitObjectReadKey(repo, commit)!),
  );
  const keep = (tree: ReadTree | null): void => {
    const key = tree === null ? undefined : gitObjectReadKey(repo, tree.id);
    if (tree !== null && key !== undefined) {
      memo.treeObjects.set(key, tree.entries);
    }
  };
  const rootReads = await readTreeObjects(
    repo,
    roots.map((commit) => `${commit}^{tree}`),
  );
  for (const [index, tree] of rootReads.entries()) {
    keep(tree);
    if (tree !== null) {
      memo.rootTrees.set(gitObjectReadKey(repo, roots[index]!)!, tree.id);
    }
  }
  const asked = new Set<string>();
  for (;;) {
    const missing = new Set<string>();
    visit((id) => {
      const found = memo.treeObjects.get(gitObjectReadKey(repo, id) ?? "");
      if (found === undefined && !asked.has(id)) missing.add(id);
      return found;
    });
    if (missing.size === 0) return;
    if (treeEntryCount(memo.treeObjects) > TREE_ENTRY_LIMIT) return;
    for (const id of missing) asked.add(id);
    for (const tree of await readTreeObjects(repo, [...missing])) keep(tree);
  }
}

/** The wanted paths by folder name, so one entry costs one lookup. */
interface WantedPaths {
  whole: boolean;
  below: Map<string, WantedPaths>;
}

function wantedPaths(roots: readonly string[]): WantedPaths {
  const top: WantedPaths = { whole: false, below: new Map() };
  for (const root of roots) {
    let at = top;
    for (const name of root.split("/")) {
      let next = at.below.get(name);
      if (next === undefined) {
        next = { whole: false, below: new Map() };
        at.below.set(name, next);
      }
      at = next;
    }
    at.whole = true;
  }
  return top;
}

/**
 * Lists what `ls-tree -r -t` prints for the literal paths in `wanted`, in the
 * same order. Returns false when a tree is not loaded. It still visits the
 * other trees, so that one round finds every missing id.
 */
function listWanted(
  treeId: string,
  prefix: string,
  wanted: WantedPaths,
  lookup: TreeLookup,
  out: GitTreeEntry[],
): boolean {
  const entries = lookup(treeId);
  if (entries === undefined) return false;
  let complete = true;
  for (const { name, mode, type, object } of entries) {
    // Below a wanted path, everything is wanted.
    const inner = wanted.whole ? wanted : wanted.below.get(name);
    if (inner === undefined || (!inner.whole && type !== "tree")) continue;
    const path = `${prefix}${name}`;
    out.push({ mode, type, object, path });
    if (
      type === "tree" &&
      !listWanted(object, `${path}/`, inner, lookup, out)
    ) {
      complete = false;
    }
  }
  return complete;
}

/** Fills the listing of every commit that `registerBatchReads` registered. */
export async function prefetchTrees(
  repo: string,
  commits: Iterable<string>,
  memo: GitReadMemo,
): Promise<void> {
  const wanted = fullIds(commits).filter((commit) => {
    const key = batchKey(repo, commit)!;
    return (
      memo.batchPaths.has(key) &&
      !memo.batchTrees.has(key) &&
      !memo.missingCommits.has(gitObjectReadKey(repo, commit)!)
    );
  });
  if (wanted.length < 2) return;
  const done = new Set<string>();
  const wantedByCommit = new Map(
    wanted.map((commit) => [
      commit,
      wantedPaths(memo.batchPaths.get(batchKey(repo, commit)!)!),
    ]),
  );
  await loadTrees(repo, wanted, memo, (lookup) => {
    for (const [commit, paths] of wantedByCommit) {
      if (done.has(commit)) continue;
      const root = memo.rootTrees.get(gitObjectReadKey(repo, commit)!);
      if (root === undefined) continue;
      const key = batchKey(repo, commit)!;
      const entries: GitTreeEntry[] = [];
      if (listWanted(root, "", paths, lookup, entries)) {
        memo.batchTrees.set(key, entries);
        done.add(commit);
      }
    }
  });
}

/**
 * Names every `.gitattributes` entry that Git reads for `path`: one for each
 * folder from the root to the file. Two commits with an equal signature for a
 * path give that path equal attributes. Returns undefined when a tree is not
 * loaded.
 */
function attributeSignature(
  root: string | undefined,
  path: string,
  lookup: TreeLookup,
): string | undefined {
  if (root === undefined) return undefined;
  const found: string[] = [];
  let tree: string = root;
  const segments = path.split("/");
  for (let depth = 0; depth < segments.length; depth += 1) {
    const entries = lookup(tree);
    if (entries === undefined) return undefined;
    const file = entries.find((entry) => entry.name === ATTRIBUTES_FILE);
    if (file) found.push(`${depth} ${file.mode} ${file.object}`);
    const next = entries.find((entry) => entry.name === segments[depth]);
    if (next === undefined || next.type !== "tree") break;
    tree = next.object;
  }
  return found.join("\n");
}

/**
 * Fills the `filter` answer for every file in the batched listings. Git reads
 * attributes only from the `.gitattributes` files on the way to a path, because
 * `runCheckAttr` disables every other source. So a path with none of them is
 * unspecified, and paths with equal files can share one commit's query.
 */
export async function prefetchFilterAttributes(
  repo: string,
  commits: Iterable<string>,
  memo: GitReadMemo,
  observeObjectsDir: () => Promise<string>,
): Promise<void> {
  const attributes = ["filter"];
  const answersAt = (commit: string): Map<string, CheckAttrResult[]> => {
    const key = gitObjectReadKey(repo, commit, ["check-attr", ...attributes])!;
    const known = memo.attributesByPath.get(key) ?? new Map();
    memo.attributesByPath.set(key, known);
    return known;
  };
  const rootOf = (commit: string): string | undefined =>
    memo.rootTrees.get(gitObjectReadKey(repo, commit)!);
  const lookup: TreeLookup = (id) =>
    memo.treeObjects.get(gitObjectReadKey(repo, id) ?? "");

  interface Member {
    commit: string;
    path: string;
    signature: string;
  }
  const members: Member[] = [];
  const asker = new Map<string, string>();
  for (const commit of fullIds(commits)) {
    const listing = memo.batchTrees.get(batchKey(repo, commit)!);
    if (listing === undefined) continue;
    const known = answersAt(commit);
    for (const { type, path } of listing) {
      // A name that is not UTF-8 decodes to U+FFFD, so it cannot be looked up.
      if (
        type !== "blob" ||
        known.has(path) ||
        !isNormalRelPath(path) ||
        path.includes("\ufffd")
      ) {
        continue;
      }
      const signature = attributeSignature(rootOf(commit), path, lookup);
      if (signature === undefined) continue;
      if (signature === "") {
        known.set(path, [{ path, attribute: "filter", value: "unspecified" }]);
        continue;
      }
      if (!asker.has(signature)) asker.set(signature, commit);
      members.push({ commit, path, signature });
    }
  }
  if (members.length === 0) return;

  // The asking commit can hold another `.gitattributes` below the shared ones,
  // so its own signature for the path must be equal too.
  await loadTrees(repo, [], memo, (find) => {
    for (const { path, signature } of members) {
      attributeSignature(rootOf(asker.get(signature)!), path, find);
    }
  });
  const queries = new Map<string, Member[]>();
  for (const member of members) {
    const shared = asker.get(member.signature)!;
    const commit =
      attributeSignature(rootOf(shared), member.path, lookup) ===
      member.signature
        ? shared
        : member.commit;
    const query = queries.get(commit) ?? [];
    query.push(member);
    queries.set(commit, query);
  }
  for (const [commit, asked] of queries) {
    const results = await runCheckAttr(
      repo,
      commit,
      [...new Set(asked.map((member) => member.path))],
      attributes,
      observeObjectsDir,
    );
    const byPath = new Map(results.map((result) => [result.path, result]));
    for (const member of asked) {
      const result = byPath.get(member.path);
      if (result?.attribute === "filter") {
        answersAt(member.commit).set(member.path, [{ ...result }]);
      }
    }
  }
}
