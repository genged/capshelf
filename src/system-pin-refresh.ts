import { relative } from "node:path";
import { SYSTEM_ITEMS, shaOfSystemItem, systemLockEntryFor } from "./bundled";
import { PRODUCT_NAME } from "./identity";
import { shaOfInstalled } from "./installed";
import { contentSourceFor } from "./item-source";
import { assertWritableLock, loadLock, saveLock, systemKey } from "./lock";
import { loadManifest } from "./manifest";
import { lockPath } from "./paths";
import { materializeLockEntry } from "./materialize";
import { systemPinAge, systemPinNotices } from "./system-pin-age";
import type { SystemPinNotice } from "./system-pin-age";

/**
 * Replaces each system item that an older binary pinned, when nobody edited
 * the installed copy. The binary owns this content and nobody can promote it,
 * so a write command brings it up to date instead of leaving a stale guide
 * for agents. A newer pin is never replaced, so teammates on two versions do
 * not undo each other.
 */
export async function refreshOlderSystemPins(
  project: string,
): Promise<SystemPinNotice[]> {
  const lock = await loadLock(project);
  const notices: SystemPinNotice[] = [];
  const updates: { key: string; ref: string; path: string }[] = [];
  const writable = assertWritableLock(lock, `${PRODUCT_NAME} skill refresh`);
  const manifest = await loadManifest(project);

  for (const item of SYSTEM_ITEMS) {
    const key = systemKey(item.kind, item.name);
    const entry = writable.items[key];
    if (entry?.source !== "system") continue;
    const sha = await shaOfSystemItem(item);
    const ref = `${item.kind}/${item.name}`;
    const age = systemPinAge(entry, sha);
    if (age !== "older") continue;

    const installed = await shaOfInstalled(project, item.kind, item.name);
    if (installed !== null && installed !== entry.sha) {
      notices.push({
        code: "system_skill_edited",
        item: ref,
        message: `this project's ${ref} is from an older ${PRODUCT_NAME} and has local edits`,
        action: `review: ${PRODUCT_NAME} status ${ref} --diff-view installed, then replace them: ${PRODUCT_NAME} update ${ref} --discard-local`,
      });
      continue;
    }

    const next = systemLockEntryFor(sha, entry);
    const { path } = await materializeLockEntry({
      project,
      source: contentSourceFor({
        entry: next,
        kind: item.kind,
        name: item.name,
      }),
      kind: item.kind,
      name: item.name,
      key,
      manifest,
      entry: next,
      previous: {
        entry,
        source: contentSourceFor({ entry, kind: item.kind, name: item.name }),
      },
      scope: "project",
    });
    writable.items[key] = next;
    updates.push({ key, ref, path });
  }

  if (updates.length > 0) {
    // Files first, then the lock, the same order `init` and `update` use.
    await saveLock(project, writable);
    const lockFile = relative(project, lockPath(project));
    for (const update of updates) {
      notices.push({
        code: "system_skill_updated",
        item: update.ref,
        message: `updated ${update.ref} to match this ${PRODUCT_NAME}`,
        action: `commit the changed files: ${relative(project, update.path)} and ${lockFile}`,
      });
    }
  }
  return notices;
}

/** Keeps the read-only notice when the refresh cannot run. */
export async function refreshOrWarn(
  project: string,
): Promise<SystemPinNotice[]> {
  try {
    return await refreshOlderSystemPins(project);
  } catch {
    return await systemPinNotices(project);
  }
}
