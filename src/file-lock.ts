/**
 * A lock file that holds the PID of its owner. `link` publishes a complete
 * file in one step, so a reader never sees an empty lock.
 *
 * Only the owner removes a live lock. A lock whose owner is dead is removed
 * only by a process that holds `<path>.break`, after it reads the owner again.
 * Without that second lock, two processes can both find the same dead owner.
 * The first removes the file and a third process takes the lock. The second
 * then removes the lock of the third, and two processes run at the same time.
 * A missing file means that the owner released the lock, so the caller tries
 * again. It never means a stale lock.
 */
import { link, readFile, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { isErrno } from "./errno";

export interface FileLockHooks {
  /** After `link` found a lock, before its owner is read. */
  afterRefused?: () => Promise<void>;
  /** After the owner was read, before the decision. */
  afterOwnerRead?: () => Promise<void>;
}

export interface FileLockOptions {
  waitMs: number;
  pollMs: number;
  /** The error when the wait ends. It names the lock and the break lock. */
  busy: (path: string, breakPath: string) => Error;
  hooks?: FileLockHooks;
}

export function breakLockPath(path: string): string {
  return `${path}.break`;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return isErrno(error, "EPERM");
  }
}

/** Creates `path` with this PID in one step. False when it exists. */
async function publish(path: string): Promise<boolean> {
  const draft = `${path}.${process.pid}.${randomBytes(4).toString("hex")}`;
  await writeFile(draft, `${process.pid}\n`);
  try {
    await link(draft, path);
    return true;
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
    return false;
  } finally {
    await rm(draft, { force: true });
  }
}

type Owner = { kind: "missing" } | { kind: "live" } | { kind: "stale" };

async function readOwner(path: string): Promise<Owner> {
  let text: string;
  try {
    text = await readFile(path, "utf-8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "missing" };
    throw error;
  }
  const pid = Number.parseInt(text.trim(), 10);
  // `link` never publishes a partial file, so text without a PID is damage.
  if (!Number.isInteger(pid) || pid <= 0) return { kind: "stale" };
  return processAlive(pid) ? { kind: "live" } : { kind: "stale" };
}

/**
 * Removes `path` if its owner is still dead once `<path>.break` is held. When
 * another process holds the break lock, this does nothing. That process
 * removes the stale lock, or the caller waits and tries again.
 */
async function removeStale(path: string): Promise<void> {
  const breakPath = breakLockPath(path);
  if (!(await publish(breakPath))) return;
  try {
    if ((await readOwner(path)).kind === "stale") {
      await rm(path, { force: true });
    }
  } finally {
    await rm(breakPath, { force: true });
  }
}

async function tryAcquire(
  path: string,
  hooks: FileLockHooks | undefined,
): Promise<boolean> {
  if (await publish(path)) return true;
  await hooks?.afterRefused?.();
  const owner = await readOwner(path);
  await hooks?.afterOwnerRead?.();
  if (owner.kind === "stale") await removeStale(path);
  return false;
}

/**
 * Waits for the lock file `path` and returns the function that releases it.
 * The release runs once, however often it is called.
 */
export async function acquireFileLock(
  path: string,
  options: FileLockOptions,
): Promise<() => Promise<void>> {
  const deadline = Date.now() + options.waitMs;
  while (!(await tryAcquire(path, options.hooks))) {
    if (Date.now() > deadline) {
      throw options.busy(path, breakLockPath(path));
    }
    await Bun.sleep(options.pollMs);
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await rm(path, { force: true });
  };
}

/** Runs `action` while this process holds the lock file `path`. */
export async function withFileLock<T>(
  path: string,
  action: () => Promise<T>,
  options: FileLockOptions,
): Promise<T> {
  const release = await acquireFileLock(path, options);
  try {
    return await action();
  } finally {
    await release();
  }
}
