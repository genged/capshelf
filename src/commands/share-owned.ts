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
import { isConfigObject } from "../config-values";
import type { ConfigValue } from "../config-values";
import { parseJsonc } from "../json-fragments";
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
import { printPullRequestLine } from "./promote-owned";
import type { PublishOutcome } from "../owned-publish";
import { findProjectRoot, normalizePath } from "../paths";
import { proposalBranch } from "../proposal";
import { itemLabel, itemPaths, proposalKey } from "../owned-proposals";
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

/**
 * `share --adopt` of a skills.sh skill also removes its row from the
 * project's `skills-lock.json`, so that file is restored with the others.
 */
const PROJECT_FILES = ["skills-lock.json"] as const;

async function snapshotMetadata(project: string): Promise<MetadataSnapshot> {
  const snapshot: MetadataSnapshot = new Map();
  const paths = [
    ...METADATA_FILES.map((name) => join(project, METADATA_DIR, name)),
    ...PROJECT_FILES.map((name) => join(project, name)),
  ];
  for (const path of paths) {
    snapshot.set(path, existsSync(path) ? await readFile(path) : null);
  }
  return snapshot;
}

/**
 * Holds what the inner share prints until the push is done, so a refused or
 * failed push never leaves a "shared" line or a `committed: true` document on
 * stdout.
 */
async function withHeldStdout<T>(
  action: () => Promise<T>,
): Promise<{ value: T; held: string }> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const value = await action();
    return { value, held: lines.join("\n") };
  } finally {
    console.log = original;
  }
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
  let held = "";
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
        held = (
          await withHeldStdout(() =>
            input.share({
              ...opts,
              boundRepo: worktree,
              suppressGuidance: true,
            }),
          )
        ).held;
        return { value: null, committed: (await headSha(worktree)) !== before };
      },
      label: () => `${kind}/${name}`,
      branch: () => proposalBranch(kind, name),
      message: () => opts.message ?? `capshelf: share ${kind}/${name}`,
      key: () => proposalKey(project, itemLabel(kind, name)),
      paths: () => itemPaths(kind, name),
      ...(opts.sendMine === true && { choice: "send-mine" as const }),
    });
    const proposed = outcome.mode === "pr" && outcome.push !== undefined;
    if (proposed) await restoreMetadata(snapshot);
    if (opts.json) printShareJson(held, outcome, proposed);
    else {
      // In pr mode the inner "shared" report is not true for this project.
      if (!proposed && held.length > 0) console.log(held);
      printShareOutcome(outcome, `${kind}/${name}`);
    }
    return outcome;
  } catch (error) {
    if (wrote) await restoreMetadata(snapshot);
    throw error;
  }
}

/** The inner JSON document, plus the push and whether the project tracks it. */
function printShareJson(
  held: string,
  outcome: PublishOutcome<null>,
  proposed: boolean,
): void {
  let document: ConfigValue;
  try {
    document = parseJsonc(held);
  } catch {
    if (held.length > 0) console.log(held);
    return;
  }
  const base = isConfigObject(document) ? document : { result: document };
  console.log(
    JSON.stringify(
      {
        ...base,
        ...(outcome.push !== undefined && { push: outcome.push }),
        ...(proposed && { tracked: false }),
      },
      null,
      2,
    ),
  );
}

function printShareOutcome(outcome: PublishOutcome<null>, item: string): void {
  const push = outcome.push;
  if (push === undefined) return;
  if (push.mode === "direct") {
    console.log(`  pushed to ${push.branch}`);
    return;
  }
  console.log("");
  console.log(
    push.unchanged
      ? `✓ your new ${item} is already waiting for review; nothing new to send`
      : `✓ your new ${item} is waiting for review`,
  );
  printPullRequestLine(push);
  console.log("  this project starts to track it after the merge. Then run:");
  console.log(`    ${PRODUCT_NAME} add ${item}`);
}
