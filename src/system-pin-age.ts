import { CLI_VERSION, SYSTEM_ITEMS, shaOfSystemItem } from "./bundled";
import { PRODUCT_NAME } from "./identity";
import { loadLock, systemKey } from "./lock";
import type { SystemLockEntry } from "./lock";
import { compareStableVersions } from "./stable-version";

/**
 * How a project's system pin relates to the bundle in this binary. `newer`
 * means a later capshelf wrote the pin, so `update` would downgrade it.
 */
export type SystemPinAge = "current" | "older" | "newer";

export function systemPinAge(
  entry: SystemLockEntry,
  bundledSha: string,
): SystemPinAge {
  if (entry.sha === bundledSha) return "current";
  return writtenByNewerBinary(entry.cliVersion) ? "newer" : "older";
}

/**
 * A pin whose version does not parse, such as a prerelease, counts as older,
 * so the advice is the `update` that the binary can carry out.
 */
export function writtenByNewerBinary(cliVersion: string): boolean {
  try {
    return compareStableVersions(cliVersion, CLI_VERSION) > 0;
  } catch {
    return false;
  }
}

export function upgradeAdvice(cliVersion: string): string {
  return `it comes from ${PRODUCT_NAME} ${cliVersion}, and this ${PRODUCT_NAME} is ${CLI_VERSION}. Upgrade ${PRODUCT_NAME}. Do not run update, because it would restore the older version`;
}

export type SystemPinNoticeCode =
  | "system_skill_older"
  | "system_skill_newer"
  | "system_skill_edited"
  | "system_skill_updated";

export interface SystemPinNotice {
  code: SystemPinNoticeCode;
  /** Kind-qualified ref, for example `skills/capshelf`. */
  item: string;
  message: string;
  action: string;
}

export function formatSystemPinNotice(notice: SystemPinNotice): string {
  const glyph = notice.code === "system_skill_updated" ? "✓" : "⚠";
  return `${glyph} ${notice.message}\n  ${notice.action}`;
}

export function olderPinNotice(ref: string): SystemPinNotice {
  return {
    code: "system_skill_older",
    item: ref,
    message: `this project's ${ref} is from an older ${PRODUCT_NAME}`,
    action: `run: ${PRODUCT_NAME} update ${ref}, then commit the changed files`,
  };
}

/** One notice per system pin that differs from this binary's bundle. */
export async function systemPinNotices(
  project: string,
): Promise<SystemPinNotice[]> {
  const lock = await loadLock(project);
  const notices: SystemPinNotice[] = [];
  for (const item of SYSTEM_ITEMS) {
    const entry = lock.items[systemKey(item.kind, item.name)];
    if (entry?.source !== "system") continue;
    const age = systemPinAge(entry, await shaOfSystemItem(item));
    const ref = `${item.kind}/${item.name}`;
    if (age === "older") {
      notices.push(olderPinNotice(ref));
    } else if (age === "newer") {
      notices.push({
        code: "system_skill_newer",
        item: ref,
        message: `this project's ${ref} is newer than this ${PRODUCT_NAME}`,
        action: upgradeAdvice(entry.cliVersion),
      });
    }
  }
  return notices;
}
