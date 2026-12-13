import { $ } from "bun";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "./cli-fixtures";
import { githubRepo, proposalBranch } from "../src/proposal";
import { withCloneLock } from "../src/owned-clone";
import {
  defaultPromoteMode,
  promoteModeFor,
  setPromoteMode,
} from "../src/user-config";

describe("proposal branches", () => {
  test("names a branch after the item kind and name", () => {
    expect(proposalBranch("skills", "security-review")).toBe(
      "propose/skills-security-review",
    );
  });

  test("replaces characters that a ref name cannot hold", async () => {
    for (const name of ["a b", "x..y", "q~r^s:t", "end.", "w.lock", "z@{1"]) {
      const branch = proposalBranch("skills", name);
      const check = await $`git check-ref-format --branch ${branch}`
        .quiet()
        .nothrow();
      expect(check.exitCode).toBe(0);
    }
  });

  test("finds owner/repo only for github.com", () => {
    expect(githubRepo("https://github.com/acme/shelf")).toBe("acme/shelf");
    expect(githubRepo("https://gitlab.com/acme/shelf")).toBeNull();
    expect(githubRepo("file:///tmp/shelf.git")).toBeNull();
  });
});

describe("promote mode", () => {
  test("defaults to direct for a repo on disk and pr for a host", () => {
    expect(defaultPromoteMode("file:///tmp/shelf.git")).toBe("direct");
    expect(defaultPromoteMode("https://github.com/acme/shelf")).toBe("pr");
  });

  test("a stored mode wins over the default", async () => {
    const path = join(await tempDir("capshelf-user-config-"), "config.json");
    const upstream = "https://github.com/acme/shelf";
    expect(await promoteModeFor(upstream, path)).toEqual({
      mode: "pr",
      source: "default",
    });
    await setPromoteMode(upstream, "direct", path);
    expect(await promoteModeFor(upstream, path)).toEqual({
      mode: "direct",
      source: "user",
    });
  });
});

describe("clone lock", () => {
  test("removes a lock that a dead process left and runs the action", async () => {
    const clone = await tempDir("capshelf-clone-lock-");
    await mkdir(join(clone, ".git"));
    // PID 2^22 is above the default Linux pid_max, so no process holds it.
    await writeFile(join(clone, ".git", "capshelf.lock"), "4194304\n");
    const result = await withCloneLock(clone, async () => "ran");
    expect(result).toBe("ran");
    expect(existsSync(join(clone, ".git", "capshelf.lock"))).toBe(false);
  });

  test("runs two actions one after the other", async () => {
    const clone = await tempDir("capshelf-clone-lock-");
    await mkdir(join(clone, ".git"));
    const order: string[] = [];
    const first = withCloneLock(clone, async () => {
      order.push("first start");
      await Bun.sleep(150);
      order.push("first end");
    });
    await Bun.sleep(20);
    const second = withCloneLock(clone, async () => {
      order.push("second");
    });
    await Promise.all([first, second]);
    expect(order).toEqual(["first start", "first end", "second"]);
  });
});
