import { assertSafeItemName } from "./assert";
import { loadLocalLock, loadLock } from "./lock";
import type { Lock } from "./lock";
import { NotFoundError } from "./errors";
import { PRODUCT_NAME } from "./identity";
import { ITEM_KINDS, isItemKind, listMasterItems } from "./master";
import type { ItemKind, MasterItem } from "./master";
import { parseLockKey } from "./installed";
import type { ItemSource } from "./installed";

export interface ItemRef {
  kind?: ItemKind;
  name: string;
}

export function parseItemRef(input: string): ItemRef {
  const raw = input.trim();
  if (!raw) throw new Error("empty item ref");
  // ":" is reserved for future shelf-qualified refs (<shelf>:<kind>/<name>).
  // Do not "fix" this restriction away.
  if (raw.includes(":")) {
    throw new Error(
      `invalid item ref "${input}" (":" is reserved for future shelf-qualified refs)`,
    );
  }

  const parts = raw.split("/");
  if (parts.length === 1) {
    return { name: requireName(parts[0]!, input) };
  }
  if (parts.length === 2) {
    const [kind, name] = parts;
    if (!kind || !isItemKind(kind)) {
      const base = `invalid item kind "${kind ?? ""}" in "${input}" (supported: ${ITEM_KINDS.join(", ")})`;
      // Bundles are intercepted by add/show before this parser, so point agents
      // there instead of dead-ending.
      if (kind === "bundles") {
        throw new Error(
          `${base}\n  bundles are not items — they expand at install time; use: capshelf add ${raw}, capshelf show ${raw}`,
        );
      }
      throw new Error(base);
    }
    return { kind, name: requireName(name!, input) };
  }
  if (parts[0] === "data" || parts[0] === "system") {
    throw new Error(
      `"${input}" looks like a lock key; use ${parts[1]}/${parts.slice(2).join("/")} instead`,
    );
  }
  throw new Error(
    `invalid item ref "${input}" (expected <name> or <kind>/<name>)`,
  );
}

export function formatItemRef(ref: ItemRef): string {
  return ref.kind ? `${ref.kind}/${ref.name}` : ref.name;
}

export function isAddressableItemName(kind: ItemKind, name: string): boolean {
  try {
    const parsed = parseItemRef(`${kind}/${name}`);
    return parsed.kind === kind && parsed.name === name;
  } catch {
    return false;
  }
}

export async function findMasterItemByRef(
  dataRepo: string,
  ref: ItemRef,
): Promise<MasterItem | null> {
  const items = await listMasterItems(dataRepo, ref.kind);
  const matches = items.filter((i) => i.name === ref.name);
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error(
      `ambiguous item "${ref.name}": found ${matches.map((m) => `${m.kind}/${m.name}`).join(", ")}; use kind/name`,
    );
  }
  return matches[0] ?? null;
}

export function lockKeysForRef(lock: Lock, ref: ItemRef): string[] {
  return Object.keys(lock.items).filter((key) => {
    const parsed = parseLockKey(key);
    return (
      parsed.name === ref.name &&
      (ref.kind === undefined || parsed.kind === ref.kind)
    );
  });
}

export function lockKeyForRef(
  lock: Lock,
  ref: ItemRef,
  source?: ItemSource,
): string | null {
  const keys = lockKeysForRef(lock, ref).filter((key) => {
    if (!source) return true;
    return parseLockKey(key).source === source;
  });
  if (keys.length === 0) return null;
  if (keys.length > 1) {
    throw new Error(
      `ambiguous item "${ref.name}": found ${keys
        .map((key) => {
          const parsed = parseLockKey(key);
          return `${parsed.kind}/${parsed.name}`;
        })
        .join(", ")}; use kind/name`,
    );
  }
  return keys[0] ?? null;
}

export async function assertNotTrackedInOtherScope(
  project: string,
  ref: ItemRef,
  verb: string,
  local: boolean,
): Promise<void> {
  const otherLock = local
    ? await loadLock(project)
    : await loadLocalLock(project);
  const [otherKey] = lockKeysForRef(otherLock, ref)
    .filter((key) => parseLockKey(key).source === "data")
    .sort();
  if (!otherKey) return;
  const parsed = parseLockKey(otherKey);
  const display = `${parsed.kind}/${parsed.name}`;
  throw new NotFoundError(
    local
      ? `not tracked in local scope: ${display}\n` +
          `  found in project scope; run: ${PRODUCT_NAME} ${verb} ${display}`
      : `not tracked in project scope: ${display}\n` +
          `  found in local scope; run: ${PRODUCT_NAME} ${verb} ${display} --local`,
  );
}

function requireName(name: string, input: string): string {
  if (!name) throw new Error(`invalid item ref "${input}" (missing name)`);
  // Shared traversal, absolute and option-name rejection, the same invariant
  // the manifest and lockfile boundaries enforce, so `../../evil` is refused
  // here too, not just a bare `..`.
  assertSafeItemName(name, `item ref "${input}"`);
  if (name.includes(":")) {
    throw new Error(
      `invalid item name "${name}" (":" is reserved for future shelf-qualified refs)`,
    );
  }
  return name;
}
