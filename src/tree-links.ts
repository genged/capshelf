/**
 * Resolves the links of a remote tree to regular files. It reads only the
 * committed entries and the link blobs, never a filesystem path, so a link
 * cannot reach a file outside the pinned item.
 */
import {
  UnsupportedGitEntryError,
  assertRegularBlobEntries,
  catFileBlobs,
} from "./git";
import type { GitTreeEntry } from "./git";
import type { GitReadMemo } from "./git-read-memo";
import type { GitTreeSource } from "./item-source";

const MAX_LINK_HOPS = 40;
/** Each nested directory link makes the output paths longer. */
const MAX_LINK_DEPTH = 40;
/** Counts copied files and followed links. A few links can name millions. */
const MAX_LINK_STEPS = 10_000;
/** A target such as `a/../a/../…` costs time and names one short path. */
const MAX_TARGET_BYTES = 4096;
const MAX_WALKED_SEGMENTS = 1_000_000;
/** Leaves room for the install path under the macOS limit of 1024. */
const MAX_LINKED_PATH = 512;

function isLink(entry: GitTreeEntry): boolean {
  return entry.type === "blob" && entry.mode === "120000";
}

function linkError(link: string, reason: string): UnsupportedGitEntryError {
  return new UnsupportedGitEntryError(
    `unsupported Git entry: ${link} is a symlink that ${reason}`,
  );
}

/**
 * The one link and file-type rule for every reader of an item tree. Readers
 * that differ would report false drift.
 */
export async function regularTreeEntries(
  source: GitTreeSource,
  committed: readonly GitTreeEntry[],
  memo?: GitReadMemo,
): Promise<GitTreeEntry[]> {
  const entries =
    source.resolveLinks === true && committed.some(isLink)
      ? await new LinkResolver(source.itemRoot, committed).resolve(
          source.repo,
          memo,
        )
      : [...committed];
  assertRegularBlobEntries(entries, source.itemRoot);
  return entries;
}

class LinkResolver {
  private readonly itemRoot: string;
  private readonly rootDepth: number;
  private readonly byPath: ReadonlyMap<string, GitTreeEntry>;
  private readonly sorted: readonly GitTreeEntry[];
  private readonly directories = new Set<string>([""]);
  private readonly resolved = new Map<string, string>();
  private readonly out: GitTreeEntry[];
  private targets: ReadonlyMap<string, Buffer> = new Map();
  private steps = 0;
  private walked = 0;

  constructor(itemRoot: string, entries: readonly GitTreeEntry[]) {
    this.itemRoot = itemRoot;
    this.rootDepth = itemRoot === "." ? 0 : itemRoot.split("/").length;
    this.byPath = new Map(entries.map((entry) => [entry.path, entry]));
    this.sorted = [...entries].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
    this.out = entries.filter((entry) => !isLink(entry));
    for (const { path } of entries) {
      let slash = path.lastIndexOf("/");
      while (slash !== -1) {
        const directory = path.slice(0, slash);
        if (this.directories.has(directory)) break;
        this.directories.add(directory);
        slash = directory.lastIndexOf("/");
      }
    }
  }

  async resolve(repo: string, memo?: GitReadMemo): Promise<GitTreeEntry[]> {
    const links = this.sorted.filter(isLink);
    this.targets = await catFileBlobs(
      repo,
      links.map((link) => link.object),
      memo,
    );
    for (const link of links) this.expand(link, link.path, []);
    return this.out;
  }

  /** A link to a directory becomes a copy of that directory. */
  private expand(
    link: GitTreeEntry,
    outputPath: string,
    active: readonly string[],
  ): void {
    this.countStep();
    const target = this.targetOf(link);
    const file = this.byPath.get(target);
    if (file !== undefined) {
      this.emit(link, file, outputPath);
      return;
    }
    if (active.includes(target)) throw linkError(link.path, "loops");
    if (active.length >= MAX_LINK_DEPTH) {
      throw linkError(link.path, "nests too deep");
    }
    const prefix = target === "" ? "" : `${target}/`;
    for (let index = this.firstAtOrAfter(prefix); ; index += 1) {
      const child = this.sorted[index];
      if (child === undefined || !child.path.startsWith(prefix)) return;
      const childPath = `${outputPath}/${child.path.slice(prefix.length)}`;
      if (isLink(child)) this.expand(child, childPath, [...active, target]);
      else this.emit(link, child, childPath);
    }
  }

  /** A submodule stays as it is, so the regular-file check refuses it. */
  private emit(link: GitTreeEntry, entry: GitTreeEntry, path: string): void {
    this.countStep();
    if (path.length > MAX_LINKED_PATH) {
      throw linkError(link.path, "makes a path that is too long");
    }
    this.out.push({ ...entry, path });
  }

  private countStep(): void {
    this.steps += 1;
    if (this.steps > MAX_LINK_STEPS) {
      throw new UnsupportedGitEntryError(
        `unsupported Git entry: the symlinks in ${this.itemRoot} add too many files (limit ${MAX_LINK_STEPS})`,
      );
    }
  }

  private firstAtOrAfter(path: string): number {
    let low = 0;
    let high = this.sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.sorted[middle]!.path < path) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  private targetOf(link: GitTreeEntry): string {
    const known = this.resolved.get(link.path);
    if (known !== undefined) return known;
    const target = this.walk(link);
    this.resolved.set(link.path, target);
    return target;
  }

  /**
   * Walks one segment at a time, because `..` after a directory link means the
   * parent of its target. `posix.normalize` would drop the link instead.
   * `pending` is a stack, so the next segment is the last one.
   */
  private walk(link: GitTreeEntry): string {
    const at: string[] = [];
    const pending = link.path.split("/").reverse();
    let hops = 0;
    for (
      let segment = pending.pop();
      segment !== undefined;
      segment = pending.pop()
    ) {
      this.walked += 1;
      if (this.walked > MAX_WALKED_SEGMENTS) {
        throw linkError(link.path, "needs too many steps to resolve");
      }
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (at.length <= this.rootDepth) {
          throw linkError(link.path, "points outside the item");
        }
        at.pop();
        continue;
      }
      at.push(segment);
      const path = at.join("/");
      if (this.directories.has(path)) continue;
      const entry = this.byPath.get(path);
      if (entry !== undefined && isLink(entry)) {
        hops += 1;
        if (hops > MAX_LINK_HOPS) throw linkError(link.path, "loops");
        at.pop();
        pending.push(...this.targetText(link, entry).split("/").reverse());
        continue;
      }
      // Only a directory can have a segment after it.
      if (entry === undefined || pending.length > 0) {
        throw linkError(link.path, "points to no file in the item");
      }
    }
    return at.join("/");
  }

  private targetText(link: GitTreeEntry, entry: GitTreeEntry): string {
    const bytes = this.targets.get(entry.object) ?? Buffer.alloc(0);
    if (bytes.byteLength > MAX_TARGET_BYTES) {
      throw linkError(link.path, "has a target that is too long");
    }
    const target = bytes.toString("utf8");
    if (target === "") {
      throw linkError(link.path, "points to no file in the item");
    }
    if (target.startsWith("/")) {
      throw linkError(link.path, "points outside the item");
    }
    return target;
  }
}
