import { $, file } from "bun";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CLI_INTEGRATION_TEST_TIMEOUT_MS, tempDir } from "./cli-fixtures";
import { ownedClonePath } from "../src/owned-clone";
import { normalizeRemoteUrl } from "../src/git";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

interface Machine {
  env: Record<string, string | undefined>;
  run: (
    cwd: string,
    args: string[],
  ) => { exitCode: number; stdout: string; stderr: string };
}

/** One user on one machine: own HOME, XDG folders, and Git identity. */
async function machine(): Promise<Machine> {
  const home = await tempDir("capshelf-owned-home-");
  const env = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: join(home, "data"),
    XDG_CONFIG_HOME: join(home, "config"),
    CAPSHELF_HOME: undefined,
    CAPSHELF_NO_SELF_UPDATE: "1",
    GIT_AUTHOR_NAME: "capshelf",
    GIT_AUTHOR_EMAIL: "capshelf@example.invalid",
    GIT_COMMITTER_NAME: "capshelf",
    GIT_COMMITTER_EMAIL: "capshelf@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  return {
    env,
    run: (cwd, args) => {
      const result = Bun.spawnSync({
        cmd: [process.execPath, CLI, ...args],
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    },
  };
}

/** A bare "remote" with one skill on `main`, and a seed clone to act on it. */
async function remoteWithSkill(): Promise<{
  remote: string;
  url: string;
  seed: string;
}> {
  const root = await tempDir("capshelf-owned-remote-");
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  await $`git init -q --bare -b main ${remote}`.quiet();
  await $`git clone -q ${remote} ${seed}`.quiet();
  await $`git -C ${seed} config user.name seed`.quiet();
  await $`git -C ${seed} config user.email seed@example.invalid`.quiet();
  await mkdir(join(seed, "skills", "hello"), { recursive: true });
  await writeFile(
    join(seed, "skills", "hello", "SKILL.md"),
    "---\nname: hello\ndescription: d\n---\nv1\n",
  );
  await $`git -C ${seed} add -A`.quiet();
  await $`git -C ${seed} commit -qm ${"add hello"}`.quiet();
  await $`git -C ${seed} push -q origin main`.quiet();
  return { remote, url: pathToFileURL(remote).href, seed };
}

async function project(): Promise<string> {
  const dir = await tempDir("capshelf-owned-project-");
  await $`git -C ${dir} init -q`.quiet();
  return dir;
}

function skillPath(dir: string): string {
  return join(dir, ".agents", "skills", "hello", "SKILL.md");
}

async function lockText(dir: string): Promise<string> {
  return await readFile(join(dir, ".capshelf", "capshelf.lock.json"), "utf-8");
}

async function remoteBranches(remote: string): Promise<string[]> {
  const out = await $`git -C ${remote} branch --format=${"%(refname:short)"}`
    .quiet()
    .text();
  return out.split("\n").filter(Boolean);
}

/** Output a person reads in pr mode names no internal terms. */
function expectPlainWords(output: string): void {
  for (const term of ["proposed on", "lock", "default branch", "commit "]) {
    expect(output).not.toContain(term);
  }
}

/** A reviewer appends to a file on the proposal branch and pushes. */
async function reviewerCommit(
  r: { seed: string },
  path: string,
  text: string,
): Promise<void> {
  await $`git -C ${r.seed} fetch -q`.quiet();
  await $`git -C ${r.seed} checkout -q -B ${"propose/skills-hello"} origin/propose/skills-hello`.quiet();
  await appendFile(join(r.seed, ...path.split("/")), text);
  await $`git -C ${r.seed} add -A`.quiet();
  await $`git -C ${r.seed} commit -qm ${"suggestion"}`.quiet();
  await $`git -C ${r.seed} push -q origin propose/skills-hello`.quiet();
  await $`git -C ${r.seed} checkout -q main`.quiet();
}

async function setup(mode: "pr" | "direct") {
  const m = await machine();
  const r = await remoteWithSkill();
  const p = await project();
  const init = m.run(p, ["init", "--data", r.url, "--mode", mode, "--no-pick"]);
  expect(init.exitCode).toBe(0);
  expect(m.run(p, ["add", "hello"]).exitCode).toBe(0);
  return { m, r, p };
}

const MCP_CLAUDE = `${JSON.stringify({ mcpServers: { gh: { command: "gh-mcp" } } })}\n`;
const MCP_CODEX = '[mcp_servers.gh]\ncommand = "gh-mcp"\n';

async function setupMcp(mode: "pr" | "direct") {
  const m = await machine();
  const r = await remoteWithSkill();
  await mkdir(join(r.seed, "mcp", "gh"), { recursive: true });
  await writeFile(join(r.seed, "mcp", "gh", "claude.json"), MCP_CLAUDE);
  await $`git -C ${r.seed} add -- mcp/gh/claude.json`.quiet();
  await $`git -C ${r.seed} commit -qm ${"add gh"}`.quiet();
  await $`git -C ${r.seed} push -q origin main`.quiet();
  const p = await project();
  expect(
    m.run(p, ["init", "--data", r.url, "--mode", mode, "--no-pick"]).exitCode,
  ).toBe(0);
  expect(m.run(p, ["add", "hello"]).exitCode).toBe(0);
  const added = m.run(p, ["add", "mcp/gh"]);
  expect(added.exitCode).toBe(0);
  const upstream = normalizeRemoteUrl(r.url, { allowFileUrls: true })!;
  return { m, r, p, clone: ownedClonePath(upstream, m.env) };
}

async function cloneStatus(clone: string): Promise<string> {
  return (await $`git -C ${clone} status --short`.quiet().text()).trim();
}

describe("capshelf-owned data repo clone", () => {
  test(
    "init --new local creates a bare repo, the first commit, and direct mode",
    async () => {
      const m = await machine();
      const p = await project();
      const result = m.run(p, ["init", "--new", "local", "--no-pick"]);
      expect(result.exitCode).toBe(0);
      const bare = join(
        m.env.XDG_DATA_HOME!,
        "capshelf",
        "repos",
        "agent-config.git",
      );
      expect(existsSync(join(bare, "HEAD"))).toBe(true);
      const log = await $`git -C ${bare} log --oneline main`.quiet().text();
      expect(log).toContain("initialize shared agent config");
      const manifest = await file(join(p, ".capshelf", "capshelf.json")).json();
      expect(manifest.dataRepoUpstream).toStartWith("file:///");
      const config = await file(
        join(m.env.XDG_CONFIG_HOME!, "capshelf", "config.json"),
      ).json();
      expect(Object.values(config.promoteMode)).toEqual(["direct"]);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "--repo-dir puts the new bare repo where the user says",
    async () => {
      const m = await machine();
      const p = await project();
      const dir = join(await tempDir("capshelf-owned-dir-"), "shelf.git");
      const result = m.run(p, [
        "init",
        "--new",
        "local",
        "--repo-dir",
        dir,
        "--no-pick",
      ]);
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(dir, "HEAD"))).toBe(true);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "init --data on an empty remote needs consent to make the first commit",
    async () => {
      const m = await machine();
      const root = await tempDir("capshelf-owned-empty-");
      const remote = join(root, "empty.git");
      await $`git init -q --bare -b main ${remote}`.quiet();
      const url = pathToFileURL(remote).href;
      const refused = m.run(await project(), [
        "init",
        "--data",
        url,
        "--no-pick",
      ]);
      expect(refused.exitCode).toBe(3);
      expect(refused.stderr).toContain("the first commit needs consent");
      const allowed = m.run(await project(), [
        "init",
        "--data",
        url,
        "--yes",
        "--no-pick",
      ]);
      expect(allowed.exitCode).toBe(0);
      const log = await $`git -C ${remote} log --oneline main`.quiet().text();
      expect(log).toContain("initialize shared agent config");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a second machine needs only apply: it clones the upstream itself",
    async () => {
      const { r, p } = await setup("pr");
      const other = await machine();
      const copy = await project();
      await mkdir(join(copy, ".capshelf"), { recursive: true });
      for (const name of ["capshelf.json", "capshelf.lock.json"]) {
        await writeFile(
          join(copy, ".capshelf", name),
          await readFile(join(p, ".capshelf", name)),
        );
      }
      const applied = other.run(copy, ["apply"]);
      expect(applied.exitCode).toBe(0);
      expect(await readFile(skillPath(copy), "utf-8")).toContain("v1");
      const upstream = normalizeRemoteUrl(r.url, { allowFileUrls: true })!;
      expect(
        existsSync(join(ownedClonePath(upstream, other.env), ".git")),
      ).toBe(true);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "status fetches a pinned commit that a teammate pushed",
    async () => {
      const { m, p } = await setup("direct");
      const teammate = await machine();
      const theirs = await project();
      await mkdir(join(theirs, ".capshelf"), { recursive: true });
      for (const name of ["capshelf.json", "capshelf.lock.json"]) {
        await writeFile(
          join(theirs, ".capshelf", name),
          await readFile(join(p, ".capshelf", name)),
        );
      }
      expect(teammate.run(theirs, ["apply"]).exitCode).toBe(0);
      // The first user promotes directly, which moves their lock.
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      // A `git pull` of the project brings the new lock and the new files.
      await writeFile(
        join(theirs, ".capshelf", "capshelf.lock.json"),
        await lockText(p),
      );
      await writeFile(skillPath(theirs), await readFile(skillPath(p)));
      // The teammate's clone lacks the pinned commit until status fetches it.
      expect(teammate.run(theirs, ["status", "--strict"]).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "pr mode pushes a proposal branch and leaves the lock on main",
    async () => {
      const { m, r, p } = await setup("pr");
      const before = await lockText(p);
      await appendFile(skillPath(p), "v2\n");
      const promoted = m.run(p, ["promote", "hello", "-m", "v2", "--yes"]);
      expect(promoted.exitCode).toBe(0);
      expect(promoted.stdout).toContain(
        "your change to skills/hello is waiting for review",
      );
      expectPlainWords(promoted.stdout);
      expect(await lockText(p)).toBe(before);
      expect(await remoteBranches(r.remote)).toContain("propose/skills-hello");
      const status = m.run(p, ["status"]);
      expect(status.stdout).toContain("sent for review");

      // A second promote adds a commit to the same branch.
      await appendFile(skillPath(p), "v3\n");
      expect(m.run(p, ["promote", "hello", "-m", "v3", "--yes"]).exitCode).toBe(
        0,
      );
      const log =
        await $`git -C ${r.remote} log --format=%s propose/skills-hello`
          .quiet()
          .text();
      expect(log.split("\n").slice(0, 2)).toEqual(["v3", "v2"]);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "status --check-upstream fetches the clone and says merged after a merge on the host",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      await $`git -C ${r.seed} fetch -q`.quiet();
      await $`git -C ${r.seed} merge -q --no-ff -m ${"merge the proposal"} origin/propose/skills-hello`.quiet();
      await $`git -C ${r.seed} push -q origin main`.quiet();

      // Without a fetch, status cannot know about the merge.
      expect(m.run(p, ["status"]).stdout).toContain("sent for review");

      const status = m.run(p, ["status", "--check-upstream"]);
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain("fetching");
      expect(status.stdout).toContain("2 new commits");
      const line = status.stdout
        .split("\n")
        .find((entry) => entry.includes("skills/hello"));
      expect(line).toContain("merged — run: capshelf update skills/hello");
      expectPlainWords(line ?? "");

      const json = JSON.parse(
        m.run(p, ["status", "--check-upstream", "--json"]).stdout,
      );
      const row = json.items.find(
        (item: { name: string }) => item.name === "hello",
      );
      expect(row.proposal).toBe("merged");
      expect(row.review).toEqual({ merged: true, otherVersion: false });

      const before = await lockText(p);
      expect(m.run(p, ["update", "hello"]).exitCode).toBe(0);
      expect(await lockText(p)).not.toBe(before);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "status --check-upstream names another person's version on the review branch",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      await reviewerCommit(r, "skills/hello/SKILL.md", "suggestion\n");

      expect(m.run(p, ["status"]).stdout).not.toContain(
        "another person's version",
      );
      const status = m.run(p, ["status", "--check-upstream"]);
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain(
        "sent for review · the review branch has another person's version",
      );
      const json = JSON.parse(
        m.run(p, ["status", "--check-upstream", "--json"]).stdout,
      );
      const row = json.items.find(
        (item: { name: string }) => item.name === "hello",
      );
      expect(row.review).toEqual({ merged: false, otherVersion: true });
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a squash merge with a reviewer edit holds without gh, and --discard-local takes main",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      await $`git -C ${r.seed} fetch -q`.quiet();
      await $`git -C ${r.seed} merge -q --squash origin/propose/skills-hello`
        .quiet()
        .nothrow();
      await appendFile(
        join(r.seed, "skills", "hello", "SKILL.md"),
        "reviewer\n",
      );
      await $`git -C ${r.seed} commit -qam ${"hello (#1)"}`.quiet();
      await $`git -C ${r.seed} push -q origin main`.quiet();
      await $`git -C ${r.seed} push -q origin --delete propose/skills-hello`.quiet();

      // Without gh nothing proves the squash merge, so update asks.
      const held = m.run(p, ["update", "hello"]);
      expect(held.exitCode).toBe(3);
      expect(await readFile(skillPath(p), "utf-8")).not.toContain("reviewer");
      const updated = m.run(p, ["update", "hello", "--discard-local", "--yes"]);
      expect(updated.exitCode).toBe(0);
      const text = await readFile(skillPath(p), "utf-8");
      expect(text).toContain("v2\nreviewer\n");
      const upstream = normalizeRemoteUrl(r.url, { allowFileUrls: true })!;
      const clone = ownedClonePath(upstream, m.env);
      const branches = await $`git -C ${clone} branch --list ${"propose/*"}`
        .quiet()
        .text();
      expect(branches.trim()).toBe("");
      expect(m.run(p, ["status", "--strict"]).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "revert after a rejected proposal restores main and deletes no branch",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      expect(m.run(p, ["revert", "hello", "--yes"]).exitCode).toBe(0);
      expect(await readFile(skillPath(p), "utf-8")).not.toContain("v2");
      const upstream = normalizeRemoteUrl(r.url, { allowFileUrls: true })!;
      const clone = ownedClonePath(upstream, m.env);
      const branches = await $`git -C ${clone} branch --list ${"propose/*"}`
        .quiet()
        .text();
      expect(branches.trim()).toBe("");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "--send-mine replaces a reviewer's version, and keeps their commit in history",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      await reviewerCommit(r, "skills/hello/SKILL.md", "suggestion\n");
      const suggestion = (
        await $`git -C ${r.seed} rev-parse HEAD`.quiet().text()
      ).trim();
      await appendFile(skillPath(p), "v3\n");
      const sent = m.run(p, ["promote", "hello", "--send-mine", "--yes"]);
      expect(sent.exitCode).toBe(0);
      const branchFile =
        await $`git -C ${r.remote} show propose/skills-hello:skills/hello/SKILL.md`
          .quiet()
          .text();
      expect(branchFile).not.toContain("suggestion");
      const kept =
        await $`git -C ${r.remote} merge-base --is-ancestor ${suggestion} propose/skills-hello`
          .quiet()
          .nothrow();
      expect(kept.exitCode).toBe(0);
      const message =
        await $`git -C ${r.remote} log -1 --format=%B propose/skills-hello`
          .quiet()
          .text();
      expect(message).toContain("Replaces the changes of seed");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "--include-theirs stops on a conflict and changes nothing",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      await reviewerCommit(r, "skills/hello/SKILL.md", "suggestion\n");
      await appendFile(skillPath(p), "v3\n");
      const before = await readFile(skillPath(p), "utf-8");
      const stopped = m.run(p, [
        "promote",
        "hello",
        "--include-theirs",
        "--yes",
      ]);
      expect(stopped.exitCode).toBe(3);
      expect(stopped.stderr).toContain("conflict in: SKILL.md");
      expect(await readFile(skillPath(p), "utf-8")).toBe(before);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  // Bug 1 of the TLA+ model ProposalBranch.tla: revert, then promote,
  // force-pushed over a reviewer's commit.
  test(
    "revert, then promote, never removes a reviewer's commit",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      await reviewerCommit(r, "skills/hello/SKILL.md", "suggestion\n");
      const suggestion = (
        await $`git -C ${r.seed} rev-parse HEAD`.quiet().text()
      ).trim();
      m.run(p, ["update"]);
      expect(m.run(p, ["revert", "hello", "--yes"]).exitCode).toBe(0);
      await appendFile(skillPath(p), "v3\n");
      const asked = m.run(p, ["promote", "hello", "--yes"]);
      expect(asked.exitCode).toBe(3);
      expect(asked.stderr).toContain("has another version on its proposal");
      const kept =
        await $`git -C ${r.remote} merge-base --is-ancestor ${suggestion} propose/skills-hello`
          .quiet()
          .nothrow();
      expect(kept.exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  // Bug 4 of the TLA+ model ProposedEdit.tla: update replaced a proposed edit
  // and deleted the only branch that held it.
  test(
    "a closed proposal and a teammate's change: update keeps the edit and asks",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "mine\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      await $`git -C ${r.seed} pull -q`.quiet();
      await appendFile(join(r.seed, "skills", "hello", "SKILL.md"), "team\n");
      await $`git -C ${r.seed} commit -qam ${"team"}`.quiet();
      await $`git -C ${r.seed} push -q origin main`.quiet();
      await $`git -C ${r.seed} push -q origin --delete propose/skills-hello`.quiet();
      const held = m.run(p, ["update", "hello"]);
      expect(held.exitCode).toBe(3);
      expect(await readFile(skillPath(p), "utf-8")).toContain("mine");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "update takes main with no question when main holds exactly the edit",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "same\n");
      await $`git -C ${r.seed} pull -q`.quiet();
      await appendFile(join(r.seed, "skills", "hello", "SKILL.md"), "same\n");
      await $`git -C ${r.seed} commit -qam ${"same edit"}`.quiet();
      await $`git -C ${r.seed} push -q origin main`.quiet();
      const updated = m.run(p, ["update", "hello"]);
      expect(updated.exitCode).toBe(0);
      expect(m.run(p, ["status", "--strict"]).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a reviewer's change outside the item stays, with no question",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      await reviewerCommit(r, "NOTES.md", "a note\n");
      await appendFile(skillPath(p), "v3\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      const notes =
        await $`git -C ${r.remote} show propose/skills-hello:NOTES.md`
          .quiet()
          .text();
      expect(notes).toBe("a note\n");
      const item =
        await $`git -C ${r.remote} show propose/skills-hello:skills/hello/SKILL.md`
          .quiet()
          .text();
      expect(item).toContain("v3");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "direct mode pushes to main and moves the lock",
    async () => {
      const { m, r, p } = await setup("direct");
      const before = await lockText(p);
      await appendFile(skillPath(p), "v2\n");
      const promoted = m.run(p, ["promote", "hello", "--yes", "--json"]);
      expect(promoted.exitCode).toBe(0);
      const json = JSON.parse(promoted.stdout);
      expect(json.push).toMatchObject({ mode: "direct", branch: "main" });
      expect(await lockText(p)).not.toBe(before);
      const remoteFile =
        await $`git -C ${r.remote} show main:skills/hello/SKILL.md`
          .quiet()
          .text();
      expect(remoteFile).toContain("v2");
      expect(m.run(p, ["status", "--strict"]).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "without a terminal or --yes, promote pushes nothing",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "v2\n");
      const refused = m.run(p, ["promote", "hello"]);
      expect(refused.exitCode).toBe(3);
      expect(refused.stderr).toContain("without consent");
      expect(await remoteBranches(r.remote)).toEqual(["main"]);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a reviewer's change on the branch asks, and each answer keeps it",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      await $`git -C ${r.seed} fetch -q`.quiet();
      await $`git -C ${r.seed} checkout -q -b ${"propose/skills-hello"} origin/propose/skills-hello`.quiet();
      // The reviewer changes the description, a line apart from the edits.
      const seedFile = join(r.seed, "skills", "hello", "SKILL.md");
      await writeFile(
        seedFile,
        (await readFile(seedFile, "utf-8")).replace(
          "description: d",
          "description: suggestion",
        ),
      );
      await $`git -C ${r.seed} commit -qam ${"suggestion"}`.quiet();
      await $`git -C ${r.seed} push -q origin propose/skills-hello`.quiet();
      const suggestion = (
        await $`git -C ${r.seed} rev-parse HEAD`.quiet().text()
      ).trim();
      await appendFile(skillPath(p), "v3\n");
      const asked = m.run(p, ["promote", "hello", "--yes"]);
      expect(asked.exitCode).toBe(3);
      expect(asked.stderr).toContain("has another version on its proposal");
      expect(asked.stderr).toContain("seed: suggestion");
      expect(asked.stderr).toContain("--include-theirs");

      // --include-theirs merges the suggestion into the copy, then sends.
      const included = m.run(p, [
        "promote",
        "hello",
        "--include-theirs",
        "--yes",
      ]);
      expect(included.exitCode).toBe(0);
      const merged = await readFile(skillPath(p), "utf-8");
      expect(merged).toContain("suggestion");
      expect(merged).toContain("v3");
      const branchFile =
        await $`git -C ${r.remote} show propose/skills-hello:skills/hello/SKILL.md`
          .quiet()
          .text();
      expect(branchFile).toContain("suggestion");
      expect(branchFile).toContain("v3");
      // No force push: the suggestion commit stays in the branch history.
      const kept =
        await $`git -C ${r.remote} merge-base --is-ancestor ${suggestion} propose/skills-hello`
          .quiet()
          .nothrow();
      expect(kept.exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a hand edit in the owned clone stops promote",
    async () => {
      const { m, r, p } = await setup("pr");
      const upstream = normalizeRemoteUrl(r.url, { allowFileUrls: true })!;
      const clone = ownedClonePath(upstream, m.env);
      await writeFile(join(clone, "NOTES.md"), "hand edit\n");
      await appendFile(skillPath(p), "v2\n");
      const refused = m.run(p, ["promote", "hello", "--yes"]);
      expect(refused.exitCode).toBe(3);
      expect(refused.stderr).toContain("changes that no command made");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "config promote-mode shows and sets the mode for the project's data repo",
    async () => {
      const { m, p } = await setup("pr");
      expect(m.run(p, ["config", "promote-mode"]).stdout).toContain("pr");
      expect(m.run(p, ["config", "promote-mode", "direct"]).exitCode).toBe(0);
      expect(m.run(p, ["config", "promote-mode"]).stdout).toContain("direct");
      expect(m.run(p, ["config", "promote-mode", "sideways"]).exitCode).toBe(3);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
  test(
    "share in pr mode proposes the new item, and add adopts it after the merge",
    async () => {
      const { m, r, p } = await setup("pr");
      const dir = join(p, ".agents", "skills", "newone");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "SKILL.md"),
        "---\nname: newone\ndescription: d\n---\nbody\n",
      );
      const lockBefore = await lockText(p);
      const shared = m.run(p, [
        "share",
        "skills/newone",
        "--to",
        "project",
        "--yes",
      ]);
      expect(shared.exitCode).toBe(0);
      expect(shared.stdout).toContain(
        "your new skills/newone is waiting for review",
      );
      expectPlainWords(shared.stdout);
      expect(await lockText(p)).toBe(lockBefore);
      expect(await remoteBranches(r.remote)).toContain("propose/skills-newone");
      await $`git -C ${r.seed} fetch -q`.quiet();
      await $`git -C ${r.seed} merge -q --ff-only origin/propose/skills-newone`.quiet();
      await appendFile(join(r.seed, "skills", "newone", "SKILL.md"), "rev\n");
      await $`git -C ${r.seed} commit -qam ${"review"}`.quiet();
      await $`git -C ${r.seed} push -q origin main`.quiet();
      expect(m.run(p, ["add", "skills/newone"]).exitCode).toBe(0);
      expect(await readFile(join(dir, "SKILL.md"), "utf-8")).toContain(
        "body\nrev\n",
      );
      expect(m.run(p, ["status", "--strict"]).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "share in direct mode pushes to main and tracks the item",
    async () => {
      const { m, r, p } = await setup("direct");
      const dir = join(p, ".agents", "skills", "newone");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "SKILL.md"),
        "---\nname: newone\ndescription: d\n---\nbody\n",
      );
      const shared = m.run(p, [
        "share",
        "skills/newone",
        "--to",
        "project",
        "--yes",
      ]);
      expect(shared.exitCode).toBe(0);
      expect(await lockText(p)).toContain("data/skills/newone");
      const remoteFile =
        await $`git -C ${r.remote} show main:skills/newone/SKILL.md`
          .quiet()
          .text();
      expect(remoteFile).toContain("body");
      expect(m.run(p, ["status", "--strict"]).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a refused share push restores the project's capshelf files",
    async () => {
      const { m, r, p } = await setup("direct");
      const dir = join(p, ".agents", "skills", "newone");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "SKILL.md"),
        "---\nname: newone\ndescription: d\n---\nbody\n",
      );
      const lockBefore = await lockText(p);
      const refused = m.run(p, ["share", "skills/newone", "--to", "project"]);
      expect(refused.exitCode).toBe(3);
      expect(await lockText(p)).toBe(lockBefore);
      const log = await $`git -C ${r.remote} log --oneline main`.quiet().text();
      expect(log.trim().split("\n")).toHaveLength(1);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
  test(
    "data migrate pushes promotes that were never pushed and binds the owned clone",
    async () => {
      const m = await machine();
      const r = await remoteWithSkill();
      const mine = join(await tempDir("capshelf-owned-mine-"), "mine");
      await $`git clone -q ${r.url} ${mine}`.quiet();
      const p = await project();
      expect(m.run(p, ["init", "--data", mine, "--no-pick"]).exitCode).toBe(0);
      expect(m.run(p, ["add", "hello"]).exitCode).toBe(0);
      await appendFile(skillPath(p), "v2\n");
      // The old flow commits in the user's clone and never pushes.
      expect(m.run(p, ["promote", "hello"]).exitCode).toBe(0);

      const refused = m.run(p, ["data", "migrate"]);
      expect(refused.exitCode).toBe(3);
      const migrated = m.run(p, ["data", "migrate", "--yes", "--json"]);
      expect(migrated.exitCode).toBe(0);
      const report = JSON.parse(migrated.stdout);
      expect(report.unpushed).toHaveLength(1);
      expect(report.pushedBranch).toStartWith("propose/migrate-");
      expect(await remoteBranches(r.remote)).toContain(report.pushedBranch);
      const upstream = normalizeRemoteUrl(r.url, { allowFileUrls: true })!;
      expect(report.clone).toBe(ownedClonePath(upstream, m.env));
      expect(report.missing).toEqual([]);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "data migrate copies a data repo with no remote to a bare repo",
    async () => {
      const m = await machine();
      const solo = await tempDir("capshelf-owned-solo-");
      await $`git -C ${solo} init -q -b main`.quiet();
      await $`git -C ${solo} config user.name solo`.quiet();
      await $`git -C ${solo} config user.email solo@example.invalid`.quiet();
      await mkdir(join(solo, "skills", "hello"), { recursive: true });
      await writeFile(
        join(solo, "skills", "hello", "SKILL.md"),
        "---\nname: hello\ndescription: d\n---\nv1\n",
      );
      await $`git -C ${solo} add -A`.quiet();
      await $`git -C ${solo} commit -qm ${"hello"}`.quiet();
      const p = await project();
      expect(
        m.run(p, ["init", "--data", solo, "--no-upstream", "--no-pick"])
          .exitCode,
      ).toBe(0);
      expect(m.run(p, ["add", "hello"]).exitCode).toBe(0);
      expect(m.run(p, ["data", "migrate", "--yes"]).exitCode).toBe(0);
      const manifest = await file(join(p, ".capshelf", "capshelf.json")).json();
      expect(manifest.dataRepoUpstream).toStartWith("file:///");
      expect(m.run(p, ["status", "--strict"]).exitCode).toBe(0);
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "data upstream moves a data repo on this machine with its history",
    async () => {
      const m = await machine();
      const p = await project();
      expect(m.run(p, ["init", "--new", "local", "--no-pick"]).exitCode).toBe(
        0,
      );
      const hosted = join(await tempDir("capshelf-owned-hosted-"), "h.git");
      await $`git init -q --bare -b main ${hosted}`.quiet();
      const url = pathToFileURL(hosted).href;
      expect(m.run(p, ["data", "upstream", url]).exitCode).toBe(3);
      expect(m.run(p, ["data", "upstream", url, "--yes"]).exitCode).toBe(0);
      const log = await $`git -C ${hosted} log --oneline main`.quiet().text();
      expect(log).toContain("initialize shared agent config");
      const manifest = await file(join(p, ".capshelf", "capshelf.json")).json();
      expect(manifest.dataRepoUpstream).toBe(
        normalizeRemoteUrl(url, { allowFileUrls: true }),
      );
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
  test(
    "a manifest that names another data repo is refused until data migrate gets consent",
    async () => {
      const { m, p } = await setup("pr");
      const other = await remoteWithSkill();
      const manifestPath = join(p, ".capshelf", "capshelf.json");
      const manifest = await file(manifestPath).json();
      manifest.dataRepoUpstream = other.url;
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2));

      const refused = m.run(p, ["apply"]);
      expect(refused.exitCode).toBe(4);
      expect(refused.stderr).toContain("capshelf data migrate");
      expect(m.run(p, ["data", "migrate"]).exitCode).toBe(3);
      const migrated = m.run(p, ["data", "migrate", "--yes", "--json"]);
      expect(migrated.exitCode).toBe(0);
      const upstream = normalizeRemoteUrl(other.url, { allowFileUrls: true })!;
      expect(JSON.parse(migrated.stdout).clone).toBe(
        ownedClonePath(upstream, m.env),
      );
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
  test(
    "a second proposal after a merge starts over, also when the host kept the old branch",
    async () => {
      const { m, r, p } = await setup("pr");
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      await $`git -C ${r.seed} fetch -q`.quiet();
      await $`git -C ${r.seed} merge -q --squash origin/propose/skills-hello`
        .quiet()
        .nothrow();
      await $`git -C ${r.seed} commit -qam ${"hello (#1)"}`.quiet();
      await $`git -C ${r.seed} push -q origin main`.quiet();
      // The host keeps propose/skills-hello after the merge.
      expect(m.run(p, ["update", "hello"]).exitCode).toBe(0);
      await appendFile(skillPath(p), "v3\n");
      const again = m.run(p, ["promote", "hello", "-m", "v3", "--yes"]);
      expect(again.exitCode).toBe(0);
      const tip =
        await $`git -C ${r.remote} log -1 --format=%s propose/skills-hello`
          .quiet()
          .text();
      expect(tip.trim()).toBe("v3");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a refused push leaves no local proposal branch",
    async () => {
      const { m, r, p } = await setup("pr");
      const hook = join(r.remote, "hooks", "pre-receive");
      await writeFile(hook, "#!/bin/sh\necho refused >&2\nexit 1\n");
      await $`chmod +x ${hook}`.quiet();
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(3);
      const upstream = normalizeRemoteUrl(r.url, { allowFileUrls: true })!;
      const clone = ownedClonePath(upstream, m.env);
      const branches = await $`git -C ${clone} branch --list ${"propose/*"}`
        .quiet()
        .text();
      expect(branches.trim()).toBe("");
      // A refused push puts pending back: no ownership ref is left.
      const refs = await $`git -C ${clone} for-each-ref ${"refs/capshelf/"}`
        .quiet()
        .text();
      expect(refs.trim()).toBe("");
      expect(m.run(p, ["status"]).stdout).not.toContain("sent for review");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "status after init fetches a pinned commit that a teammate pushed",
    async () => {
      const { m, r, p } = await setup("direct");
      const teammate = await machine();
      const theirs = await project();
      expect(
        teammate.run(theirs, ["init", "--data", r.url, "--no-pick"]).exitCode,
      ).toBe(0);
      expect(teammate.run(theirs, ["add", "hello"]).exitCode).toBe(0);
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
      await writeFile(
        join(theirs, ".capshelf", "capshelf.lock.json"),
        await lockText(p),
      );
      await writeFile(skillPath(theirs), await readFile(skillPath(p)));
      expect(teammate.run(theirs, ["status", "--strict"]).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "apply --offline and apply --dry-run never clone",
    async () => {
      const { r, p } = await setup("pr");
      const other = await machine();
      const copy = await project();
      await mkdir(join(copy, ".capshelf"), { recursive: true });
      for (const name of ["capshelf.json", "capshelf.lock.json"]) {
        await writeFile(
          join(copy, ".capshelf", name),
          await readFile(join(p, ".capshelf", name)),
        );
      }
      const upstream = normalizeRemoteUrl(r.url, { allowFileUrls: true })!;
      const clone = ownedClonePath(upstream, other.env);
      expect(other.run(copy, ["apply", "--offline"]).exitCode).toBe(6);
      expect(other.run(copy, ["apply", "--dry-run"]).exitCode).toBe(6);
      expect(existsSync(clone)).toBe(false);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "share --json prints one document after the push, and nothing when refused",
    async () => {
      const { m, p } = await setup("pr");
      const dir = join(p, ".agents", "skills", "newone");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "SKILL.md"),
        "---\nname: newone\ndescription: d\n---\nbody\n",
      );
      const args = ["share", "skills/newone", "--to", "project", "--json"];
      const refused = m.run(p, args);
      expect(refused.exitCode).toBe(3);
      expect(refused.stdout).toBe("");
      const shared = m.run(p, [...args, "--yes"]);
      expect(shared.exitCode).toBe(0);
      const document = JSON.parse(shared.stdout);
      expect(document.push.branch).toBe("propose/skills-newone");
      expect(document.tracked).toBe(false);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "init --mode applies on a cloned project, and a bad mode creates nothing",
    async () => {
      const { r, p } = await setup("pr");
      const other = await machine();
      const copy = await project();
      await mkdir(join(copy, ".capshelf"), { recursive: true });
      for (const name of ["capshelf.json", "capshelf.lock.json"]) {
        await writeFile(
          join(copy, ".capshelf", name),
          await readFile(join(p, ".capshelf", name)),
        );
      }
      expect(
        other.run(copy, ["init", "--mode", "direct", "--no-pick"]).exitCode,
      ).toBe(0);
      expect(other.run(copy, ["config", "promote-mode"]).stdout).toContain(
        "direct",
      );
      const fresh = await project();
      expect(
        other.run(fresh, ["init", "--new", "local", "--mode", "sideways"])
          .exitCode,
      ).toBe(3);
      expect(
        existsSync(
          join(
            other.env.XDG_DATA_HOME!,
            "capshelf",
            "repos",
            "agent-config.git",
          ),
        ),
      ).toBe(false);
      expect(r.remote).toBeTruthy();
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "direct promote of a carried edit and a new sibling file leaves the clone clean",
    async () => {
      const { m, r, p, clone } = await setupMcp("direct");
      const edited = `${JSON.stringify({ mcpServers: { gh: { command: "gh-mcp2" } } })}\n`;
      await writeFile(join(clone, "mcp", "gh", "claude.json"), edited);
      await writeFile(join(clone, "mcp", "gh", "codex.toml"), MCP_CODEX);
      const before = await lockText(p);
      const promoted = m.run(p, ["promote", "mcp/gh", "--yes"]);
      expect(promoted.exitCode).toBe(0);
      expect(await lockText(p)).not.toBe(before);
      const claudeOnRemote =
        await $`git -C ${r.remote} show main:mcp/gh/claude.json`.quiet().text();
      const codexOnRemote =
        await $`git -C ${r.remote} show main:mcp/gh/codex.toml`.quiet().text();
      expect(claudeOnRemote).toBe(edited);
      expect(codexOnRemote).toBe(MCP_CODEX);
      expect(await cloneStatus(clone)).toBe("");
      const local = await $`git -C ${clone} rev-parse HEAD`.quiet().text();
      const remote = await $`git -C ${r.remote} rev-parse main`.quiet().text();
      expect(local).toBe(remote);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "pr promote of a carried edit and a new sibling file leaves the clone clean",
    async () => {
      const { m, r, p, clone } = await setupMcp("pr");
      const edited = `${JSON.stringify({ mcpServers: { gh: { command: "gh-mcp2" } } })}\n`;
      await writeFile(join(clone, "mcp", "gh", "claude.json"), edited);
      await writeFile(join(clone, "mcp", "gh", "codex.toml"), MCP_CODEX);
      const promoted = m.run(p, ["promote", "mcp/gh", "--yes"]);
      expect(promoted.exitCode).toBe(0);
      const claudeOnProposal =
        await $`git -C ${r.remote} show propose/mcp-gh:mcp/gh/claude.json`
          .quiet()
          .text();
      const codexOnProposal =
        await $`git -C ${r.remote} show propose/mcp-gh:mcp/gh/codex.toml`
          .quiet()
          .text();
      expect(claudeOnProposal).toBe(edited);
      expect(codexOnProposal).toBe(MCP_CODEX);
      expect(await cloneStatus(clone)).toBe("");
      await appendFile(skillPath(p), "v2\n");
      expect(m.run(p, ["promote", "hello", "--yes"]).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a staged new carried file does not leave the clone index dirty",
    async () => {
      const { m, p, clone } = await setupMcp("direct");
      await writeFile(
        join(clone, "mcp", "gh", "claude.json"),
        `${JSON.stringify({ mcpServers: { gh: { command: "gh-mcp2" } } })}\n`,
      );
      await writeFile(join(clone, "mcp", "gh", "codex.toml"), MCP_CODEX);
      await $`git -C ${clone} add mcp/gh/codex.toml`.quiet();
      expect(m.run(p, ["promote", "mcp/gh", "--yes"]).exitCode).toBe(0);
      expect(await cloneStatus(clone)).toBe("");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});
