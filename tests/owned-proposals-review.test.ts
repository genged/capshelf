import { $ } from "bun";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "./cli-fixtures";
import {
  itemLabel,
  proposalKey,
  proposalRef,
  reviewState,
  trailerLine,
} from "../src/owned-proposals";

const UPSTREAM = "https://github.com/example/shelf";
const BRANCH = "propose/skills-hello";
const SKILL = join("skills", "hello", "SKILL.md");

const savedPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = savedPath;
});

/** Puts a `gh` on PATH that prints `pulls` as the JSON of `gh pr list`. */
async function stubGh(pulls: unknown[]): Promise<void> {
  const bin = await tempDir("capshelf-gh-stub-");
  const payload = join(bin, "pulls.json");
  await writeFile(payload, JSON.stringify(pulls));
  await writeFile(join(bin, "gh"), `#!/bin/sh\ncat '${payload}'\n`, {
    mode: 0o755,
  });
  process.env.PATH = `${bin}:${savedPath}`;
}

async function commit(
  repo: string,
  text: string,
  message: string,
): Promise<string> {
  await writeFile(join(repo, SKILL), text);
  await $`git -C ${repo} add -A`.quiet();
  await $`git -C ${repo} -c user.name=t -c user.email=t@example.invalid commit -qm ${message}`.quiet();
  return (await $`git -C ${repo} rev-parse HEAD`.quiet().text()).trim();
}

/**
 * A clone whose `main` has v1, and a proposal branch with the commit that
 * this project sent. The remote-tracking ref of the branch is set by hand,
 * as a fetch would.
 */
async function sentProposal() {
  const clone = await tempDir("capshelf-review-clone-");
  const project = await tempDir("capshelf-review-project-");
  await $`git -C ${clone} init -q -b main`.quiet();
  await mkdir(join(clone, "skills", "hello"), { recursive: true });
  const main = await commit(clone, "v1\n", "add hello");
  const key = proposalKey(project, itemLabel("skills", "hello"));
  await $`git -C ${clone} switch -q -c ${BRANCH}`.quiet();
  const sent = await commit(clone, "v2\n", `v2\n\n${trailerLine(key)}`);
  await $`git -C ${clone} update-ref ${proposalRef(key, "pushed")} ${sent}`.quiet();
  await $`git -C ${clone} update-ref ${`refs/remotes/origin/${BRANCH}`} ${sent}`.quiet();
  return { clone, project, main, sent };
}

async function review(clone: string, project: string) {
  return await reviewState({
    clone,
    upstream: UPSTREAM,
    project,
    kind: "skills",
    name: "hello",
  });
}

function pull(number: number, state: string, head: string) {
  return {
    number,
    state,
    url: `${UPSTREAM}/pull/${number}`,
    headRefOid: head,
  };
}

describe("review state of a sent proposal", () => {
  test("an open pull request that holds the sent commit", async () => {
    const { clone, project, sent } = await sentProposal();
    await $`git -C ${clone} switch -q main`.quiet();
    await stubGh([pull(42, "OPEN", sent)]);
    expect(await review(clone, project)).toEqual({
      pullRequest: { number: 42, state: "open", url: `${UPSTREAM}/pull/42` },
      merged: false,
      otherVersion: false,
    });
  });

  test("a squash merge is merged through the host's merged head", async () => {
    const { clone, project, sent } = await sentProposal();
    await $`git -C ${clone} switch -q main`.quiet();
    // The squash commit is new, so main does not contain the sent commit.
    await commit(clone, "v2\n", "v2 (#43)");
    await stubGh([pull(43, "MERGED", sent)]);
    const state = await review(clone, project);
    expect(state?.merged).toBe(true);
    expect(state?.pullRequest?.state).toBe("merged");
    expect(state?.otherVersion).toBe(false);
  });

  test("an older merged pull request on the branch is not this send", async () => {
    const { clone, project, main } = await sentProposal();
    await $`git -C ${clone} switch -q main`.quiet();
    await stubGh([pull(7, "MERGED", main)]);
    expect(await review(clone, project)).toEqual({
      merged: false,
      otherVersion: false,
    });
  });

  test("another person's commit on the branch is another version", async () => {
    const { clone, project, sent } = await sentProposal();
    const theirs = await commit(clone, "v2\nsuggestion\n", "suggestion");
    await $`git -C ${clone} update-ref ${`refs/remotes/origin/${BRANCH}`} ${theirs}`.quiet();
    await $`git -C ${clone} switch -q main`.quiet();
    await stubGh([pull(42, "OPEN", theirs)]);
    const state = await review(clone, project);
    expect(state?.otherVersion).toBe(true);
    expect(state?.pullRequest?.number).toBe(42);
    expect(sent).not.toBe(theirs);
  });

  test("for a host other than GitHub, the facts come from Git alone", async () => {
    const { clone, project } = await sentProposal();
    await $`git -C ${clone} switch -q main`.quiet();
    await $`git -C ${clone} -c user.name=t -c user.email=t@example.invalid merge -q --no-ff -m merge ${BRANCH}`.quiet();
    // A gh that answers would fail the test: capshelf must not ask it.
    await stubGh([pull(1, "CLOSED", "0".repeat(40))]);
    expect(
      await reviewState({
        clone,
        upstream: "https://git.example.org/shelf",
        project,
        kind: "skills",
        name: "hello",
      }),
    ).toEqual({ merged: true, otherVersion: false });
  });

  test("a project that sent nothing has no review state", async () => {
    const { clone } = await sentProposal();
    const other = await tempDir("capshelf-review-other-");
    await stubGh([]);
    expect(await review(clone, other)).toBeNull();
  });
});
