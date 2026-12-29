/**
 * One command at a time writes a project. Each write command reads the whole
 * lock file and manifest, changes them, and writes them back. Without this
 * lock, two commands that run at the same time keep only the entries of the
 * one that writes last, while both install their files.
 *
 * The lock file is outside the project, so a stopped command never leaves a
 * file that Git shows or that a commit can pick up.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { PreconditionError } from "./errors";
import { acquireFileLock, type FileLockHooks } from "./file-lock";
import { PRODUCT_NAME } from "./identity";

const LOCK_WAIT_MS = 60_000;
const LOCK_POLL_MS = 100;

export function projectLockPath(
  project: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const xdg = env.XDG_DATA_HOME;
  const base =
    xdg && xdg.trim().length > 0 ? xdg : join(homedir(), ".local", "share");
  // The real path, so a symlink to the project finds the same lock.
  const hash = createHash("sha256")
    .update(realpathSync(project))
    .digest("hex")
    .slice(0, 32);
  return join(base, PRODUCT_NAME, "locks", `${hash}.lock`);
}

/** Waits for the project lock and returns the function that releases it. */
export async function acquireProjectLock(
  project: string,
  hooks?: FileLockHooks,
): Promise<() => Promise<void>> {
  const path = projectLockPath(project);
  await mkdir(dirname(path), { recursive: true });
  return await acquireFileLock(path, {
    waitMs: LOCK_WAIT_MS,
    pollMs: LOCK_POLL_MS,
    hooks,
    busy: (lockPath, breakPath) =>
      new PreconditionError(
        `another ${PRODUCT_NAME} command is changing the project ${project}`,
        {
          hint: `wait for it to finish. If no command runs, remove ${lockPath} and ${breakPath}`,
        },
      ),
  });
}
