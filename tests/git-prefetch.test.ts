import { $ } from "bun";
import { expect, spyOn, test } from "bun:test";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as git from "../src/git";
import * as gitMeasure from "../src/git-measure";
import {
  prefetchCommits,
  prefetchFilterAttributes,
  prefetchTrees,
} from "../src/git-prefetch";
import { GitReadMemo } from "../src/git-read-memo";
import { gitTreeSource } from "../src/item-source";
import {
  currentSourceCommit,
  itemTreeEntriesAtCommit,
  readSourceCommits,
} from "../src/pin";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  commitAll,
  tempRepo,
} from "./cli-fixtures";

const FOLDERS = ["", "a", "a/sub", "a/sub/deep", "a-", "ab", "a b", "café"];
const ATTRIBUTES = [
  "*.md filter=one\n",
  "sub/** filter=two\n",
  "x.md -filter\n",
  "[attr]secret filter=macro\n*.txt secret\n",
  "* text=auto\n",
  "*.md !filter\n",
];
const ROOTS = [
  ...FOLDERS.filter((folder) => folder !== ""),
  "x.md",
  "a/x.md",
  "a/module",
  "a/module/inside",
  "x.md/below",
  "ab/link",
  "missing/deep",
];

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

function pick<T>(next: () => number, values: readonly T[]): T {
  return values[Math.floor(next() * values.length)]!;
}

async function randomHistory(
  next: () => number,
  commits: number,
): Promise<{ repo: string; commits: string[] }> {
  const repo = await tempRepo("capshelf-prefetch-");
  for (const folder of FOLDERS) {
    await mkdir(join(repo, folder), { recursive: true });
    await writeFile(join(repo, folder, "x.md"), `${folder}\n`);
    await writeFile(join(repo, folder, "y.txt"), `${folder}\n`);
  }
  await chmod(join(repo, "a", "y.txt"), 0o755);
  await symlink("x.md", join(repo, "ab", "link"));
  await commitAll(repo, "base");
  const head = await git.headSha(repo);
  await $`git -C ${repo} update-index --add --cacheinfo 160000,${head},a/module`.quiet();
  await $`git -C ${repo} commit -qm gitlink`.quiet();
  const ids = [head, await git.headSha(repo)];
  while (ids.length < commits) {
    const folder = pick(next, FOLDERS);
    const file = join(repo, folder, ".gitattributes");
    if (next() < 0.3) await rm(file, { force: true });
    else await writeFile(file, pick(next, ATTRIBUTES));
    await writeFile(join(repo, pick(next, FOLDERS), "x.md"), `${next()}\n`);
    await $`git -C ${repo} add -A -- ${FOLDERS.filter((name) => name !== "").concat("x.md")}`.quiet();
    await $`git -C ${repo} add -A -- :/.gitattributes`.quiet().nothrow();
    await $`git -C ${repo} commit -qm change --allow-empty`.quiet();
    ids.push(await git.headSha(repo));
  }
  return { repo, commits: ids };
}

function processes(
  reads: ReturnType<typeof spyOn<typeof gitMeasure, "recordGitRead">>,
): string[] {
  return reads.mock.calls.filter((call) => call[4]).map((call) => call[0]);
}

test(
  "batched listings and filter answers match Git at every commit",
  async () => {
    const next = random(11);
    const { repo, commits } = await randomHistory(next, 16);
    for (let round = 0; round < 12; round += 1) {
      const memo = new GitReadMemo();
      const rootsByCommit = new Map<string, string[]>();
      for (const commit of commits) {
        const roots = Array.from({ length: 1 + Math.floor(next() * 3) }, () =>
          pick(next, ROOTS),
        );
        rootsByCommit.set(commit, [...new Set(roots)]);
        git.registerBatchReads(
          memo,
          repo,
          commit,
          roots.map(git.literalPathspec),
        );
      }
      await prefetchTrees(repo, commits, memo);
      await prefetchFilterAttributes(repo, commits, memo, () =>
        git.repositoryObjectsDirectory(repo),
      );
      for (const [commit, roots] of rootsByCommit) {
        const pathspecs = roots.map(git.literalPathspec);
        const direct = await git.lsTreeEntriesForPathspecs(
          repo,
          commit,
          pathspecs,
          { includeTrees: true },
        );
        const key = git.batchKey(repo, commit)!;
        expect({ commit, roots, entries: memo.batchTrees.get(key) }).toEqual({
          commit,
          roots,
          entries: direct,
        });
        const files = direct
          .filter((entry) => entry.type === "blob")
          .map((entry) => entry.path);
        const expected = await git.checkAttrAtCommit(repo, commit, files, [
          "filter",
        ]);
        const reads = spyOn(gitMeasure, "recordGitRead");
        try {
          const answers = await git.checkAttrAtCommit(
            repo,
            commit,
            files,
            ["filter"],
            undefined,
            memo,
          );
          expect({ commit, roots, answers }).toEqual({
            commit,
            roots,
            answers: expected,
          });
          expect(processes(reads)).toEqual([]);
        } finally {
          reads.mockRestore();
        }
      }
    }
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS * 4,
);

// Both commits have the same root file, so one could ask for the other. But the
// first one also has a nested file that changes the answer.
test("a commit with another nested attributes file does not answer for a path", async () => {
  const repo = await tempRepo("capshelf-prefetch-nested-");
  for (const name of ["one", "two"]) {
    await mkdir(join(repo, name), { recursive: true });
    await writeFile(join(repo, name, "x.md"), name);
  }
  await writeFile(join(repo, ".gitattributes"), "*.md filter=outer\n");
  const nested = join(repo, "two", ".gitattributes");
  await writeFile(nested, "*.md filter=inner\n");
  await commitAll(repo, "nested");
  const first = await git.headSha(repo);
  await rm(nested);
  await commitAll(repo, "no nested");
  const second = await git.headSha(repo);

  const memo = new GitReadMemo();
  git.registerBatchReads(memo, repo, first, [git.literalPathspec("one")]);
  git.registerBatchReads(memo, repo, second, [git.literalPathspec("two")]);
  await prefetchTrees(repo, [first, second], memo);
  await prefetchFilterAttributes(repo, [first, second], memo, () =>
    git.repositoryObjectsDirectory(repo),
  );
  const answer = await git.checkAttrAtCommit(
    repo,
    second,
    ["two/x.md"],
    ["filter"],
    undefined,
    memo,
  );
  expect(answer.map((result) => result.value)).toEqual(["outer"]);
});

test("the process count does not follow the commit count", async () => {
  const counts: number[] = [];
  for (const size of [4, 14]) {
    const repo = await tempRepo("capshelf-prefetch-count-");
    await writeFile(join(repo, ".gitattributes"), "* text=auto\n");
    const commits: string[] = [];
    for (let index = 0; index < size; index += 1) {
      const file = join(repo, "skills", `s${index}`, "SKILL.md");
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, `${index}\n`);
      await commitAll(repo, `${index}`);
      commits.push(await git.headSha(repo));
    }
    const memo = new GitReadMemo();
    for (const [index, commit] of commits.entries()) {
      git.registerBatchReads(memo, repo, commit, [
        git.literalPathspec(`skills/s${index}`),
      ]);
    }
    const reads = spyOn(gitMeasure, "recordGitRead");
    try {
      await prefetchCommits(repo, commits, memo);
      await prefetchTrees(repo, commits, memo);
      await prefetchFilterAttributes(repo, commits, memo, () =>
        git.repositoryObjectsDirectory(repo),
      );
      counts.push(processes(reads).length);
    } finally {
      reads.mockRestore();
    }
  }
  expect(counts[1]).toBe(counts[0]!);
});

test("a listing prints the canonical mode of an old tree entry", async () => {
  const repo = await tempRepo("capshelf-prefetch-mode-");
  await writeFile(join(repo, "x"), "x");
  await commitAll(repo, "base");
  const base = await git.headSha(repo);
  const blob = (await $`git -C ${repo} rev-parse HEAD:x`.text()).trim();
  const raw = Buffer.concat([
    Buffer.from("100664 x\0"),
    Buffer.from(blob, "hex"),
  ]);
  const tree = (
    await $`git -C ${repo} hash-object -t tree -w --literally --stdin < ${raw}`.text()
  ).trim();
  const odd = (
    await $`git -C ${repo} commit-tree ${tree} -m odd`.text()
  ).trim();
  const memo = new GitReadMemo();
  for (const commit of [base, odd]) {
    git.registerBatchReads(memo, repo, commit, [git.literalPathspec("x")]);
  }
  await prefetchTrees(repo, [base, odd], memo);
  expect(memo.batchTrees.get(git.batchKey(repo, odd)!)).toEqual(
    await git.lsTreeEntriesForPathspecs(repo, odd, [git.literalPathspec("x")]),
  );
});

test("the batched commit probe agrees with commitExists", async () => {
  const repo = await tempRepo("capshelf-prefetch-commits-");
  await writeFile(join(repo, "x"), "x");
  await commitAll(repo, "base");
  await $`git -C ${repo} -c user.name=t -c user.email=t@example.invalid tag -a v1 -m v1`.quiet();
  const ids = (
    await $`git -C ${repo} rev-parse HEAD HEAD^{tree} HEAD:x v1`.text()
  )
    .trim()
    .split("\n");
  ids.push("deadbeef".repeat(5));
  const memo = new GitReadMemo();
  await prefetchCommits(repo, ids, memo);
  const direct: boolean[] = [];
  for (const id of ids) direct.push(await git.commitExists(repo, id));
  expect(direct).toEqual([true, false, false, true, false]);
  const batched: boolean[] = [];
  for (const id of ids) batched.push(await git.commitExists(repo, id, memo));
  expect(batched).toEqual(direct);
});

test(
  "readSourceCommits matches one log per item when the history has a merge",
  async () => {
    const repo = await tempRepo("capshelf-prefetch-merge-");
    const items = ["one", "two", "three"].map((name) => ({
      kind: "skills" as const,
      name,
    }));
    const edit = async (name: string, text: string): Promise<void> => {
      await mkdir(join(repo, "skills", name), { recursive: true });
      await writeFile(join(repo, "skills", name, "SKILL.md"), text);
      await commitAll(repo, `${name} ${text}`);
    };
    for (const { name } of items) await edit(name, "first");
    const main = (await git.currentBranch(repo))!;
    await $`git -C ${repo} checkout -qb side`.quiet();
    await edit("one", "side");
    await $`git -C ${repo} checkout -q ${main}`.quiet();
    await edit("two", "main");
    await $`git -C ${repo} merge -q --no-ff -m merge side`.quiet();
    const head = await git.headSha(repo);
    const found = await readSourceCommits(repo, head, items, new GitReadMemo());
    const expected = new Map<string, string>();
    for (const { kind, name } of items) {
      expected.set(
        `${kind}/${name}`,
        await currentSourceCommit(repo, kind, name),
      );
    }
    expect([...found].sort()).toEqual([...expected].sort());
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

test("a tree entry that climbs out of its item is never an item file", async () => {
  const repo = await tempRepo("capshelf-prefetch-climb-");
  await writeFile(join(repo, "f"), "f");
  await commitAll(repo, "base");
  const blob = (await $`git -C ${repo} rev-parse HEAD:f`.text()).trim();
  const tree = async (mode: string, name: string, id: string) => {
    const raw = Buffer.concat([
      Buffer.from(`${mode} ${name}\0`),
      Buffer.from(id, "hex"),
    ]);
    return (
      await $`git -C ${repo} hash-object -t tree -w --literally --stdin < ${raw}`.text()
    ).trim();
  };
  let id = await tree("100644", "y", blob);
  for (const name of ["..", "..", "sub", "x", "skills"]) {
    id = await tree("40000", name, id);
  }
  const commit = (
    await $`git -C ${repo} commit-tree ${id} -m climb`.text()
  ).trim();
  const source = gitTreeSource({ repo, kind: "skills", name: "x", commit });
  const listed = await git.lsTreeEntriesForPathspecs(repo, commit, [
    git.literalPathspec("skills/x"),
  ]);
  expect(listed.map((entry) => entry.path)).toEqual(["skills/x/sub/../../y"]);
  expect(await itemTreeEntriesAtCommit(source, "skills")).toEqual([]);
});
