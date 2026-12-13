/**
 * The capshelf-owned clone of a data repo. Its path comes from the normalized
 * `dataRepoUpstream`, so every project and every command on one machine find
 * the same clone without a recorded binding. Nobody edits files in it: the
 * main worktree only moves by fast-forward, and proposals are made in
 * separate worktrees.
 */
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultClonePath, ensureClone } from "./data-bootstrap";
import { PreconditionError } from "./errors";
import { isErrno } from "./errno";
import { commitExists, normalizeRemoteUrl } from "./git";
import type { Manifest } from "./manifest";
import { normalizePath } from "./paths";
import { syncData } from "./data-sync";
import type { SyncReport } from "./data-sync";

/** A fetch inside another command must fail instead of waiting. */
export const OWNED_FETCH_TIMEOUT_MS = 60_000;

export function manifestUpstream(
  manifest: Manifest | null | undefined,
): string | null {
  const raw = manifest?.dataRepoUpstream;
  if (!raw) return null;
  return normalizeRemoteUrl(raw, { allowFileUrls: true });
}

export function ownedClonePath(
  upstream: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return defaultClonePath(upstream, env);
}

/**
 * A clone at the derived path is capshelf's own, whichever binding selected
 * it. A clone that `init --data <url>` made before this release lives there
 * too, so it joins the owned flow without a migration.
 */
export function isOwnedClone(
  manifest: Manifest | null | undefined,
  dataRepo: string,
): boolean {
  const upstream = manifestUpstream(manifest);
  if (upstream === null) return false;
  return normalizePath(ownedClonePath(upstream)) === normalizePath(dataRepo);
}

/** Clones the upstream into the derived path when no clone is there. */
/**
 * `cloneUrl` is the URL as the user wrote it, for example an SSH form. The
 * normalized upstream is https, which SSH-only credentials cannot use, so it
 * serves as the identity only.
 */
export async function ensureOwnedClone(
  upstream: string,
  cloneUrl: string = upstream,
): Promise<string> {
  const path = ownedClonePath(upstream);
  await ensureClone(cloneUrl, path, upstream, {
    subject: "capshelf data repo clone",
    repair: `move it away, and capshelf clones the upstream again:\n  mv ${path} ${path}.old`,
    cloneFailedSubject: "data repo",
    cloneFailedAdvice:
      "check the network and your Git access to the upstream, then retry",
  });
  return path;
}

const LOCK_FILE = "capshelf.lock";
const LOCK_WAIT_MS = 60_000;
const LOCK_POLL_MS = 100;

function lockPath(clone: string): string {
  return join(clone, ".git", LOCK_FILE);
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

/**
 * The PID is written to a private file first, and `link` publishes it in one
 * step. Another process never sees an empty lock file, so it cannot mistake a
 * new lock for a stale one.
 */
async function tryAcquire(path: string): Promise<boolean> {
  const draft = `${path}.${process.pid}.${randomBytes(4).toString("hex")}`;
  await writeFile(draft, `${process.pid}\n`);
  try {
    await link(draft, path);
    return true;
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
    const holder = Number.parseInt(
      (await readFile(path, "utf-8").catch(() => "")).trim(),
      10,
    );
    // A lock without a live owner is left over from a killed command.
    if (!Number.isInteger(holder) || !processAlive(holder)) {
      await rm(path, { force: true });
    }
    return false;
  } finally {
    await rm(draft, { force: true });
  }
}

/**
 * Serializes fetch, fast-forward, worktree, and push on one clone. Several
 * projects share the clone, so two commands can run at the same time.
 */
export async function withCloneLock<T>(
  clone: string,
  action: () => Promise<T>,
): Promise<T> {
  const path = lockPath(clone);
  if (!existsSync(join(clone, ".git"))) return await action();
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!(await tryAcquire(path))) {
    if (Date.now() > deadline) {
      throw new PreconditionError(
        `another capshelf command is using the data repo clone at ${clone}`,
        { hint: `wait for it to finish, or remove ${path} if no command runs` },
      );
    }
    await Bun.sleep(LOCK_POLL_MS);
  }
  try {
    return await action();
  } finally {
    await rm(path, { force: true });
  }
}

/**
 * Fetches and fast-forwards the owned clone. A failure is reported, never
 * thrown: the local copy is still a valid source.
 */
export async function syncOwnedClone(clone: string): Promise<SyncReport> {
  return await withCloneLock(clone, () =>
    // The clone is capshelf's own, so pruning deleted proposal branches
    // removes nobody's work.
    syncData(clone, { fetchTimeoutMs: OWNED_FETCH_TIMEOUT_MS, prune: true }),
  );
}

/**
 * Fetches only when a pinned commit is missing, for example after a teammate
 * moved the lock. The lock does not change.
 */
export async function fetchMissingCommits(
  clone: string,
  commits: readonly string[],
): Promise<{ fetched: boolean; missing: string[] }> {
  const unique = [...new Set(commits)];
  const absent: string[] = [];
  for (const commit of unique) {
    if (!(await commitExists(clone, commit))) absent.push(commit);
  }
  if (absent.length === 0) return { fetched: false, missing: [] };
  await syncOwnedClone(clone);
  const missing: string[] = [];
  for (const commit of absent) {
    if (!(await commitExists(clone, commit))) missing.push(commit);
  }
  return { fetched: true, missing };
}
