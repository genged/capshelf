import { existsSync } from "node:fs";
import {
  HOME_ENV,
  LOCAL_CONFIG_FILE,
  MANIFEST_FILE,
  METADATA_DIR,
  PRODUCT_NAME,
} from "./identity";
import { DataRepoNotConfiguredError } from "./errors";
import { loadLocalConfig } from "./local-config";
import type { Manifest } from "./manifest";
import { normalizePath } from "./paths";
import { RepoReads } from "./repo-reads";
import { verifyDataRepoUpstream } from "./upstream-check";
import { HOME_ENV_DEPRECATION } from "./deprecations";
import {
  ensureOwnedClone,
  manifestUpstream,
  ownedClonePath,
} from "./owned-clone";

// Lives here, not in paths.ts, because it depends on
// manifest/local-config/upstream-check; this keeps paths.ts a leaf and avoids
// an import cycle.

interface ResolveOpts {
  override?: string;
  manifest?: Manifest | null;
  project?: string;
  /** Shares the Git reads of one observation. Omitted, each call reads. */
  reads?: RepoReads;
  /**
   * Clone the upstream into the owned path when no clone is there. Only a
   * command that needs the data repo asks for this.
   */
  clone?: boolean;
}

export type CandidateSource = "override" | "local" | "env" | "owned";

interface DataRepoCandidate {
  path: string;
  /**
   * Recorded bindings can go stale (clone moved, renamed, or not restored); a
   * `--data` value is typed into the running command so it cannot.
   */
  source: CandidateSource;
}

interface RejectedBinding {
  path: string;
  source: Exclude<CandidateSource, "override" | "owned">;
  reason: "does not exist" | "is not a Git repository";
}

interface Resolution {
  path: string | null;
  source: CandidateSource | null;
  rejected: RejectedBinding | null;
}

let homeEnvWarned = false;

async function candidateDataRepo(
  opts: ResolveOpts,
): Promise<DataRepoCandidate | null> {
  if (opts.override) {
    return { path: normalizePath(opts.override), source: "override" };
  }
  if (opts.project) {
    const localConfig = await loadLocalConfig(opts.project);
    if (localConfig) {
      return {
        path: normalizePath(localConfig.dataRepo, opts.project),
        source: "local",
      };
    }
  }
  const home = process.env[HOME_ENV];
  if (home) {
    if (!homeEnvWarned) {
      homeEnvWarned = true;
      console.error(HOME_ENV_DEPRECATION);
    }
    return { path: normalizePath(home), source: "env" };
  }
  const upstream = manifestUpstream(opts.manifest);
  if (upstream !== null) {
    return { path: ownedClonePath(upstream), source: "owned" };
  }
  return null;
}

/**
 * Check for a Git repository before asking it for `origin`. A path that holds
 * no repository answers "no origin", and the repair for that upstream error
 * cannot run in a directory that does not exist.
 */
async function resolveBinding(opts: ResolveOpts): Promise<Resolution> {
  const candidate = await candidateDataRepo(opts);
  if (candidate === null) return { path: null, source: null, rejected: null };
  const reads = opts.reads ?? new RepoReads();
  if (candidate.source === "owned") {
    if (!existsSync(candidate.path)) {
      if (opts.clone !== true) {
        return { path: null, source: null, rejected: null };
      }
      await cloneOwned(opts.manifest, null);
    } else if (opts.manifest) {
      await verifyDataRepoUpstream(candidate.path, opts.manifest, (repo) =>
        reads.originRemoteUrl(repo),
      );
    }
    return { path: candidate.path, source: "owned", rejected: null };
  }
  const present = existsSync(candidate.path);
  if (present && (await reads.isGitRepo(candidate.path))) {
    if (opts.manifest) {
      await verifyDataRepoUpstream(candidate.path, opts.manifest, (repo) =>
        reads.originRemoteUrl(repo),
      );
    }
    return { path: candidate.path, source: candidate.source, rejected: null };
  }
  // A recorded binding with no clone is treated as no binding, routing to the
  // clone-and-rebind repair; a `--data` path is returned as-is so
  // `assertDataRepoRoot` names the wrong path.
  if (candidate.source === "override") {
    return { path: candidate.path, source: "override", rejected: null };
  }
  // A stale recorded binding falls back to the owned clone of the declared
  // upstream, which needs no binding.
  const upstream = manifestUpstream(opts.manifest);
  if (upstream !== null) {
    const owned = ownedClonePath(upstream);
    if (existsSync(owned) || opts.clone === true) {
      if (!existsSync(owned)) {
        await cloneOwned(opts.manifest, {
          path: candidate.path,
          source: candidate.source,
          reason: present ? "is not a Git repository" : "does not exist",
        });
      } else if (opts.manifest) {
        await verifyDataRepoUpstream(owned, opts.manifest, (repo) =>
          reads.originRemoteUrl(repo),
        );
      }
      return { path: owned, source: "owned", rejected: null };
    }
  }
  return {
    path: null,
    source: null,
    rejected: {
      path: candidate.path,
      source: candidate.source,
      reason: present ? "is not a Git repository" : "does not exist",
    },
  };
}

/**
 * A failed clone leaves the project with no usable data repo, the same state
 * as no binding, so it exits the same way and names the clone error.
 */
async function cloneOwned(
  manifest: Manifest | null | undefined,
  rejected: RejectedBinding | null,
): Promise<void> {
  const upstream = manifestUpstream(manifest);
  if (upstream === null) throw new Error("owned clone without upstream");
  try {
    await ensureOwnedClone(upstream);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const fact = rejected
      ? `recorded data repo ${rejected.path} (from ${
          rejected.source === "local"
            ? `${METADATA_DIR}/${LOCAL_CONFIG_FILE}`
            : `$${HOME_ENV}`
        }) ${rejected.reason}.\n`
      : "";
    throw new DataRepoNotConfiguredError(
      "no data repo configured for this project.\n" +
        fact +
        `upstream (per ${METADATA_DIR}/${MANIFEST_FILE}): ${upstream}\n\n` +
        `capshelf could not clone it:\n  ${detail.split("\n").join("\n  ")}\n\n` +
        "  check the network and your Git access to the upstream, then retry:\n" +
        `       ${PRODUCT_NAME} apply`,
    );
  }
}

function noConfigMessage(
  manifest: Manifest | null | undefined,
  rejected: RejectedBinding | null,
): string {
  const source =
    rejected?.source === "local"
      ? `${METADATA_DIR}/${LOCAL_CONFIG_FILE}`
      : `$${HOME_ENV}`;
  const fact = rejected
    ? `recorded data repo ${rejected.path} (from ${source}) ${rejected.reason}.\n`
    : "";
  if (manifest?.dataRepoUpstream) {
    return (
      "no data repo configured for this project.\n" +
      fact +
      `upstream (per ${METADATA_DIR}/${MANIFEST_FILE}): ${manifest.dataRepoUpstream}\n\n` +
      "  run any command that needs the data repo, and capshelf clones the upstream:\n" +
      `       ${PRODUCT_NAME} apply`
    );
  }
  return (
    "no data repo configured for this project.\n" +
    fact +
    "\n" +
    (rejected?.source === "local"
      ? `  pass --data <path>, or bind a clone in ${METADATA_DIR}/${LOCAL_CONFIG_FILE}:\n` +
        `    ${PRODUCT_NAME} set-data <path>\n`
      : `  pass --data <path>, or create ${METADATA_DIR}/${LOCAL_CONFIG_FILE}:\n` +
        `    mkdir -p ${METADATA_DIR}\n` +
        `    echo '{"dataRepo": "/path/to/clone"}' > ${METADATA_DIR}/${LOCAL_CONFIG_FILE}\n`) +
    "  or set the env var for machine-wide default:\n" +
    `    export ${HOME_ENV}=/path/to/clone\n\n` +
    `  if this is a cloned project, ${METADATA_DIR}/${MANIFEST_FILE} does not declare dataRepoUpstream,\n` +
    "  so capshelf cannot tell you which data repo to clone. Ask a maintainer\n" +
    "  for the data repo URL, then make it discoverable with:\n" +
    `    ${PRODUCT_NAME} set-upstream <data-repo-url>`
  );
}

/**
 * No implicit default is used, to prevent silent binding to an unintended
 * repository.
 */
export async function resolveDataRepo(opts: ResolveOpts): Promise<string> {
  const { path, rejected } = await resolveBinding({ clone: true, ...opts });
  if (path !== null) return path;
  throw new DataRepoNotConfiguredError(
    noConfigMessage(opts.manifest, rejected),
  );
}

export async function resolveDataRepoOptional(
  opts: ResolveOpts,
): Promise<string | null> {
  return (await resolveBinding(opts)).path;
}

/** Also names which binding selected the clone. */
export async function resolveDataRepoSource(
  opts: ResolveOpts,
): Promise<{ path: string | null; source: CandidateSource | null }> {
  const { path, source } = await resolveBinding(opts);
  return { path, source };
}
