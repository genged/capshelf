import type { Command } from "commander";
import { assertDataRepoRoot } from "./git";
import { globalOpts } from "./global-options";
import { loadLocalLock, loadLock } from "./lock";
import type { Lock } from "./lock";
import { loadManifest } from "./manifest";
import type { Manifest } from "./manifest";
import { projectRoot } from "./paths";
import { resolveDataRepo, resolveDataRepoSource } from "./data-repo";
import { firstErrorLine } from "./errors";
import { fetchMissingCommits, isOwnedClone } from "./owned-clone";
import { assertNoScopeCollisions } from "./status-core";

export interface ProjectContext {
  project: string;
  manifest: Manifest;
  projectLock: Lock;
  localLock: Lock;
  dataRepo?: string;
}

export interface LoadContextOptions {
  cmd: Command;
  dataRepo?: boolean;
  assertScopes?: boolean;
}

export async function loadProjectContext(
  opts: LoadContextOptions,
): Promise<ProjectContext> {
  const project = projectRoot();
  const [manifest, projectLock, localLock] = await Promise.all([
    loadManifest(project),
    loadLock(project),
    loadLocalLock(project),
  ]);
  if (opts.assertScopes) assertNoScopeCollisions(projectLock, localLock);

  let dataRepo: string | undefined;
  if (opts.dataRepo) {
    dataRepo = await resolveProjectDataRepo(project, manifest, opts.cmd);
  }
  return { project, manifest, projectLock, localLock, dataRepo };
}

/**
 * Split out so commands that need a data repo only conditionally (apply/update)
 * can resolve it after deciding.
 */
export async function resolveProjectDataRepo(
  project: string,
  manifest: Manifest,
  cmd: Command,
  options: { clone?: boolean } = {},
): Promise<string> {
  const dataRepo = await resolveDataRepo({
    override: globalOpts(cmd).data,
    manifest,
    project,
    clone: options.clone ?? true,
  });
  await assertDataRepoRoot(dataRepo);
  return dataRepo;
}

/**
 * For `apply` and `status`: clone the owned data repo when it is missing, and
 * fetch when the lock pins a commit that the clone does not have yet, for
 * example after a teammate moved the lock. The lock never changes here. A
 * failure is a warning, because the command can still report what it has.
 */
export async function prepareOwnedDataRepo(input: {
  project: string;
  manifest: Manifest;
  cmd: Command;
  locks: readonly Lock[];
  offline?: boolean;
}): Promise<void> {
  if (globalOpts(input.cmd).data !== undefined) return;
  let resolved: Awaited<ReturnType<typeof resolveDataRepoSource>>;
  try {
    resolved = await resolveDataRepoSource({
      manifest: input.manifest,
      project: input.project,
      clone: input.offline !== true,
    });
  } catch (error) {
    console.error(`⚠ could not clone the data repo: ${firstErrorLine(error)}`);
    return;
  }
  // `init` and `data migrate` record the owned path in local.json, so the
  // path decides, not which entry named it.
  if (resolved.path === null || !isOwnedClone(input.manifest, resolved.path)) {
    return;
  }
  if (input.offline === true) return;
  const commits = input.locks.flatMap((lock) =>
    Object.values(lock.items).flatMap((entry) =>
      entry.source === "data" ? [entry.sourceCommit] : [],
    ),
  );
  try {
    const result = await fetchMissingCommits(resolved.path, commits);
    if (result.missing.length > 0) {
      console.error(
        `⚠ the data repo does not have ${result.missing.length} pinned commit(s), also after a fetch`,
      );
    }
  } catch (error) {
    console.error(`⚠ could not fetch the data repo: ${firstErrorLine(error)}`);
  }
}
