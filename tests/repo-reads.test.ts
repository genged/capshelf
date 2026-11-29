import { $ } from "bun";
import { expect, spyOn, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as git from "../src/git";
import { GitReadCache, OncePerKey, RepoReads } from "../src/repo-reads";
import { commitAll, tempDir, tempRepo } from "./cli-fixtures";

test("one observation shares a read, and a new one reads again", async () => {
  const repo = await tempRepo("capshelf-reads-");
  await writeFile(join(repo, "x"), "1");
  await commitAll(repo, "one");
  const first = await git.headSha(repo);
  const cache = new GitReadCache();
  const reads = new RepoReads(cache);
  const head = spyOn(git, "headSha");
  try {
    expect(await Promise.all([reads.head(repo), reads.head(repo)])).toEqual([
      first,
      first,
    ]);
    expect(head).toHaveBeenCalledTimes(1);
  } finally {
    head.mockRestore();
  }
  expect(await reads.isRepoClean(repo)).toBe(true);
  await writeFile(join(repo, "x"), "2");
  expect(await reads.isRepoClean(repo)).toBe(true);
  expect(await new RepoReads(cache).isRepoClean(repo)).toBe(false);
  await commitAll(repo, "two");
  expect(await reads.head(repo)).toBe(first);
  expect(await new RepoReads(cache).head(repo)).toBe(await git.headSha(repo));
});

test("a failed read is not kept", async () => {
  const reads = new OncePerKey<string>();
  let calls = 0;
  const read = async (): Promise<string> => {
    calls += 1;
    if (calls === 1) throw new Error("first");
    return "second";
  };
  await expect(reads.get("key", read)).rejects.toThrow("first");
  expect(await reads.get("key", read)).toBe("second");
  expect(await reads.get("key", read)).toBe("second");
  expect(calls).toBe(2);
});

test("the cache keeps no commit and no blob, so a deleted object is noticed", async () => {
  const repo = await tempRepo("capshelf-reads-gone-");
  await writeFile(join(repo, "x"), "content");
  await commitAll(repo, "one");
  const commit = await git.headSha(repo);
  const blob = (await $`git -C ${repo} rev-parse HEAD:x`.text()).trim();
  const cache = new GitReadCache();
  const before = await new RepoReads(cache).memo(repo);
  expect(await git.commitExists(repo, commit, before)).toBe(true);
  await git.catFileBlobs(repo, [blob], before);

  const after = await new RepoReads(cache).memo(repo);
  for (const id of [commit, blob]) {
    await rm(join(repo, ".git", "objects", id.slice(0, 2), id.slice(2)));
  }
  expect(await git.commitExists(repo, commit, after)).toBe(false);
  await expect(git.catFileBlobs(repo, [blob], after)).rejects.toThrow(blob);
});

test("a commit walk is dropped when the shallow boundary moves", async () => {
  const origin = await tempRepo("capshelf-reads-origin-");
  await writeFile(join(origin, "x"), "x");
  await commitAll(origin, "adds x");
  const added = await git.headSha(origin);
  await writeFile(join(origin, "y"), "y");
  await commitAll(origin, "adds y");
  const clone = join(await tempDir("capshelf-reads-shallow-"), "clone");
  await $`git clone -q --depth 1 file://${origin} ${clone}`.quiet();
  const head = await git.headSha(clone);

  const cache = new GitReadCache();
  const walk = async (): Promise<string> =>
    await git.lastTouchingCommit(clone, "x", {
      head,
      memo: await new RepoReads(cache).memo(clone),
    });
  expect(await walk()).toBe(head);
  const log = spyOn(git, "sourceRead");
  try {
    expect(await walk()).toBe(head);
    expect(log.mock.calls.some((call) => call[1][0] === "log")).toBe(false);
  } finally {
    log.mockRestore();
  }
  await $`git -C ${clone} fetch -q --unshallow`.quiet();
  expect(await walk()).toBe(added);
});

test("prefetches for one repository run one at a time, and a failure does not block the next", async () => {
  const cache = new GitReadCache();
  const order: string[] = [];
  const task =
    (name: string, fails = false) =>
    async (): Promise<void> => {
      order.push(`start ${name}`);
      await Bun.sleep(5);
      order.push(`end ${name}`);
      if (fails) throw new Error(name);
    };
  const results = await Promise.allSettled([
    new RepoReads(cache).prefetch("repo", task("a", true)),
    new RepoReads(cache).prefetch("repo", task("b")),
  ]);
  expect(results.map((result) => result.status)).toEqual([
    "rejected",
    "fulfilled",
  ]);
  expect(order).toEqual(["start a", "end a", "start b", "end b"]);
});
