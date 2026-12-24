/**
 * Saves of the project's metadata files keep the changes of a command that
 * ran at the same time.
 *
 * Each command reads a whole file, changes some keys, and writes the whole
 * file back. Without this module, two commands that run at the same time keep
 * only the keys of the one that writes last, while both install their files.
 *
 * A save takes the project lock for a few milliseconds, reads the file again,
 * and applies only what this process changed since it last read or wrote the
 * file. A key that both changed in different ways stops the save with exit 3.
 * The lock is never held across a question, a fetch, or a push.
 *
 * Limit: the baseline is the file as this process last read it, or the
 * document that it last saved. A
 * command that reads the file twice and saves an object from the first read
 * can still drop a change that another command made between the two reads,
 * as every save did before this module.
 */
import { readFile } from "node:fs/promises";
import {
  isPlainConfigObject,
  stableStringifyConfig,
  type ConfigObject,
  type ConfigValue,
} from "./config-values";
import { PreconditionError } from "./errors";
import { atomicWriteFile, isErrno } from "./fs-utils";
import { PRODUCT_NAME } from "./identity";
import { assertInScope } from "./path-safety";
import { acquireProjectLock } from "./project-lock";

const lastSeen = new Map<string, string>();

/** Records the document that a load read from `path`. */
export function rememberDocument(path: string, document: ConfigValue): void {
  lastSeen.set(path, JSON.stringify(document));
}

function equal(
  a: ConfigValue | undefined,
  b: ConfigValue | undefined,
): boolean {
  return stableStringifyConfig(a) === stableStringifyConfig(b);
}

function isScalarList(value: ConfigValue | undefined): value is ConfigValue[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => !Array.isArray(entry) && !isPlainConfigObject(entry))
  );
}

class MergeConflict extends Error {
  readonly key: string;
  constructor(key: string) {
    super(key);
    this.key = key;
  }
}

/** Keeps the order of `theirs`, drops what ours removed, adds what ours added. */
function mergeLists(
  base: ConfigValue[],
  ours: ConfigValue[],
  theirs: ConfigValue[],
): ConfigValue[] {
  const key = (value: ConfigValue) => stableStringifyConfig(value);
  const baseKeys = new Set(base.map(key));
  const oursKeys = new Set(ours.map(key));
  const removed = new Set([...baseKeys].filter((k) => !oursKeys.has(k)));
  const merged = theirs.filter((value) => !removed.has(key(value)));
  const present = new Set(merged.map(key));
  for (const value of ours) {
    const k = key(value);
    if (!baseKeys.has(k) && !present.has(k)) {
      merged.push(value);
      present.add(k);
    }
  }
  return merged;
}

/** Three-way merge. `undefined` is an absent key. */
function merge3(
  base: ConfigValue | undefined,
  ours: ConfigValue | undefined,
  theirs: ConfigValue | undefined,
  path: string[],
): ConfigValue | undefined {
  if (equal(ours, base)) return theirs;
  if (equal(theirs, base) || equal(ours, theirs)) return ours;
  if (
    isPlainConfigObject(base) &&
    isPlainConfigObject(ours) &&
    isPlainConfigObject(theirs)
  ) {
    const merged: ConfigObject = {};
    const keys = new Set([
      ...Object.keys(theirs),
      ...Object.keys(ours),
      ...Object.keys(base),
    ]);
    for (const key of keys) {
      const value = merge3(base[key], ours[key], theirs[key], [...path, key]);
      if (value !== undefined) merged[key] = value;
    }
    return merged;
  }
  if (isScalarList(base) && isScalarList(ours) && isScalarList(theirs)) {
    return mergeLists(base, ours, theirs);
  }
  throw new MergeConflict(path.join("."));
}

async function readCurrent(path: string): Promise<ConfigValue | null> {
  try {
    const parsed: ConfigValue = JSON.parse(await readFile(path, "utf-8"));
    return parsed;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
}

/**
 * Writes `ours` to `path`, merged with the changes that another process made
 * since this process last read or wrote the file. `serialize` validates and
 * formats the merged document.
 */
export async function saveMergedDocument(input: {
  project: string;
  path: string;
  ours: ConfigValue;
  serialize: (document: ConfigValue) => string;
}): Promise<void> {
  const { project, path, ours, serialize } = input;
  // Before the read: a link that leaves the project is refused, never read.
  await assertInScope({ root: project }, path);
  const release = await acquireProjectLock(project);
  try {
    const seen = lastSeen.get(path);
    const current = await readCurrent(path);
    let document = ours;
    if (seen !== undefined && current !== null) {
      const base: ConfigValue = JSON.parse(seen);
      try {
        document = merge3(base, ours, current, []) ?? ours;
      } catch (error) {
        if (!(error instanceof MergeConflict)) throw error;
        throw new PreconditionError(
          `another ${PRODUCT_NAME} command changed ${error.key || "the file"} in ${path} at the same time`,
          {
            hint: `the command stopped before it saved this file. Run ${PRODUCT_NAME} status, then run the command again`,
          },
        );
      }
    }
    await atomicWriteFile(path, serialize(document), { root: project });
    // The baseline is this command's own document, not the merged file. A
    // command can save the same object again, and that object does not hold
    // the keys that the merge took from another command. With the merged
    // file as the baseline, the second save removed them. MergedSave.tla
    // found this.
    lastSeen.set(path, JSON.stringify(ours));
  } finally {
    await release();
  }
}
