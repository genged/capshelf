/**
 * Remote rows live in a separate file, not the project lock, because they are
 * not `LockEntryV4` (no `needs`) and would widen the type every lock consumer
 * reads. The file is gitignored (local scope) and is version 2 only when a row
 * holds `plugins`, so older capshelf can read skills-only files.
 */
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  assertSafeItemName,
  isSafeGitRef,
  isSafeItemName,
  isSafeItemRoot,
} from "./assert";
import { isConfigObject, type ConfigValue } from "./config-values";
import { PreconditionError } from "./errors";
import { ensureDir, isErrno } from "./fs-utils";
import { rememberDocument, saveMergedDocument } from "./merged-save";
import { PRODUCT_NAME, REMOTES_LOCK_FILE } from "./identity";
import type { ItemRef } from "./item-ref";
import { ensureGitignored } from "./local-config";
import { remotesLockPath } from "./paths";
import { PIN_DIGEST_PATTERN } from "./pin";

export const REMOTES_LOCK_VERSION = 2 as const;

export const REMOTE_ITEM_KINDS = ["skills", "plugins"] as const;
export type RemoteItemKind = (typeof REMOTE_ITEM_KINDS)[number];

function isRemoteItemKind(value: string | undefined): value is RemoteItemKind {
  return (
    value !== undefined && REMOTE_ITEM_KINDS.some((kind) => kind === value)
  );
}

const REMOTE_KEY_PREFIX = "remote";

/**
 * Full object names only: an abbreviation asks Git to guess, and in `git show
 * <rev>:<path>` a trailing `:<path>` defeats any `--` guard.
 */
const FullGitCommitSchema = z
  .string()
  .regex(
    /^([0-9a-f]{40}|[0-9a-f]{64})$/,
    "sourceCommit must be a full lowercase hex git object name",
  );

const SourcePinDigestSchema = z
  .string()
  .regex(PIN_DIGEST_PATTERN, "sourcePinDigest must be 64 lowercase hex chars");

const RemoteLockEntrySchema = z
  .object({
    upstream: z.string().min(1),
    ref: z.string().refine(isSafeGitRef, "ref must be a plain branch or tag"),
    subpath: z
      .string()
      .refine(isSafeItemRoot, "subpath must stay inside the repository"),
    sourceCommit: FullGitCommitSchema,
    sourcePinDigest: SourcePinDigestSchema,
    appliedAt: z.string(),
    lastChecked: z.string().optional(),
    upstreamHead: FullGitCommitSchema.optional(),
    upstreamPinDigest: SourcePinDigestSchema.optional(),
  })
  .superRefine((entry, ctx) => {
    // A head without a timestamp would claim an undated measurement; a
    // timestamp alone is valid (ref gone, read as `missing_upstream`).
    if (entry.upstreamHead !== undefined && entry.lastChecked === undefined)
      ctx.addIssue({
        code: "custom",
        message: "upstreamHead requires the lastChecked it was read at",
      });
    // A digest may be absent beside a head (item gone from its subpath), but
    // never the reverse.
    if (
      entry.upstreamPinDigest !== undefined &&
      entry.upstreamHead === undefined
    )
      ctx.addIssue({
        code: "custom",
        message: "upstreamPinDigest requires the upstreamHead it was read at",
      });
  });

const RemotesLockSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    items: z.record(z.string(), RemoteLockEntrySchema).default({}),
  })
  .superRefine((lock, ctx) => {
    for (const key of Object.keys(lock.items)) {
      let kind: RemoteItemKind;
      try {
        kind = parseRemoteKey(key).kind;
      } catch (error) {
        ctx.addIssue({
          code: "custom",
          path: ["items", key],
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      // A version 1 file predates `plugins`, so capshelf 0.13 could not read
      // such a row; only a hand-edited file can produce it.
      if (kind === "plugins" && lock.version === 1) {
        ctx.addIssue({
          code: "custom",
          path: ["items", key],
          message: "plugins rows need remotes lock version 2",
        });
      }
    }
  });

export interface RemoteLockEntry {
  upstream: string;
  ref: string;
  subpath: string;
  sourceCommit: string;
  sourcePinDigest: string;
  appliedAt: string;
  /** Failed checks must not make a stale upstream measurement look fresh. */
  lastChecked?: string;
  upstreamHead?: string;
  /**
   * This digest, not `upstreamHead`, decides `update_available`, since skills
   * in one repository share a commit. Absent beside a set head means the item
   * left `subpath`.
   */
  upstreamPinDigest?: string;
}

export interface RemotesLock {
  version: 1 | 2;
  items: Record<string, RemoteLockEntry>;
}

export function emptyRemotesLock(): RemotesLock {
  return { version: 1, items: {} };
}

export function remoteKey(kind: RemoteItemKind, name: string): string {
  return `${REMOTE_KEY_PREFIX}/${kind}/${name}`;
}

export interface RemoteKeyParts {
  kind: RemoteItemKind;
  name: string;
}

export function parseRemoteKey(key: string): RemoteKeyParts {
  const [prefix, kind, ...nameParts] = key.split("/");
  if (prefix !== REMOTE_KEY_PREFIX || nameParts.length === 0) {
    throw new Error(
      `invalid remote key: ${key} (expected ${REMOTE_KEY_PREFIX}/<${REMOTE_ITEM_KINDS.join("|")}>/<name>)`,
    );
  }
  if (!isRemoteItemKind(kind)) {
    throw new Error(
      `unsupported remote key kind: ${kind ?? "(missing)"} (only ${REMOTE_ITEM_KINDS.join(", ")} can be pulled from a repository)`,
    );
  }
  const name = nameParts.join("/");
  assertSafeItemName(name, `remote key ${key}`);
  return { kind, name };
}

/**
 * With no kind named both kinds are searched, since a bare name doesn't say
 * which one a repository published.
 */
export function remoteKeysForRef(lock: RemotesLock, ref: ItemRef): string[] {
  if (ref.kind !== undefined && !isRemoteItemKind(ref.kind)) return [];
  if (!isSafeItemName(ref.name)) return [];
  const kinds: readonly RemoteItemKind[] = isRemoteItemKind(ref.kind)
    ? [ref.kind]
    : REMOTE_ITEM_KINDS;
  const wanted = new Set(kinds.map((kind) => remoteKey(kind, ref.name)));
  return Object.keys(lock.items).filter((key) => wanted.has(key));
}

/**
 * Refuses a bare name that selects both kinds: both install to one folder, so
 * picking one silently would let `rm` drop one owner's row or `apply`/`update`
 * reconcile both into one folder.
 */
export function remoteKeysForNamedRef(
  lock: RemotesLock,
  ref: ItemRef,
): string[] {
  const keys = remoteKeysForRef(lock, ref);
  if (keys.length > 1) {
    const found = keys
      .map((key) => {
        const parts = parseRemoteKey(key);
        return `${parts.kind}/${parts.name}`;
      })
      .sort()
      .join(", ");
    throw new PreconditionError(
      `ambiguous item "${ref.name}": found ${found}; use kind/name`,
    );
  }
  return keys;
}

export async function loadRemotesLock(project: string): Promise<RemotesLock> {
  const path = remotesLockPath(project);
  try {
    const document: ConfigValue = JSON.parse(await readFile(path, "utf-8"));
    rememberDocument(path, document);
    return parseRemotesLock(document);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return emptyRemotesLock();
    throw error;
  }
}

export async function saveRemotesLock(
  project: string,
  lock: RemotesLock,
): Promise<void> {
  const path = remotesLockPath(project);
  await ensureDir(dirname(path), { root: project });
  await saveMergedDocument({
    project,
    path,
    ours: JSON.parse(serializeRemotesLock(lock)),
    serialize: (document) => {
      if (!isConfigObject(document))
        throw new Error("remotes lock is not an object");
      return serializeRemotesLock(RemotesLockSchema.parse(document));
    },
  });
  // Deliberately not `saveLocalConfig`: a project may hold remote rows with no
  // data-repo binding, which `LocalConfigSchema` requires.
  await ensureGitignored(project, REMOTES_LOCK_FILE);
}

/**
 * Strict-parse before publishing so a refined-out candidate fails first; the
 * version is computed from the rows so removing the last plugin row lets
 * capshelf 0.13 read the file again.
 */
export function serializeRemotesLock(lock: RemotesLock): string {
  const version: 1 | 2 = Object.keys(lock.items).some(
    (key) => parseRemoteKey(key).kind === "plugins",
  )
    ? 2
    : 1;
  const parsed = RemotesLockSchema.parse({ ...lock, version });
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

const VersionProbe = z.object({ version: z.number().optional() });

export function parseRemotesLock(value: ConfigValue): RemotesLock {
  const probe = VersionProbe.safeParse(value);
  const version = probe.success ? probe.data.version : undefined;
  if (version !== undefined && version > REMOTES_LOCK_VERSION) {
    throw new Error(
      `remotes lock version ${version} is newer than this ${PRODUCT_NAME} supports — upgrade ${PRODUCT_NAME}`,
    );
  }
  return RemotesLockSchema.parse(value);
}
