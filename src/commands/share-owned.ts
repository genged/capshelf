/**
 * `share` when the data repo is the capshelf-owned clone. The item is new, so
 * it has no lock entry yet:
 *
 *   direct mode: the commit is pushed to the default branch, and the lock
 *                entry that share wrote stays.
 *   pr mode:     the commit is pushed to `propose/<kind>-<name>`. The
 *                project's capshelf files go back to how they were, so the
 *                lock never pins an unmerged commit. After the merge,
 *                `capshelf add <kind>/<name>` adopts the files.
 *
 * A failure after the share wrote the project files also restores them.
 */
import type { Command } from "commander";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveDataRepoSource } from "../data-repo";
import { headSha, originRemoteUrl } from "../git";
import { globalOpts } from "../global-options";
import {
  LOCAL_CONFIG_FILE,
  LOCAL_LOCK_FILE,
  LOCK_FILE,
  MANIFEST_FILE,
  METADATA_DIR,
  PRODUCT_NAME,
  REMOTES_LOCK_FILE,
} from "../identity";
import { loadManifest } from "../manifest";
import type { ItemKind } from "../master";
import { isOwnedClone } from "../owned-clone";
import { publishThroughOwnedClone } from "../owned-publish";
import type { PublishOutcome } from "../owned-publish";
import { findProjectRoot, normalizePath } from "../paths";
import { proposalBranch } from "../proposal";
import type { ShareOptions } from "./share-named";

// `share --adopt` also releases a remote row, so the remotes lock is restored
// with the others.
const METADATA_FILES = [
  MANIFEST_FILE,
  LOCK_FILE,
  LOCAL_CONFIG_FILE,
  LOCAL_LOCK_FILE,
  REMOTES_LOCK_FILE,
] as const;

type MetadataSnapshot = Map<string, Buffer | null>;

async function snapshotMetadata(project: string): Promise<MetadataSnapshot> {
  const snapshot: MetadataSnapshot = new Map();
  for (const name of METADATA_FILES) {
    const path = join(project, METADATA_DIR, name);
    snapshot.set(path, existsSync(path) ? await readFile(path) : null);
  }
  return snapshot;
}

async function restoreMetadata(snapshot: MetadataSnapshot): Promise<void> {
  for (const [path, bytes] of snapshot) {
    if (bytes === null) await rm(path, { force: true });
    else await writeFile(path, bytes);
  }
}

/** The owned clone for this command, or null when share works as before. */
export async function ownedShareClone(
  cmd: Command,
  opts: ShareOptions,
): Promise<{ project: string; clone: string } | null> {
  if (globalOpts(cmd).data !== undefined) return null;
  const project = findProjectRoot();
  if (project === null) return null;
  const manifest = await loadManifest(project);
  const { path } = await resolveDataRepoSource({
    manifest,
    project,
    clone: true,
  });
  if (path === null || !isOwnedClone(manifest, path)) return null;
  if (
    opts.boundRepo !== undefined &&
    normalizePath(opts.boundRepo) !== normalizePath(path)
  ) {
    return null;
  }
  if ((await originRemoteUrl(path)) === null) return null;
  return { project, clone: path };
}

export async function shareThroughOwnedClone(input: {
  project: string;
  clone: string;
  kind: ItemKind;
  name: string;
  opts: ShareOptions;
  share: (opts: ShareOptions) => Promise<void>;
}): Promise<PublishOutcome<null>> {
  const { project, kind, name, opts } = input;
  const manifest = await loadManifest(project);
  const snapshot = await snapshotMetadata(project);
  let wrote = false;
  try {
    const outcome = await publishThroughOwnedClone<null>({
      clone: input.clone,
      manifest,
      yes: opts.yes === true,
      json: opts.json === true,
      verb: "share",
      run: async (worktree) => {
        const before = await headSha(worktree);
        wrote = true;
        await input.share({
          ...opts,
          boundRepo: worktree,
          suppressGuidance: true,
        });
        return { value: null, committed: (await headSha(worktree)) !== before };
      },
      label: () => `${kind}/${name}`,
      branch: () => proposalBranch(kind, name),
      message: () => opts.message ?? `capshelf: share ${kind}/${name}`,
    });
    if (outcome.mode === "pr" && outcome.push !== undefined) {
      await restoreMetadata(snapshot);
    }
    if (!opts.json) printShareOutcome(outcome, `${kind}/${name}`);
    return outcome;
  } catch (error) {
    if (wrote) await restoreMetadata(snapshot);
    throw error;
  }
}

function printShareOutcome(outcome: PublishOutcome<null>, item: string): void {
  const push = outcome.push;
  if (push === undefined) return;
  if (push.mode === "direct") {
    console.log(`  pushed to ${push.branch}`);
    return;
  }
  console.log("");
  console.log(`✓ proposed ${item} on ${push.branch}`);
  const pr = push.pullRequest;
  if (pr?.state === "opened" || pr?.state === "updated") {
    console.log(`  pull request ${pr.url}`);
  } else if (pr?.state === "open-manually") {
    console.log("  open the pull request:");
    console.log(`    ${pr.url}`);
  } else {
    console.log(
      `  open a pull request from ${push.branch} on the data repo host`,
    );
  }
  console.log(
    "  this project does not track the item until the pull request is merged.",
  );
  console.log(`  after the merge: ${PRODUCT_NAME} add ${item}`);
}
