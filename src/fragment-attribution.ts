/**
 * Which fragment owns a value that the user changed in a generated output
 * file, such as `.claude/settings.json`. Capshelf builds the expected managed
 * values from each fragment at its locked commit and compares them with the
 * file. List order is not a change: lists compare as sets.
 *
 *   A value that one fragment gives, changed or removed: that fragment.
 *   A value that several fragments give: every one of them, so a caller can
 *   ask or refuse.
 *   A value that no fragment gives: project-only, never attributed here.
 */
import {
  cloneConfig,
  isConfigObject,
  mergeConfigObjects,
  stableStringifyConfig,
} from "./config-values";
import type { ConfigObject, ConfigValue } from "./config-values";
import type { FragmentValue } from "./fragments";

export type FragmentChange =
  | { kind: "set"; path: string[]; value: ConfigValue; owners: string[] }
  | { kind: "remove"; path: string[]; owners: string[] }
  | {
      kind: "remove-element";
      path: string[];
      element: ConfigValue;
      owners: string[];
    };

function valueAt(
  value: ConfigValue | undefined,
  path: readonly string[],
): ConfigValue | undefined {
  let current = value;
  for (const key of path) {
    if (!isConfigObject(current) || !Object.hasOwn(current, key)) {
      return undefined;
    }
    current = current[key];
  }
  return current;
}

function sameValue(
  a: ConfigValue | undefined,
  b: ConfigValue | undefined,
): boolean {
  return stableStringifyConfig(a) === stableStringifyConfig(b);
}

function ownersOfPath(
  fragments: readonly FragmentValue[],
  path: readonly string[],
): string[] {
  return fragments
    .filter((fragment) => valueAt(fragment.value, path) !== undefined)
    .map((fragment) => fragment.source.relPath);
}

function ownersOfElement(
  fragments: readonly FragmentValue[],
  path: readonly string[],
  element: ConfigValue,
): string[] {
  const key = stableStringifyConfig(element);
  return fragments
    .filter((fragment) => {
      const list = valueAt(fragment.value, path);
      return (
        Array.isArray(list) &&
        list.some((entry) => stableStringifyConfig(entry) === key)
      );
    })
    .map((fragment) => fragment.source.relPath);
}

function walk(
  managed: ConfigValue,
  current: ConfigValue | undefined,
  path: string[],
  fragments: readonly FragmentValue[],
  out: FragmentChange[],
): void {
  if (isConfigObject(managed)) {
    if (!isConfigObject(current)) {
      if (current === undefined) {
        out.push({
          kind: "remove",
          path,
          owners: ownersOfPath(fragments, path),
        });
      } else {
        out.push({
          kind: "set",
          path,
          value: cloneConfig(current),
          owners: ownersOfPath(fragments, path),
        });
      }
      return;
    }
    for (const [key, child] of Object.entries(managed)) {
      walk(
        child,
        Object.hasOwn(current, key) ? current[key] : undefined,
        [...path, key],
        fragments,
        out,
      );
    }
    return;
  }
  if (Array.isArray(managed)) {
    if (!Array.isArray(current)) {
      if (current === undefined) {
        out.push({
          kind: "remove",
          path,
          owners: ownersOfPath(fragments, path),
        });
      } else {
        out.push({
          kind: "set",
          path,
          value: cloneConfig(current),
          owners: ownersOfPath(fragments, path),
        });
      }
      return;
    }
    const present = new Set(current.map(stableStringifyConfig));
    for (const element of managed) {
      if (present.has(stableStringifyConfig(element))) continue;
      out.push({
        kind: "remove-element",
        path,
        element: cloneConfig(element),
        owners: ownersOfElement(fragments, path, element),
      });
    }
    return;
  }
  if (current === undefined) {
    out.push({ kind: "remove", path, owners: ownersOfPath(fragments, path) });
  } else if (!sameValue(current, managed)) {
    out.push({
      kind: "set",
      path,
      value: cloneConfig(current),
      owners: ownersOfPath(fragments, path),
    });
  }
}

/** The managed values that the output no longer holds as the fragments say. */
export function attributeOutputChanges(
  current: ConfigObject,
  fragments: readonly FragmentValue[],
): FragmentChange[] {
  const managed = mergeConfigObjects(fragments.map((f) => f.value));
  const out: FragmentChange[] = [];
  walk(managed, current, [], fragments, out);
  return out;
}

function setAt(
  target: ConfigObject,
  path: readonly string[],
  value: ConfigValue,
): void {
  let node = target;
  for (const key of path.slice(0, -1)) {
    const next = node[key];
    if (!isConfigObject(next)) {
      const created: ConfigObject = {};
      node[key] = created;
      node = created;
    } else {
      node = next;
    }
  }
  const last = path.at(-1);
  if (last !== undefined) node[last] = value;
}

function removeAt(target: ConfigObject, path: readonly string[]): void {
  const parent = valueAt(target, path.slice(0, -1));
  const last = path.at(-1);
  if (isConfigObject(parent) && last !== undefined) delete parent[last];
  pruneEmpty(target, path.slice(0, -1));
}

/** An object that lost its last key goes too, like `removeManagedValue`. */
function pruneEmpty(target: ConfigObject, path: readonly string[]): void {
  for (let depth = path.length; depth > 0; depth--) {
    const prefix = path.slice(0, depth);
    const node = valueAt(target, prefix);
    if (!isConfigObject(node) || Object.keys(node).length > 0) return;
    const parent = valueAt(target, prefix.slice(0, -1));
    if (isConfigObject(parent)) delete parent[prefix.at(-1)!];
  }
}

/**
 * The fragment's new value: its old value with the changes applied. A
 * picked path adds the output's value there, minus what other fragments
 * already give.
 */
export function applyFragmentChanges(input: {
  value: ConfigObject;
  changes: readonly FragmentChange[];
  picks?: readonly string[][];
  current?: ConfigObject;
  others?: readonly FragmentValue[];
}): ConfigObject {
  const next = cloneConfig(input.value);
  if (!isConfigObject(next)) throw new Error("fragment value is an object");
  for (const change of input.changes) {
    if (change.kind === "set")
      setAt(next, change.path, cloneConfig(change.value));
    else if (change.kind === "remove") removeAt(next, change.path);
    else {
      const list = valueAt(next, change.path);
      if (!Array.isArray(list)) continue;
      const key = stableStringifyConfig(change.element);
      const kept = list.filter((entry) => stableStringifyConfig(entry) !== key);
      if (kept.length > 0) setAt(next, change.path, kept);
      else removeAt(next, change.path);
    }
  }
  for (const path of input.picks ?? []) {
    const picked = valueAt(input.current, path);
    if (picked === undefined) continue;
    if (Array.isArray(picked)) {
      const given = new Set(
        (input.others ?? []).flatMap((other) => {
          const list = valueAt(other.value, path);
          return Array.isArray(list) ? list.map(stableStringifyConfig) : [];
        }),
      );
      const existing = valueAt(next, path);
      const mine = Array.isArray(existing) ? existing : [];
      const have = new Set(mine.map(stableStringifyConfig));
      const added = picked.filter((entry) => {
        const key = stableStringifyConfig(entry);
        return !given.has(key) && !have.has(key);
      });
      setAt(next, path, [
        ...mine,
        ...added.map((entry): ConfigValue => cloneConfig(entry)),
      ]);
    } else {
      setAt(next, path, cloneConfig(picked));
    }
  }
  return next;
}

export function describeChange(change: FragmentChange): string {
  const path = change.path.join(".");
  switch (change.kind) {
    case "set":
      return `${path} changed`;
    case "remove":
      return `${path} removed`;
    case "remove-element":
      return `${path}[-] ${stableStringifyConfig(change.element)}`;
  }
}
