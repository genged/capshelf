import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "./cli-fixtures";
import {
  acquireFileLock,
  breakLockPath,
  withFileLock,
  type FileLockHooks,
} from "../src/file-lock";

// PID 2^22 is above the default Linux pid_max, so no process holds it.
const DEAD_PID = 4194304;

const sleepers: Bun.Subprocess[] = [];

/** A live process that is not this one, to act as another lock owner. */
function liveOwner(): number {
  const child = Bun.spawn(["sleep", "30"]);
  sleepers.push(child);
  return child.pid;
}

afterEach(() => {
  for (const child of sleepers.splice(0)) child.kill();
});

function options(hooks?: FileLockHooks) {
  return {
    waitMs: 5_000,
    pollMs: 20,
    hooks,
    busy: (path: string) => new Error(`busy: ${path}`),
  };
}

/** Calls `step` the first time only. */
function once(step: () => Promise<void>): () => Promise<void> {
  let done = false;
  return async () => {
    if (done) return;
    done = true;
    await step();
  };
}

describe("file lock", () => {
  test("takes a free lock and removes it after the action", async () => {
    const path = join(await tempDir("capshelf-file-lock-"), "x.lock");
    const result = await withFileLock(
      path,
      async () => {
        expect((await readFile(path, "utf-8")).trim()).toBe(`${process.pid}`);
        return "ran";
      },
      options(),
    );
    expect(result).toBe("ran");
    expect(existsSync(path)).toBe(false);
  });

  test("removes a lock that a dead process left", async () => {
    const path = join(await tempDir("capshelf-file-lock-"), "x.lock");
    await writeFile(path, `${DEAD_PID}\n`);
    expect(await withFileLock(path, async () => "ran", options())).toBe("ran");
    expect(existsSync(breakLockPath(path))).toBe(false);
  });

  // The trace that TLC found: the owner releases between the refused link
  // and the read, and a third process takes the lock before the decision.
  // The old code read the missing file as a dead owner and removed the lock
  // of the third process.
  test("a lock released and taken again during the check is not removed", async () => {
    const path = join(await tempDir("capshelf-file-lock-"), "x.lock");
    await writeFile(path, `${liveOwner()}\n`);
    const third = liveOwner();
    let thirdReleased = false;
    const acquired = withFileLock(
      path,
      async () => {
        expect(thirdReleased).toBe(true);
      },
      options({
        afterRefused: once(async () => {
          await rm(path);
        }),
        afterOwnerRead: once(async () => {
          await writeFile(path, `${third}\n`);
          setTimeout(() => {
            thirdReleased = true;
            void rm(path, { force: true });
          }, 300);
        }),
      }),
    );
    await acquired;
  });

  // Two processes find the same dead owner. One removes the lock, and a
  // third process takes it. The re-read under the break lock keeps the lock
  // of the third process.
  test("a stale lock replaced by a live one before the removal stays", async () => {
    const path = join(await tempDir("capshelf-file-lock-"), "x.lock");
    await writeFile(path, `${DEAD_PID}\n`);
    const third = liveOwner();
    let thirdReleased = false;
    await withFileLock(
      path,
      async () => {
        expect(thirdReleased).toBe(true);
      },
      options({
        afterOwnerRead: once(async () => {
          await writeFile(path, `${third}\n`);
          setTimeout(() => {
            thirdReleased = true;
            void rm(path, { force: true });
          }, 300);
        }),
      }),
    );
  });

  test("a stale lock stays while another process holds the break lock", async () => {
    const path = join(await tempDir("capshelf-file-lock-"), "x.lock");
    await writeFile(path, `${DEAD_PID}\n`);
    await writeFile(breakLockPath(path), `${liveOwner()}\n`);
    let breakReleased = false;
    setTimeout(() => {
      breakReleased = true;
      void rm(breakLockPath(path), { force: true });
    }, 300);
    await withFileLock(
      path,
      async () => {
        expect(breakReleased).toBe(true);
      },
      options(),
    );
  });

  test("the wait ends with the error that names both files", async () => {
    const path = join(await tempDir("capshelf-file-lock-"), "x.lock");
    await writeFile(path, `${liveOwner()}\n`);
    let message = "";
    try {
      await acquireFileLock(path, {
        waitMs: 100,
        pollMs: 20,
        busy: (lock, breakPath) => new Error(`${lock} ${breakPath}`),
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe(`${path} ${breakLockPath(path)}`);
  });

  test("a release runs once", async () => {
    const path = join(await tempDir("capshelf-file-lock-"), "x.lock");
    const release = await acquireFileLock(path, options());
    await release();
    const other = await acquireFileLock(path, options());
    await release();
    expect(existsSync(path)).toBe(true);
    await other();
  });
});
