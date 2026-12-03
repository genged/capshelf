/**
 * Reads the same files and runs the same Git queries as the matching CLI
 * commands; it only adds display fields and commands, never new facts.
 */
import { homedir, hostname } from "node:os";
import { readFile, stat } from "node:fs/promises";
import { join, posix, relative } from "node:path";
import { CLI_VERSION, SYSTEM_ITEMS, findSystemItem } from "../bundled";
import { listBundles, memberRef } from "../bundles";
import { NotFoundError, PreconditionError } from "../errors";
import {
  currentBranch,
  sourceRead,
  sourceReadText,
  sourceVisibleFilesUnderPath,
} from "../git";
import { installedPathForDisplay, parseLockKey } from "../installed";
import { findMasterItemByRef, parseItemRef } from "../item-ref";
import type { ItemRef } from "../item-ref";
import { entryIdentity, LOCK_VERSION, loadLocalLock, loadLock } from "../lock";
import type { Lock } from "../lock";
import { loadRemotesLock } from "../remotes-lock";
import type { RemotesLock } from "../remotes-lock";
import { loadManifest } from "../manifest";
import type { Manifest } from "../manifest";
import {
  canonicalItemRelPaths,
  isCopyDirectoryItemKind,
  isMetadataSidecarPath,
  listMasterItems,
  PLUGIN_MANIFEST_REL,
} from "../master";
import type { ItemKind, MasterItem } from "../master";
import { loadDataItemMetadata, loadSystemItemMetadata } from "../metadata";
import type { ItemMetadata } from "../metadata";
import {
  homeRelative,
  manifestReadPath,
  normalizePath,
  shellArg,
} from "../paths";
import { currentSourceCommit, readSourceCommits } from "../pin";
import { GitReadCache, OncePerKey, RepoReads } from "../repo-reads";
import { loadProjectRegistry } from "../project-registry";
import { createSkillInvocationReader } from "../skill-invocations";
import {
  MAX_SEARCHABLE_CONTENT_BYTES,
  isSearchableContent,
} from "../search-core";
import { commandDataOverride } from "../command-text";
import { actionsForRow } from "../status-actions";
import { assertNoScopeCollisions } from "../status-core";
import type { StatusRow } from "../status-core";
import { buildStatusDiff } from "../status-diff";
import { describe, invocationSummary } from "../status-format";
import {
  buildStatusReport,
  resolveStatusDataRepo,
  rowFailsStrict,
  type StatusReport,
  statusDiffViews,
} from "../status-report";
import type {
  DiffViewName,
  UiAction,
  UiBundle,
  UiDiffResponse,
  UiItem,
  UiItemUsage,
  UiNotice,
  UiOverview,
  UiProjectStatus,
  UiRegisteredProject,
  UiRevision,
  UiShelf,
  UiShelfFacts,
  UiShelfFile,
  UiShelfItem,
  UiShelfItemDetail,
  UiShelfItemMetadata,
  UiShelfRef,
} from "./shared/api-types";
import { isStrictRuntimeWarning } from "../runtime-warnings";
import { stateLabel, stateTone, warningLabel } from "./shared/state-label";

export interface UiContext {
  registryPath: string;
  dataOverride?: string;
  currentProject?: string | null;
}

interface LoadedProject {
  project: string;
  manifest: Manifest;
  projectLock: Lock;
  localLock: Lock;
  remotes: RemotesLock;
  dataRepo: string | null;
  rows: StatusRow[];
}

/**
 * Limit is per project: a global cap would evict some project's current read
 * once enough projects are registered.
 */
const SNAPSHOTS_PER_PROJECT = 4;

/** Two tabs can refresh at the same time, so more than one read is kept. */
const SHARED_READS = 4;

class UiReads extends RepoReads {
  readonly facts = new OncePerKey<UiShelfFacts>();

  /**
   * Starts the reads that every status needs, so that they run beside each
   * other and before the reports use the one thread. A failure is not kept, so
   * the read that needs the answer reports it.
   */
  start(dataRepo: string): void {
    void this.objectsDirectory(dataRepo).catch(() => undefined);
    void shelfFacts(dataRepo, this).catch(() => undefined);
  }
}

const REVISION_COUNT = 30;
const REVISION_FORMAT = "%H%x1f%h%x1f%s%x1f%an%x1f%aI";

export interface UiApi {
  /**
   * Calls that name one `refresh` share one observation of each data repo, so
   * every project of a refresh describes the same shelf state. Without it, a
   * call makes its own observation.
   */
  overview(refresh?: string): Promise<UiOverview>;
  /**
   * Fills the caches that outlive a refresh while the browser starts. It keeps
   * no status, so a request never gets an answer from before it arrived. It
   * stops before the next project when a page asks for the overview or a
   * status, or when `stop` is aborted.
   */
  warm(stop: AbortSignal): Promise<void>;
  projectStatus(path: string, refresh?: string): Promise<UiProjectStatus>;
  projectDiff(
    path: string,
    itemId: string,
    view: DiffViewName,
    snapshot?: string,
  ): Promise<UiDiffResponse>;
  shelf(dataRepo: string): Promise<UiShelf>;
  shelfItem(
    dataRepo: string,
    ref: string,
    file: string | undefined,
  ): Promise<UiShelfItemDetail>;
}

export function itemId(
  row: Pick<StatusRow, "scope" | "source" | "kind" | "name">,
): string {
  return `${row.scope}/${row.source}/${row.kind}/${row.name}`;
}

export function createUiApi(ctx: UiContext): UiApi {
  // Make `--data` absolute once: it resolves against the start directory, but
  // printed commands run from a project root. An empty value is no override.
  const dataOverride = ctx.dataOverride
    ? normalizePath(ctx.dataOverride)
    : undefined;
  // Diff requests build from the row the user sees, not a second status run
  // that could disagree.
  const loaded = new Map<string, LoadedProject>();
  // Overlapping status reads can finish out of order, so diff requests name
  // their snapshot instead of trusting `loaded`.
  const snapshots = new Map<string, Map<string, LoadedProject>>();
  let nextSnapshot = 0;
  // The UI writes no file, so it keeps the parsed transcripts in memory.
  const skillInvocations = createSkillInvocationReader({ persist: "memory" });
  const gitCache = new GitReadCache();
  const sharedReads = new Map<string, UiReads>();
  let pageRequested = false;

  function readsFor(refresh?: string): UiReads {
    if (refresh === undefined) return new UiReads(gitCache);
    const kept = sharedReads.get(refresh);
    if (kept) return kept;
    const reads = new UiReads(gitCache);
    sharedReads.set(refresh, reads);
    for (const old of sharedReads.keys()) {
      if (sharedReads.size <= SHARED_READS) break;
      sharedReads.delete(old);
    }
    return reads;
  }

  async function registeredProjects(): Promise<UiRegisteredProject[]> {
    const registry = await loadProjectRegistry(ctx.registryPath);
    return registry.projects.map((entry) => ({
      path: entry.path,
      display: homeRelative(entry.path),
      exists: manifestReadPath(entry.path) !== null,
      registeredAt: entry.registeredAt,
    }));
  }

  async function requireRegistered(path: string): Promise<UiRegisteredProject> {
    const projects = await registeredProjects();
    const found = projects.find((entry) => entry.path === path);
    if (!found) {
      throw new NotFoundError(`project is not registered: ${path}`, {
        hint: `run capshelf ui inside the project, or add it to ${ctx.registryPath}`,
      });
    }
    if (!found.exists) {
      throw new PreconditionError(
        `registered path has no capshelf project: ${path}`,
        {
          hint: `remove the entry from ${ctx.registryPath} if the project moved`,
        },
      );
    }
    return found;
  }

  async function boundShelves(
    reads: UiReads,
  ): Promise<Array<{ project: UiRegisteredProject; dataRepo: string | null }>> {
    const out: Array<{
      project: UiRegisteredProject;
      dataRepo: string | null;
    }> = [];
    for (const project of await registeredProjects()) {
      if (!project.exists) continue;
      let dataRepo: string | null = null;
      try {
        dataRepo = await resolveStatusDataRepo({
          override: dataOverride,
          manifest: await loadManifest(project.path),
          project: project.path,
          reads,
        });
      } catch {
        dataRepo = null;
      }
      out.push({ project, dataRepo });
    }
    return out;
  }

  async function readProject(
    path: string,
    reads: UiReads,
  ): Promise<{
    registered: UiRegisteredProject;
    state: LoadedProject;
    report: StatusReport;
  }> {
    const registered = await requireRegistered(path);
    const project = registered.path;
    const manifest = await loadManifest(project);
    const [projectLock, localLock, remotes] = await Promise.all([
      loadLock(project),
      loadLocalLock(project),
      loadRemotesLock(project),
    ]);
    assertNoScopeCollisions(projectLock, localLock);
    const dataRepo = await resolveStatusDataRepo({
      override: dataOverride,
      manifest,
      project,
      reads,
    });
    const report = await buildStatusReport({
      project,
      manifest,
      projectLock,
      localLock,
      remotes,
      dataRepo,
      skillInvocations,
      reads,
    });
    const state: LoadedProject = {
      project,
      manifest,
      projectLock,
      localLock,
      remotes,
      dataRepo,
      rows: report.rows,
    };
    return { registered, state, report };
  }

  async function loadProject(
    path: string,
    reads: UiReads,
  ): Promise<{
    registered: UiRegisteredProject;
    state: LoadedProject;
    snapshot: string;
    report: StatusReport;
  }> {
    const { registered, state, report } = await readProject(path, reads);
    const project = state.project;
    loaded.set(project, state);
    nextSnapshot += 1;
    const snapshot = String(nextSnapshot);
    const kept = snapshots.get(project) ?? new Map<string, LoadedProject>();
    snapshots.set(project, kept);
    kept.set(snapshot, state);
    for (const old of kept.keys()) {
      if (kept.size <= SNAPSHOTS_PER_PROJECT) break;
      kept.delete(old);
    }
    return { registered, state, snapshot, report };
  }

  return {
    async overview(refresh?: string): Promise<UiOverview> {
      pageRequested = true;
      const projects = await registeredProjects();
      const shelves = new Map<string, UiShelfRef>();
      const reads = readsFor(refresh);
      for (const bound of await boundShelves(reads)) {
        if (bound.dataRepo === null || shelves.has(bound.dataRepo)) continue;
        // Without an id, no status request can use these reads.
        if (refresh !== undefined) reads.start(bound.dataRepo);
        shelves.set(bound.dataRepo, {
          dataRepo: bound.dataRepo,
          display: homeRelative(bound.dataRepo),
        });
      }
      return {
        host: hostname(),
        cliVersion: CLI_VERSION,
        currentProject: ctx.currentProject ?? null,
        registryPath: ctx.registryPath,
        registryDisplay: homeRelative(ctx.registryPath),
        home: homedir(),
        dataOverride: dataOverride ?? null,
        projects,
        shelves: [...shelves.values()],
        generatedAt: new Date().toISOString(),
      };
    },

    async warm(stop: AbortSignal): Promise<void> {
      const projects = (await registeredProjects())
        .filter((project) => project.exists)
        .map((project) => project.path);
      const current = projects.filter((path) => path === ctx.currentProject);
      const others = projects.filter((path) => path !== ctx.currentProject);
      const reads = readsFor();
      for (const path of [...current, ...others]) {
        if (pageRequested || stop.aborted) return;
        // The request for this project reads again and reports the error.
        await readProject(path, reads).catch(() => undefined);
      }
    },

    async projectStatus(
      path: string,
      refresh?: string,
    ): Promise<UiProjectStatus> {
      pageRequested = true;
      const reads = readsFor(refresh);
      const { registered, state, snapshot, report } = await loadProject(
        path,
        reads,
      );
      const { project, manifest, projectLock, localLock, dataRepo } = state;

      const notices: UiNotice[] = [];
      if (dataRepo === null) {
        notices.push(noDataRepoNotice(manifest));
      }
      if (
        projectLock.version < LOCK_VERSION ||
        localLock.version < LOCK_VERSION
      ) {
        notices.push(legacyLockNotice(projectLock.version, localLock.version));
      }

      return {
        project,
        display: registered.display,
        cdCommand: `cd ${shellArg(project)}`,
        dataRepo,
        dataRepoDisplay: dataRepo === null ? null : homeRelative(dataRepo),
        dataRepoUpstream: manifest.dataRepoUpstream ?? null,
        lockVersion: projectLock.version,
        localLockVersion: localLock.version,
        installMode: manifest.installMode,
        cliVersion: CLI_VERSION,
        items: report.rows.map((row) =>
          toUiItem(row, project, dataRepo, dataOverride),
        ),
        external: report.external,
        externalClaudePlugins: report.externalClaudePlugins,
        externalUserSkills: report.externalUserSkills,
        personalClaudeExternal: report.personalClaudeExternal,
        contextCost: report.contextCost,
        shelf: dataRepo === null ? null : await shelfFacts(dataRepo, reads),
        notices,
        snapshot,
        generatedAt: new Date().toISOString(),
      };
    },

    async projectDiff(
      path: string,
      id: string,
      view: DiffViewName,
      snapshot?: string,
    ): Promise<UiDiffResponse> {
      const state =
        snapshot === undefined
          ? (loaded.get(path) ?? (await loadProject(path, readsFor())).state)
          : snapshots.get(path)?.get(snapshot);
      if (state === undefined) {
        throw new NotFoundError(
          `status read ${snapshot ?? ""} of ${path} is no longer kept; refresh the dashboard`,
        );
      }
      const row = state.rows.find((candidate) => itemId(candidate) === id);
      if (!row) {
        throw new NotFoundError(`item is not tracked in this project: ${id}`);
      }
      if (!statusDiffViews(row.state).includes(view)) {
        return { item: id, view, diff: null };
      }
      const memo =
        state.dataRepo === null
          ? undefined
          : await readsFor().memo(state.dataRepo);
      const diff = await buildStatusDiff({
        project: state.project,
        dataRepo: state.dataRepo,
        manifest: state.manifest,
        lock: row.scope === "local" ? state.localLock : state.projectLock,
        row,
        view,
        memo,
      });
      return { item: id, view, diff };
    },

    async shelf(dataRepo: string): Promise<UiShelf> {
      const reads = readsFor();
      const bound = await boundShelves(reads);
      const projects = bound
        .filter((entry) => entry.dataRepo === dataRepo)
        .map((entry) => entry.project);
      if (projects.length === 0) {
        throw new NotFoundError(
          `no registered project is bound to ${dataRepo}`,
        );
      }
      const warnings: string[] = [];
      const usage = await usageByRef(projects);

      const masterItems = await listMasterItems(dataRepo);
      const commits = await shelfSourceCommits(dataRepo, masterItems, reads);
      const items: UiShelfItem[] = [];
      for (const item of masterItems) {
        const meta = await loadDataItemMetadata(item);
        warnings.push(...meta.warnings);
        items.push({
          ref: `${item.kind}/${item.name}`,
          kind: item.kind,
          name: item.name,
          source: "data",
          ...(meta.description !== undefined && {
            description: meta.description,
          }),
          tags: meta.tags,
          lastCommit: null,
          usage: [],
        });
      }
      const revisions = await revisionDetails(dataRepo, [...commits.values()]);
      for (const item of items) {
        const sha = commits.get(item.ref) ?? null;
        item.lastCommit = sha === null ? null : (revisions.get(sha) ?? null);
        item.usage = (usage.get(item.ref) ?? []).map((entry) => ({
          ...entry,
          current:
            sha === null || entry.sourceCommit === null
              ? null
              : entry.sourceCommit === sha,
        }));
      }
      for (const system of SYSTEM_ITEMS) {
        const meta = loadSystemItemMetadata(system);
        warnings.push(...meta.warnings);
        const ref = `${system.kind}/${system.name}`;
        items.push({
          ref,
          kind: system.kind,
          name: system.name,
          source: "system",
          ...(meta.description !== undefined && {
            description: meta.description,
          }),
          tags: meta.tags,
          lastCommit: null,
          usage: usage.get(`system:${ref}`) ?? [],
        });
      }

      const listing = await listBundles(dataRepo);
      warnings.push(...listing.warnings);
      const bundles: UiBundle[] = listing.bundles.map((bundle) => {
        warnings.push(...bundle.warnings);
        return {
          ref: `bundles/${bundle.name}`,
          name: bundle.name,
          ...(bundle.description !== undefined && {
            description: bundle.description,
          }),
          tags: bundle.tags,
          members: bundle.members.map(memberRef),
          ...(bundle.malformed !== undefined && {
            malformed: bundle.malformed,
          }),
        };
      });

      return {
        dataRepo,
        display: homeRelative(dataRepo),
        facts: await shelfFacts(dataRepo, reads),
        items,
        bundles,
        warnings: [...new Set(warnings)],
        projects,
        generatedAt: new Date().toISOString(),
      };
    },

    async shelfItem(
      dataRepo: string,
      refText: string,
      file: string | undefined,
    ): Promise<UiShelfItemDetail> {
      const bound = await boundShelves(readsFor());
      const projects = bound
        .filter((entry) => entry.dataRepo === dataRepo)
        .map((entry) => entry.project);
      if (projects.length === 0) {
        throw new NotFoundError(
          `no registered project is bound to ${dataRepo}`,
        );
      }
      let ref: ItemRef;
      try {
        ref = parseItemRef(refText);
      } catch (error) {
        throw new PreconditionError(
          error instanceof Error ? error.message : String(error),
        );
      }
      const usage = await usageByRef(projects);

      const system = findSystemItem(ref.name);
      if (system && (ref.kind === undefined || system.kind === ref.kind)) {
        const meta = loadSystemItemMetadata(system);
        const files = system.files.map((entry) => entry.relPath).sort();
        const name = file ?? primaryFile(system.kind, files);
        const bundled = system.files.find((entry) => entry.relPath === name);
        if (file !== undefined && !bundled) {
          throw new NotFoundError(
            `no file ${file} in ${system.kind}/${system.name}`,
          );
        }
        const key = `${system.kind}/${system.name}`;
        return {
          ref: key,
          kind: system.kind,
          name: system.name,
          source: "system",
          ...(meta.description !== undefined && {
            description: meta.description,
          }),
          tags: meta.tags,
          lastCommit: null,
          usage: usage.get(`system:${key}`) ?? [],
          path: null,
          metadata: metadataFields(meta),
          files,
          file: bundled
            ? {
                name: bundled.relPath,
                text: bundled.content,
                binary: false,
                size: Buffer.byteLength(bundled.content, "utf-8"),
              }
            : null,
        };
      }

      const item = await findMasterItemByRef(dataRepo, ref);
      if (!item) throw new NotFoundError(`not found: ${refText}`);
      const meta = await loadDataItemMetadata(item);
      const files = await itemFiles(dataRepo, item);
      const name = file ?? primaryFile(item.kind, files);
      if (file !== undefined && !files.includes(file)) {
        throw new NotFoundError(`no file ${file} in ${item.kind}/${item.name}`);
      }
      const sha = await sourceCommitOrNull(dataRepo, item.kind, item.name);
      const revisions =
        sha === null
          ? new Map<string, UiRevision>()
          : await revisionDetails(dataRepo, [sha]);
      const key = `${item.kind}/${item.name}`;
      return {
        ref: key,
        kind: item.kind,
        name: item.name,
        source: "data",
        ...(meta.description !== undefined && {
          description: meta.description,
        }),
        tags: meta.tags,
        lastCommit: sha === null ? null : (revisions.get(sha) ?? null),
        usage: (usage.get(key) ?? []).map((entry) => ({
          ...entry,
          current:
            sha === null || entry.sourceCommit === null
              ? null
              : entry.sourceCommit === sha,
        })),
        path: item.path,
        metadata: metadataFields(meta),
        files,
        file: name === null ? null : await readItemFile(item, name),
      };
    },
  };

  async function usageByRef(
    projects: UiRegisteredProject[],
  ): Promise<Map<string, UiItemUsage[]>> {
    const usage = new Map<string, UiItemUsage[]>();
    for (const project of projects) {
      const locks: Array<{ scope: "project" | "local"; lock: Lock }> = [
        { scope: "project", lock: await loadLock(project.path) },
        { scope: "local", lock: await loadLocalLock(project.path) },
      ];
      for (const { scope, lock } of locks) {
        for (const [key, entry] of Object.entries(lock.items)) {
          const parsed = parseLockKey(key);
          const ref = `${parsed.kind}/${parsed.name}`;
          const usageKey = parsed.source === "system" ? `system:${ref}` : ref;
          const list = usage.get(usageKey) ?? [];
          list.push({
            project: project.path,
            display: project.display,
            scope,
            sourceCommit: entry.source === "data" ? entry.sourceCommit : null,
            sourceCommitShort:
              entry.source === "data" ? entry.sourceCommit.slice(0, 7) : null,
            cliVersion: entry.source === "system" ? entry.cliVersion : null,
            lockedSha: entryIdentity(entry),
            current: null,
            keptLocal: entry.source === "data" && entry.local === true,
          });
          usage.set(usageKey, list);
        }
      }
    }
    return usage;
  }
}

function toUiItem(
  row: StatusRow,
  project: string,
  dataRepo: string | null,
  dataOverride: string | undefined,
): UiItem {
  const installed = installedPathForDisplay(project, row.kind, row.name);
  // An up-to-date row shadowed for a harness is hidden, not stale.
  const hidden =
    row.state === "ok" || row.state === "kept-local"
      ? row.runtimeWarnings?.find(isStrictRuntimeWarning)
      : undefined;
  return {
    id: itemId(row),
    ref: `${row.kind}/${row.name}`,
    kind: row.kind,
    name: row.name,
    scope: row.scope,
    source: row.source,
    row,
    attention: rowFailsStrict(row),
    tone: stateTone(row.state),
    stateLabel: hidden
      ? warningLabel(hidden.type)
      : stateLabel(row.state, row.source),
    stateDetail: hidden ? hidden.message : describe(row, dataRepo),
    invocationDetail: row.invocations
      ? invocationSummary(row.invocations)
      : null,
    actions: actionsForRow(row, {
      dataOverride: commandDataOverride(dataOverride, dataRepo),
      dataRepo,
    }),
    diffViews: statusDiffViews(row.state),
    installedPath: installed === null ? null : relative(project, installed),
  };
}

function noDataRepoNotice(manifest: Manifest): UiNotice {
  const actions: UiAction[] = [];
  if (manifest.dataRepoUpstream) {
    actions.push({
      command: "capshelf init",
      purpose: `Clone ${manifest.dataRepoUpstream} and bind this project to the clone.`,
    });
  }
  return {
    level: "warn",
    message: manifest.dataRepoUpstream
      ? "No data repo is bound on this machine, so every data item reads as gone from the shelf. Bind an existing clone with capshelf data bind <path>."
      : "No data repo is bound on this machine, so every data item reads as gone from the shelf. Bind a clone with capshelf data bind <path>, or set CAPSHELF_HOME.",
    ...(actions.length > 0 && { actions }),
  };
}

function legacyLockNotice(
  projectVersion: number,
  localVersion: number,
): UiNotice {
  const versions = [
    `project lock version ${projectVersion}`,
    ...(localVersion < LOCK_VERSION
      ? [`local lock version ${localVersion}`]
      : []),
  ];
  return {
    level: "warn",
    message: `This project has a legacy lock (${versions.join(", ")}). Commands that write the lock refuse until it is migrated.`,
    actions: [
      {
        command: "capshelf lock migrate --dry-run",
        purpose: `Preview the migration to lock version ${LOCK_VERSION}.`,
      },
      {
        command: "capshelf lock migrate",
        purpose: `Convert both locks to version ${LOCK_VERSION} in one transaction.`,
      },
    ],
  };
}

async function shelfFacts(
  dataRepo: string,
  reads: UiReads,
): Promise<UiShelfFacts> {
  return await reads.facts.get(dataRepo, async () => {
    const head = (await reads.head(dataRepo)) ?? "";
    const [branch, origin, clean, revisions] = await Promise.all([
      currentBranch(dataRepo),
      reads.originRemoteUrl(dataRepo),
      reads.isRepoClean(dataRepo),
      head === "" ? [] : recentRevisions(dataRepo, head),
    ]);
    return {
      dataRepo,
      display: homeRelative(dataRepo),
      head,
      headShort: head.slice(0, 7),
      branch,
      origin: origin?.trim() ?? null,
      clean,
      revisions,
    };
  });
}

async function shelfSourceCommits(
  dataRepo: string,
  items: readonly MasterItem[],
  reads: UiReads,
): Promise<Map<string, string>> {
  const head = await reads.head(dataRepo);
  if (head === undefined) return new Map();
  const memo = await reads.memo(dataRepo);
  let commits = new Map<string, string>();
  await reads.prefetch(dataRepo, async () => {
    commits = await readSourceCommits(dataRepo, head, items, memo);
  });
  return commits;
}

async function recentRevisions(
  dataRepo: string,
  head: string,
): Promise<UiRevision[]> {
  const result = await sourceRead(dataRepo, [
    "log",
    `-n${REVISION_COUNT}`,
    `--format=${REVISION_FORMAT}`,
    head,
  ]);
  if (result.exitCode !== 0) return [];
  return parseRevisions(result.stdout.toString("utf-8"));
}

async function revisionDetails(
  dataRepo: string,
  shas: string[],
): Promise<Map<string, UiRevision>> {
  const unique = [...new Set(shas)];
  if (unique.length === 0) return new Map();
  const out = await sourceReadText(dataRepo, [
    "show",
    "-s",
    `--format=${REVISION_FORMAT}`,
    ...unique,
  ]);
  return new Map(parseRevisions(out).map((rev) => [rev.sha, rev]));
}

function parseRevisions(text: string): UiRevision[] {
  const out: UiRevision[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    const [sha, short, subject, author, date] = line.split("\x1f");
    if (!sha || !short) continue;
    out.push({
      sha,
      short,
      subject: subject ?? "",
      author: author ?? "",
      date: date ?? "",
    });
  }
  return out;
}

async function sourceCommitOrNull(
  dataRepo: string,
  kind: ItemKind,
  name: string,
): Promise<string | null> {
  try {
    return await currentSourceCommit(dataRepo, kind, name);
  } catch {
    return null;
  }
}

function metadataFields(meta: ItemMetadata): UiShelfItemMetadata {
  return {
    ...(meta.description !== undefined && { description: meta.description }),
    tags: meta.tags,
    requires: meta.requires,
    conflictsWith: meta.conflictsWith,
    needs: meta.needs,
    warnings: meta.warnings,
  };
}

async function itemFiles(
  dataRepo: string,
  item: MasterItem,
): Promise<string[]> {
  if (isCopyDirectoryItemKind(item.kind)) {
    return (await sourceVisibleFilesUnderPath(dataRepo, item.repoRelPath))
      .filter((rel) => !isMetadataSidecarPath(rel))
      .sort();
  }
  return (await canonicalItemRelPaths(dataRepo, item.kind, item.name))
    .map((rel) => posix.relative(item.repoRelPath, rel))
    .sort();
}

function primaryFile(kind: ItemKind, files: string[]): string | null {
  const preferred =
    kind === "skills"
      ? "SKILL.md"
      : kind === "plugins"
        ? PLUGIN_MANIFEST_REL
        : kind === "pi-extensions"
          ? "index.ts"
          : null;
  if (preferred !== null && files.includes(preferred)) return preferred;
  return files[0] ?? null;
}

async function readItemFile(
  item: MasterItem,
  name: string,
): Promise<UiShelfFile> {
  const path = join(item.path, ...name.split("/"));
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_SEARCHABLE_CONTENT_BYTES) {
    return { name, text: null, binary: false, size: info.size };
  }
  const bytes = await readFile(path);
  if (!isSearchableContent(name, bytes)) {
    return { name, text: null, binary: true, size: info.size };
  }
  return {
    name,
    text: bytes.toString("utf-8"),
    binary: false,
    size: info.size,
  };
}
