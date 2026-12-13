import type { Command } from "commander";
import {
  outputEditsProposed,
  proposalFor,
  removeFinishedProposal,
} from "../proposal-state";
import { isOwnedClone, syncOwnedClone } from "../owned-clone";
import { GitReadMemo } from "../git-read-memo";
import { loadProjectContext, resolveProjectDataRepo } from "../command-context";
import {
  assertDestructivePlanUnchanged,
  confirmDestructiveChanges,
  confirmationContext,
  createDestructiveChangePlan,
  renderDestructiveChanges,
  type DestructiveChange,
  type DestructiveChangePlan,
} from "../destructive-change";
import {
  planCopyDirectoryDestruction,
  planFragmentDestruction,
  planSubagentDestruction,
} from "../destructive-preflight";
import type { Manifest } from "../manifest";
import {
  assertWritableLock,
  entryIdentity,
  loadLocalLock,
  loadLock,
  needsEqual,
  refreshDataLockEntry,
  saveLocalLock,
  saveLock,
} from "../lock";
import {
  assertNoDestinationCollisions,
  pinCurrentSource,
  shortIdentity,
  blobIdOf,
  hashWidthOf,
  itemTreeEntriesAtCommit,
  prefetchItemBlobs,
  prefetchSourceCommits,
  sourcePinDigest,
} from "../pin";
import type { PinnedSource } from "../pin";
import type {
  DataLockEntryV4,
  Lock,
  LockEntry,
  LockEntryV4,
  WritableLock,
  SystemLockEntry,
} from "../lock";
import { installedPath, parseLockKey, shaOfInstalled } from "../installed";
import {
  contentSourceFor,
  contentSourceOrNull,
  gitTreeSource,
} from "../item-source";
import {
  COPY_DIRECTORY_ITEM_KINDS,
  installsAtSkillTarget,
  isCopyDirectoryItemKind,
  isCopyTargetFileItemKind,
  isFragmentItemKind,
  isFragmentKindName,
  itemRepoRelPath,
  PLUGIN_MANIFEST_REL,
  type CopyDirectoryItemKind,
  type ItemKind,
  type SkillTargetKind,
} from "../master";
import {
  assertRepoClean,
  commitExists,
  headSha,
  isAncestor,
  objectTypeAtCommit,
  resolveCommit,
} from "../git";
import { globalOpts } from "../global-options";
import { PRODUCT_NAME } from "../identity";
import {
  findSystemItem,
  shaOfSystemItem,
  systemLockEntryFor,
} from "../bundled";
import { systemPinAge, upgradeAdvice } from "../system-pin-age";
import {
  explicitSyncCommand,
  projectSelectedBinding,
  syncData,
  syncWarning,
} from "../data-sync";
import type { SyncState } from "../data-sync";
import {
  ExitCode,
  itemErrorFields,
  itemErrorsExitCode,
  PreconditionError,
  ResultExitError,
  withoutExitCode,
} from "../errors";
import { assertLocalScopeSupported } from "../local-config";
import { findMasterItemByRef, parseItemRef } from "../item-ref";
import {
  assertRefNotSplitAcrossPopulations,
  pinnedDataItems,
  resolveTrackedTarget,
} from "../targets";
import type { ScopedTarget } from "../targets";
import {
  assertNoPreservedPathCollisions,
  copyDirectoryReconciliationFiles,
  materializeLockEntry,
  installedPreservedEntries,
} from "../materialize";
import {
  findSkillsShSkill,
  listSkillsShSkills,
  skillsShConflictMessage,
} from "../external";
import type { ExternalSkill } from "../external";
import {
  printRuntimeWarnings,
  runtimeWarningsForItem,
} from "../runtime-warnings";
import type { RuntimeWarning } from "../runtime-warnings";
import {
  applyFragmentOutputPlans,
  fragmentContributionState,
  fragmentKindForTarget,
  fragmentTargetKey,
  planFragmentOutput,
  touchedFragmentTargetsForItem,
  type FragmentApplyResult,
  type FragmentOutputPlan,
  type FragmentTarget,
} from "../fragments";
import { captureCommittedItemNeeds } from "../metadata";
import { materializeSubagent, shaOfInstalledSubagent } from "../subagents";
import {
  installedSnapshot,
  namedFilesAtCommit,
  namedFilesFromInstalledSnapshot,
  sidecarFromInstalledSnapshot,
} from "../item-snapshot";
import { mergeNamedTrees, namedFilesEqual } from "../merge-tree";
import type { NamedFile } from "../merge-tree";
import {
  beginInstalledReconciliation,
  keptByInstalledReconciliation,
} from "../promote-transaction";
import type { KeptInstalledEntry } from "../promote-transaction";
import { remoteCacheState } from "../remote-cache";
import { candidateAtSubpath, remoteTreeSource } from "../remote-discovery";
import {
  assertMergedPluginName,
  pluginChange,
  previewRemoteUpdate,
  remoteEntryAsDataEntry,
  remoteMergeNewRuns,
  updateMergeRemoteTarget,
  updateRemoteItem,
} from "../remote-item";
import type { RemotePluginChange, RemoteUpdateResult } from "../remote-item";
import {
  loadRemotesLock,
  parseRemoteKey,
  remoteKey,
  remoteKeysForNamedRef,
  remoteKeysForRef,
  saveRemotesLock,
} from "../remotes-lock";
import type {
  RemoteItemKind,
  RemoteLockEntry,
  RemotesLock,
} from "../remotes-lock";
import { factsWarnOnInstall, renderPluginFacts } from "../remote-list-render";
import { assertSkillTargetFree } from "../skill-target";
import { assertNoScopeCollisions } from "../status-core";
import { sanitizeDisplayText } from "../pick-core";
import { confirmPluginConsent, newPluginRunsField } from "../plugin-consent";
import type {
  PluginConsentOptions,
  PluginConsentPoint,
} from "../plugin-consent";
import {
  itemPluginNewRuns,
  itemPluginRunsAtCommit,
  itemPluginRunsFromFiles,
  newRunsEntries,
  pluginExtraFile,
  runsHaveEntries,
} from "../plugin-runs";
import type { PluginRuns } from "../plugin-runs";

interface UpdateOptions {
  json?: boolean;
  dryRun?: boolean;
  local?: boolean;
  yes?: boolean;
  merge?: boolean;
  discardLocal?: boolean;
  offline?: boolean;
}

/** Bounds the fetch that runs before an update, so a dead network cannot stall it. */
const UPDATE_FETCH_TIMEOUT_MS = 15_000;

type HeldReason =
  | "merge-available"
  | "merge-needs-terminal"
  | "merge-explicit"
  | "merge-conflict"
  | "merge-unsupported"
  | "merge-declined";

type UpdateAction =
  | "updated"
  | "skipped"
  | "would-update"
  | "already-current"
  | "reconciled"
  | "would-reconcile"
  | "kept-local"
  | "skipped-external"
  | "error"
  | "merged"
  | "would-merge"
  | "kept-edits"
  | "held";

interface UpdateResult {
  key: string;
  source: string;
  kind: string;
  name: string;
  action: UpdateAction;
  sha?: string | null;
  currentSha?: string | null;
  lockedSha?: string;
  plannedSha?: string | null;
  sourceCommit?: string;
  cliVersion?: string;
  dryRun?: true;
  localReason?: string;
  error?: string;
  hint?: string;
  exitCode?: number;
  runtimeWarnings?: RuntimeWarning[];
  scope?: "project" | "local";
  merged?: true;
  mergeResultSha?: string;
  mergeBase?: string;
  mergedUpstreamCommit?: string;
  newRuns?: PluginRuns;
  heldReason?: HeldReason;
  conflicts?: string[];
  editedFiles?: number;
  /** Differences with a cause other than a plain content edit, such as CRLF. */
  localDifferences?: { path: string; detail: string }[];
}

class MergeConflictError extends PreconditionError {
  readonly conflicts: string[];

  constructor(message: string, conflicts: string[]) {
    super(message);
    this.conflicts = conflicts;
  }
}

export function registerUpdate(program: Command): void {
  program
    .command("update [items...]")
    .description(
      "install newer content from the data repo and keep local edits",
    )
    .option(
      "--dry-run",
      "preview planned lock and file changes without writing",
    )
    .option("--local", "update local-scope items")
    .option("--yes", "answer yes to consent prompts; never discards edits")
    .option(
      "--merge",
      "merge local and newer upstream content into the installed copy",
    )
    .option("--discard-local", "replace local edits with the data repo version")
    .option("--offline", "do not fetch the data repo first")
    .option("--json", "output JSON")
    .action(
      async (
        itemRefs: string[] | undefined,
        opts: UpdateOptions,
        cmd: Command,
      ) => {
        const refs = itemRefs ?? [];
        if (opts.merge && refs.length !== 1) {
          throw new PreconditionError(
            "update --merge requires exactly one explicit item",
          );
        }
        if (opts.local) {
          for (const itemRef of refs) {
            const ref = parseItemRef(itemRef);
            if (ref.kind) {
              assertLocalScopeSupported(ref.kind, ref.name, "update --local");
            }
          }
        }
        const { project, manifest, projectLock, localLock } =
          await loadProjectContext({ cmd });
        // A key in both locks is two owners of one install; a sweep would write
        // it twice from two pins.
        assertNoScopeCollisions(projectLock, localLock, "updating");
        // Remote rows are in neither shelf lock, so resolve them here; widening
        // `resolveTrackedTarget` would change its return type for `apply` and
        // `status`.
        const remotes = await loadRemotesLock(project);
        const remoteTargets = resolveRemoteTargets(remotes, refs);
        for (const itemRef of refs) {
          const ref = parseItemRef(itemRef);
          assertRefNotSplitAcrossPopulations(
            projectLock,
            localLock,
            ref,
            remoteKeysForRef(remotes, ref),
            { local: opts.local },
          );
        }
        // Filter by resolved key, not bare name: `remoteKeysForRef` matches
        // only skills/plugins, so `update skills/pdf mcp/pdf` would drop the
        // mcp item silently with exit 0.
        const shelfRefs = refs.filter(
          (itemRef) =>
            remoteKeysForRef(remotes, parseItemRef(itemRef)).length === 0,
        );
        // `--merge` keeps the local edit so `--yes` has nothing to authorize;
        // for remote rows `--yes` still answers the new-content prompt that
        // `--merge` asks.
        if (opts.merge && opts.yes && remoteTargets.length === 0) {
          throw new PreconditionError(
            "--merge and --yes cannot be used together",
          );
        }
        if (opts.merge && opts.discardLocal) {
          throw new PreconditionError(
            "--merge keeps local edits and --discard-local replaces them; use one",
          );
        }
        // Ordinary writes never migrate the lock: refuse with the migration
        // command instead of rewriting entries as a side effect.
        const writableProjectLock = assertWritableLock(
          projectLock,
          "capshelf update",
        );
        const writableLocalLock = assertWritableLock(
          localLock,
          "capshelf update",
        );
        const explicit = refs.length > 0;

        const targets: ScopedTarget[] = [];
        if (refs.length > 0) {
          for (const itemRef of shelfRefs) {
            targets.push(
              await resolveTrackedTarget(
                project,
                projectLock,
                localLock,
                itemRef,
                { local: opts.local, verb: "updating" },
              ),
            );
          }
        } else {
          const selectedLock = opts.local ? localLock : projectLock;
          const scope: "project" | "local" = opts.local ? "local" : "project";
          targets.push(
            ...Object.keys(selectedLock.items).map((key) => ({
              scope,
              key,
            })),
          );
        }

        const needsDataRepo = targets.some(({ scope, key }) => {
          const lock = scope === "local" ? localLock : projectLock;
          const entry = lock.items[key]!;
          return entry.source === "data" && entry.local !== true;
        });
        const dataRepo = needsDataRepo
          ? await resolveProjectDataRepo(project, manifest, cmd, {
              clone: opts.offline !== true && opts.dryRun !== true,
            })
          : undefined;
        if (dataRepo) {
          await assertRepoClean(dataRepo);
        }
        // A dry run writes nothing, and a fetch or fast-forward is a write.
        const dataSync =
          dataRepo !== undefined && !opts.offline && !opts.dryRun
            ? await syncBeforeUpdate(
                project,
                dataRepo,
                globalOpts(cmd).data !== undefined,
                globalOpts(cmd).data === undefined &&
                  isOwnedClone(manifest, dataRepo),
              )
            : null;

        const externalSkills = await listSkillsShSkills(project);
        const externalSkillByName = new Map(
          externalSkills.map((skill) => [skill.name, skill]),
        );

        if (opts.merge && remoteTargets.length === 1) {
          const outcome = await runRemoteUpdates({
            project,
            manifest,
            targets: remoteTargets,
            externalSkillByName,
            remotes,
            projectLock,
            localLock,
            merge: true,
            dryRun: opts.dryRun === true,
            json: opts.json === true,
            yes: opts.yes === true,
            discardLocal: false,
          });
          printUpdateOutput({
            project,
            dataRepo: undefined,
            dryRun: opts.dryRun === true,
            results: outcome.results,
            destructivePlan: createDestructiveChangePlan([], []),
            json: opts.json === true,
          });
          if (!opts.json) printRemoteAdoptGuidance(outcome.results);
          return;
        }
        if (opts.merge) {
          if (!dataRepo) throw new PreconditionError("data repo is required");
          const target = targets[0]!;
          // The merge's plugin-consent question runs over the merged files
          // inside `updateMergeTarget`, since a merge can run something neither
          // side runs alone.
          const mergeItem = parseLockKey(target.key);
          const mergeEntry = (
            target.scope === "local" ? writableLocalLock : writableProjectLock
          ).items[target.key];
          const mergeMove =
            installsAtSkillTarget(mergeItem.kind) &&
            mergeEntry?.source === "data" &&
            mergeEntry.local !== true
              ? await shelfPluginPinMove(
                  dataRepo,
                  mergeItem.kind,
                  mergeItem.name,
                  mergeEntry,
                  new GitReadMemo(),
                )
              : null;
          const result = await updateMergeTarget({
            project,
            manifest,
            dataRepo,
            target,
            ...(mergeMove !== null && { upstreamPin: mergeMove.pin }),
            projectLock: writableProjectLock,
            localLock: writableLocalLock,
            remotes,
            dryRun: opts.dryRun === true,
            consent: {
              json: opts.json === true,
              yes: opts.yes === true,
              dryRun: opts.dryRun === true,
              advice: `review it first. --merge does not take --yes: run it in a terminal to answer the prompt, or take the new tree without your local edits with ${PRODUCT_NAME} update ${mergeItem.kind}/${mergeItem.name}${target.scope === "local" ? " --local" : ""} --discard-local --yes`,
            },
          });
          if (result === null) return;
          printUpdateOutput({
            project,
            dataRepo,
            dryRun: opts.dryRun === true,
            results: [result],
            destructivePlan: createDestructiveChangePlan([], []),
            json: opts.json === true,
            dataSync,
          });
          return;
        }

        const results: UpdateResult[] = [];
        let projectChanged = false;
        let localChanged = false;
        const originalLock = structuredClone(projectLock);
        const fragmentNextLock = structuredClone(projectLock);
        const pendingFragmentEntries = new Map<string, LockEntryV4>();
        const touchedFragmentTargets = new Set<FragmentTarget>();
        let fragmentLockChanged = false;

        const ctx: UpdateContext = {
          memo: new GitReadMemo(),
          project,
          manifest,
          dataRepo,
          dryRun: opts.dryRun === true,
          explicit,
          externalSkillByName,
          projectLock: writableProjectLock,
          localLock: writableLocalLock,
          remotes,
          discardLocal: opts.discardLocal === true,
          yes: opts.yes === true,
        };
        const settleHolds = (holds: UpdateHold[]): Promise<UpdateResult[]> =>
          settleHeldItems({
            holds,
            project,
            manifest,
            dataRepo,
            projectLock: writableProjectLock,
            localLock: writableLocalLock,
            remotes,
            dryRun: opts.dryRun === true,
            json: opts.json === true,
            yes: opts.yes === true,
          });

        const preflight = await planUpdateWithHolds(
          ctx,
          targets,
          writableProjectLock,
          writableLocalLock,
        );
        if (opts.dryRun) {
          // Preview remote rows too, or a dry run prints "(no items tracked)"
          // and exits 0 while the real run would move pins.
          const dryRemote = await runRemoteUpdates({
            project,
            manifest,
            targets: remoteTargets,
            externalSkillByName,
            remotes,
            projectLock,
            localLock,
            merge: false,
            dryRun: true,
            json: opts.json === true,
            yes: opts.yes === true,
            discardLocal: opts.discardLocal === true,
          });
          const dryResults = [
            ...preflight.results,
            ...(await settleHolds(preflight.holds)),
            ...dryRemote.results,
          ];
          printUpdateOutput({
            project,
            dataRepo,
            dryRun: true,
            results: dryResults,
            destructivePlan: preflight.destructivePlan,
            json: opts.json === true,
            dataSync,
          });
          if (dryResults.some((result) => result.action === "error")) {
            throw new ResultExitError(itemErrorsExitCode(dryResults));
          }
          return;
        }
        // Only fragment targets abort: they share output files and can leave
        // the runtime diverged from the lock, whereas independent items
        // converge individually.
        const fragmentPreflightFailed = preflight.results.some(
          (result) =>
            result.action === "error" && isFragmentKindName(result.kind),
        );
        if (fragmentPreflightFailed) {
          printUpdateOutput({
            project,
            dataRepo,
            dryRun: false,
            results: preflight.results.filter(
              (result) => result.action === "error",
            ),
            destructivePlan: preflight.destructivePlan,
            json: opts.json === true,
            dataSync,
          });
          if (!opts.json) {
            console.log(
              "  no changes were written; fragment outputs are reconciled together",
            );
          }
          throw new ResultExitError(itemErrorsExitCode(preflight.results));
        }
        if (
          !(await confirmPluginConsent(
            preflight.results.flatMap(pinMovePoints),
            { json: opts.json === true, yes: opts.yes === true },
          ))
        ) {
          return;
        }
        if (
          !(await confirmDestructiveChanges(preflight.destructivePlan, {
            operation: "Update",
            json: opts.json === true,
            yes: opts.discardLocal === true,
            dryRun: false,
            rerunCommand: updateRerunCommand(refs, opts.local === true),
          }))
        ) {
          return;
        }
        const revalidated = await planUpdateWithHolds(
          ctx,
          targets,
          writableProjectLock,
          writableLocalLock,
        );
        assertDestructivePlanUnchanged(
          preflight.destructivePlan,
          revalidated.destructivePlan,
        );

        for (const hold of preflight.holds) {
          if (hold.lockOnlyEntry === undefined) continue;
          const lock =
            hold.target.scope === "local"
              ? writableLocalLock
              : writableProjectLock;
          lock.items[hold.target.key] = hold.lockOnlyEntry;
          if (hold.target.scope === "local") localChanged = true;
          else projectChanged = true;
        }

        for (const target of preflight.writable) {
          const { scope, key } = target;
          const lock =
            scope === "local" ? writableLocalLock : writableProjectLock;
          const entry = lock.items[key]!;
          // Use the pins the user approved, not a fresh read of the data repo.
          const outcome = await updateOneTarget(
            { ...ctx, approvedPins: preflight.pins },
            target,
            entry,
          );
          results.push(outcome.result);
          if (outcome.fragment) {
            const contribution = outcome.fragment;
            fragmentNextLock.items[contribution.key] = contribution.entry;
            pendingFragmentEntries.set(contribution.key, contribution.entry);
            for (const fragmentTarget of contribution.targets) {
              touchedFragmentTargets.add(fragmentTarget);
            }
            fragmentLockChanged =
              fragmentLockChanged || contribution.lockChanged;
          } else if (!ctx.dryRun && outcome.newEntry) {
            lock.items[key] = outcome.newEntry;
            if (outcome.changed) {
              if (scope === "local") localChanged = true;
              else projectChanged = true;
            }
          }
        }

        if (touchedFragmentTargets.size > 0 && dataRepo) {
          let reconcileFailed = false;
          const plans: FragmentOutputPlan[] = [];
          for (const target of touchedFragmentTargets) {
            try {
              plans.push(
                await planFragmentOutput({
                  memo: ctx.memo,
                  project,
                  dataRepo,
                  manifest,
                  oldLock: originalLock,
                  nextLock: fragmentNextLock,
                  target,
                }),
              );
            } catch (err) {
              reconcileFailed = true;
              results.push({
                key: fragmentTargetKey(target),
                source: "data",
                kind: fragmentKindForTarget(target),
                name: "(merged)",
                action: "error",
                ...itemErrorFields(err),
              });
            }
          }
          if (!reconcileFailed) {
            try {
              const appliedResults = await applyFragmentOutputPlans(plans, {
                dryRun: opts.dryRun,
              });
              for (const applied of appliedResults) {
                if (applied.action !== "already-current") {
                  results.push(fragmentMergedUpdateResult(applied));
                }
              }
            } catch (err) {
              reconcileFailed = true;
              const target =
                plans[0]?.target ?? [...touchedFragmentTargets][0]!;
              results.push({
                key: fragmentTargetKey(target),
                source: "data",
                kind: fragmentKindForTarget(target),
                name: "(merged)",
                action: "error",
                ...itemErrorFields(err),
              });
            }
          }
          if (!opts.dryRun && !reconcileFailed) {
            for (const [key, entry] of pendingFragmentEntries) {
              writableProjectLock.items[key] = entry;
            }
            projectChanged = projectChanged || fragmentLockChanged;
          }
        }

        // Save before the remote pass: it can throw, and a deferred save would
        // leave written shelf files not matching their lock, which `apply` then
        // reverts as drift.
        if (projectChanged) await saveLock(project, writableProjectLock);
        if (localChanged) await saveLocalLock(project, writableLocalLock);
        // Merges ask one item at a time, so they run after every clean item is
        // written and saved: a declined question cannot undo that work.
        results.push(...(await settleHolds(preflight.holds)));

        // Remote rows run after the shelf pass has saved its locks, so a remote
        // failure cannot undo the shelf pass.
        const remoteOutcome = await runRemoteUpdates({
          project,
          manifest,
          targets: remoteTargets,
          externalSkillByName,
          remotes,
          projectLock,
          localLock,
          merge: false,
          dryRun: false,
          json: opts.json === true,
          yes: opts.yes === true,
          discardLocal: opts.discardLocal === true,
        });
        results.push(...remoteOutcome.results);
        if (dataRepo !== undefined) {
          await removeFinishedProposals(dataRepo, manifest, results);
        }

        printUpdateOutput({
          project,
          dataRepo,
          dryRun: false,
          results,
          destructivePlan: preflight.destructivePlan,
          json: opts.json === true,
          dataSync,
        });
        if (!opts.json) {
          printRemoteAdoptGuidance(remoteOutcome.results);
          printRemoteSkipHint(remoteOutcome.results);
        }
        if (results.some((r) => r.action === "error")) {
          throw new ResultExitError(itemErrorsExitCode(results));
        }
        // A declined question is the user's answer. Every other hold leaves
        // newer content uninstalled, and a script must be able to see that.
        if (
          results.some(
            (r) => r.action === "held" && r.heldReason !== "merge-declined",
          )
        ) {
          throw new ResultExitError(ExitCode.Precondition);
        }
      },
    );
}

/**
 * Deletes the local proposal branch of each item whose proposal the remote
 * finished: merged, or deleted after a review.
 */
async function removeFinishedProposals(
  dataRepo: string,
  manifest: Manifest,
  results: readonly UpdateResult[],
): Promise<void> {
  for (const result of results) {
    if (result.action === "error" || result.action === "held") continue;
    // Fragment output rows carry an output name, not a lock key.
    let parsed: ReturnType<typeof parseLockKey>;
    try {
      parsed = parseLockKey(result.key);
    } catch {
      continue;
    }
    if (parsed.source !== "data") continue;
    await removeFinishedProposal({
      dataRepo,
      manifest,
      kind: parsed.kind,
      name: parsed.name,
    });
  }
}

interface UpdateDataSync {
  state: SyncState;
  before: string | null;
  after: string | null;
}

/** A sync failure never blocks: the local clone is still a valid source. */
async function syncBeforeUpdate(
  project: string,
  dataRepo: string,
  chosenOnCommandLine: boolean,
  ownedClone?: boolean,
): Promise<UpdateDataSync | null> {
  const refusal = chosenOnCommandLine
    ? null
    : await projectSelectedBinding(project, dataRepo);
  if (refusal !== null) {
    console.error(
      `⚠ did not fetch the data repo because ${refusal}. Using the local copy. If you trust this repository, run: ${explicitSyncCommand(dataRepo)}`,
    );
    return null;
  }
  try {
    const owned = ownedClone === true;
    const report = owned
      ? await syncOwnedClone(dataRepo)
      : await syncData(dataRepo, {
          fetchTimeoutMs: UPDATE_FETCH_TIMEOUT_MS,
        });
    const warning = syncWarning(report);
    if (warning !== null) console.error(`⚠ ${warning}`);
    return { state: report.state, before: report.before, after: report.after };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      `⚠ could not fetch the data repo; using the local copy: ${detail}`,
    );
    return { state: "fetch_failed", before: null, after: null };
  }
}

/**
 * Every hold leaves its files alone. Only a data-repo copy item can merge, and
 * only a terminal can answer the question, because a merge writes content
 * neither side authored.
 */
async function settleHeldItems(input: {
  holds: UpdateHold[];
  project: string;
  manifest: Manifest;
  dataRepo: string | undefined;
  projectLock: WritableLock;
  localLock: WritableLock;
  remotes: RemotesLock;
  dryRun: boolean;
  json: boolean;
  yes: boolean;
}): Promise<UpdateResult[]> {
  const settled: UpdateResult[] = [];
  for (const hold of input.holds) {
    if (hold.result.heldReason !== "merge-needs-terminal" || !input.dataRepo) {
      settled.push(hold.result);
      continue;
    }
    const ref = `${hold.result.kind}/${hold.result.name}`;
    const scopeFlag = hold.target.scope === "local" ? " --local" : "";
    const merge = (dryRun: boolean): Promise<UpdateResult | null> =>
      updateMergeTarget({
        project: input.project,
        manifest: input.manifest,
        dataRepo: input.dataRepo!,
        target: hold.target,
        ...(hold.pin !== undefined && { upstreamPin: hold.pin }),
        projectLock: input.projectLock,
        localLock: input.localLock,
        remotes: input.remotes,
        dryRun,
        consent: {
          json: input.json,
          yes: input.yes,
          dryRun,
          advice: `review it first, then run ${PRODUCT_NAME} update ${ref}${scopeFlag} --merge in a terminal`,
        },
      });
    let previewed: UpdateResult | null;
    try {
      previewed = await merge(true);
    } catch (error) {
      if (error instanceof MergeConflictError) {
        settled.push({
          ...hold.result,
          heldReason: "merge-conflict",
          conflicts: error.conflicts,
        });
      } else if (error instanceof PreconditionError) {
        settled.push({
          ...hold.result,
          heldReason: "merge-unsupported",
          hint: error.message,
        });
      } else {
        settled.push({
          ...hold.result,
          action: "error",
          ...itemErrorFields(error),
        });
      }
      continue;
    }
    if (input.dryRun) {
      settled.push({ ...hold.result, heldReason: "merge-available" });
      continue;
    }
    const context = confirmationContext();
    if (input.json || !context.stdinIsTTY || !context.stderrIsTTY) {
      settled.push(hold.result);
      continue;
    }
    const answer = await context.prompt(
      [
        `${ref} has your local edits and a newer version.`,
        `  your edits:   ${PRODUCT_NAME} status ${ref}${scopeFlag} --diff-view installed`,
        `  new version:  ${PRODUCT_NAME} status ${ref}${scopeFlag} --diff-view upstream`,
        "Merge the new version with your edits? [y/N] ",
      ].join("\n"),
    );
    if (!/^(y|yes)$/i.test(answer.trim())) {
      settled.push({ ...hold.result, heldReason: "merge-declined" });
      continue;
    }
    try {
      // The answer covers the merge that existed when the question appeared.
      const current = await merge(true);
      if (
        current?.currentSha !== previewed?.currentSha ||
        current?.mergeResultSha !== previewed?.mergeResultSha
      ) {
        throw new PreconditionError(
          `${ref} changed during the question; nothing was written. Rerun update.`,
        );
      }
      settled.push(
        (await merge(false)) ?? {
          ...hold.result,
          heldReason: "merge-declined",
        },
      );
    } catch (error) {
      settled.push({
        ...hold.result,
        action: "error",
        ...itemErrorFields(error),
      });
    }
  }
  return settled;
}

interface RemoteTarget {
  kind: RemoteItemKind;
  name: string;
  key: string;
  /**
   * Load-bearing: a bare sweep must not move a remote pin, so rows are still
   * listed for reporting and this flag stops them at the gate.
   */
  named: boolean;
}

function resolveRemoteTargets(
  remotes: RemotesLock,
  refs: string[],
): RemoteTarget[] {
  if (refs.length > 0) {
    return refs.flatMap((itemRef) =>
      remoteKeysForNamedRef(remotes, parseItemRef(itemRef)).map((key) => {
        const parsed = parseRemoteKey(key);
        return { key, kind: parsed.kind, name: parsed.name, named: true };
      }),
    );
  }
  return Object.keys(remotes.items).map((key) => {
    const parsed = parseRemoteKey(key);
    return { key, kind: parsed.kind, name: parsed.name, named: false };
  });
}

interface RemoteUpdateOutcome {
  results: UpdateResult[];
}

interface RemoteMergeFacts {
  action: UpdateAction;
  mergeBase: string;
  mergedUpstreamCommit: string;
  mergeResultSha: string;
}

/**
 * Consent lives here, not in `updateRemoteItem`, which sees no `--yes`,
 * `--json` or terminal state and so lets a bare sweep skip without entering the
 * write path.
 */
async function runRemoteUpdates(input: {
  project: string;
  manifest: Manifest;
  targets: RemoteTarget[];
  externalSkillByName: Map<string, ExternalSkill>;
  remotes: RemotesLock;
  projectLock: Lock;
  localLock: Lock;
  merge: boolean;
  dryRun: boolean;
  json: boolean;
  yes: boolean;
  discardLocal: boolean;
}): Promise<RemoteUpdateOutcome> {
  const results: UpdateResult[] = [];
  for (const target of input.targets) {
    const entry = input.remotes.items[target.key]!;
    // A remote row writes `.agents/skills/<name>`, the same path skills.sh
    // writes, and skills.sh can claim the name after the pull; a named request
    // fails, a sweep records the skip.
    const external = input.externalSkillByName.get(target.name);
    if (external) {
      const message = skillsShConflictMessage(external);
      if (target.named) {
        throw new PreconditionError(
          `not updating ${remoteKey(target.kind, target.name)} — ${message}`,
        );
      }
      results.push({
        key: target.key,
        scope: "local",
        source: "remote",
        kind: target.kind,
        name: target.name,
        action: "skipped-external",
        error: message,
      });
      continue;
    }
    try {
      await assertSkillTargetFree(
        input.project,
        target.kind,
        target.name,
        {
          project: input.projectLock,
          local: input.localLock,
          remotes: input.remotes,
        },
        { key: target.key },
      );
    } catch (err) {
      if (target.named) throw err;
      results.push({
        key: target.key,
        scope: "local",
        source: "remote",
        kind: target.kind,
        name: target.name,
        action: "error",
        ...itemErrorFields(err),
      });
      continue;
    }
    if (!target.named) {
      // A routine sweep must not become interactive or move a pin the user has
      // not reviewed.
      results.push(remoteResult(target, "skipped", entry, entry.sourceCommit));
      continue;
    }
    const upstreamPreview = await previewRemoteUpdate({
      project: input.project,
      kind: target.kind,
      name: target.name,
      entry,
    });
    // Plugin-run consent for `--merge` reads the merged files, and the merge
    // writes only the files the prompt showed.
    const mergePlan =
      input.merge && !upstreamPreview.current
        ? await remoteMergeNewRuns({
            project: input.project,
            kind: target.kind,
            name: target.name,
            entry,
            preview: upstreamPreview,
          })
        : null;
    const preview =
      mergePlan === null
        ? upstreamPreview
        : { ...upstreamPreview, newRuns: mergePlan.newRuns };
    if (preview.current) {
      results.push(
        remoteResult(target, "already-current", entry, preview.to, entry),
      );
      continue;
    }
    // `--yes` answers the new-content question only, so edits need their own
    // explicit choice before the pin can move.
    if (!input.merge && !input.discardLocal) {
      const edits = await planRemotePinMove({
        project: input.project,
        manifest: input.manifest,
        kind: target.kind,
        name: target.name,
        entry,
        preview,
      });
      if (edits.changes.length > 0) {
        results.push({
          ...remoteResult(target, "held", entry, entry.sourceCommit),
          heldReason: "merge-explicit",
          editedFiles: new Set(edits.changes.map((c) => c.path)).size,
        });
        continue;
      }
    }
    const consent = await confirmRemotePinMove({
      project: input.project,
      manifest: input.manifest,
      kind: target.kind,
      name: target.name,
      entry,
      preview,
      dryRun: input.dryRun,
      json: input.json,
      yes: input.yes,
    });
    if (!consent.approved) return { results };
    // The prompt can stay open arbitrarily long, and an editor save in that
    // window would make the write destroy content the loss summary never
    // listed, so re-plan and compare first.
    if (consent.plan !== null) {
      assertDestructivePlanUnchanged(
        consent.plan,
        await planRemotePinMove({
          project: input.project,
          manifest: input.manifest,
          kind: target.kind,
          name: target.name,
          entry,
          preview,
        }),
      );
    }
    const mergeOutcome = input.merge
      ? await updateMergeRemoteTarget({
          project: input.project,
          kind: target.kind,
          name: target.name,
          entry,
          preview,
          dryRun: input.dryRun,
          ...(mergePlan !== null &&
            mergePlan.files !== null && { approvedFiles: mergePlan.files }),
        })
      : null;
    const moved: RemoteUpdateResult =
      mergeOutcome ??
      (await updateRemoteItem({
        project: input.project,
        kind: target.kind,
        name: target.name,
        entry,
        preview,
        dryRun: input.dryRun,
      }));
    // Report as merged only if the merge changed the installed copy; a
    // `--merge` whose local copy already matched upstream merged nothing.
    const mergeFacts: RemoteMergeFacts | null =
      mergeOutcome?.merged === true
        ? {
            action:
              mergeOutcome.action === "would-update" ? "would-merge" : "merged",
            mergeBase: mergeOutcome.mergeBase,
            mergedUpstreamCommit: mergeOutcome.to,
            mergeResultSha: mergeOutcome.mergeResultDigest,
          }
        : null;
    const wouldAsk =
      input.dryRun &&
      preview.newRuns !== null &&
      runsHaveEntries(preview.newRuns)
        ? preview.newRuns
        : null;
    results.push({
      ...remoteResult(
        target,
        mergeFacts?.action ?? moved.action,
        entry,
        moved.to,
        moved.entry,
      ),
      ...(mergeFacts !== null && {
        mergeBase: mergeFacts.mergeBase,
        mergedUpstreamCommit: mergeFacts.mergedUpstreamCommit,
        mergeResultSha: mergeFacts.mergeResultSha,
      }),
      ...(wouldAsk !== null && { newRuns: wouldAsk }),
    });
    if (!input.dryRun && moved.action === "updated") {
      input.remotes.items[target.key] = moved.entry;
      // Save before the next row can refuse the command: `reconcileRemoteItem`
      // already rewrote files, and a deferred save would show them as drift.
      await saveRemotesLock(input.project, input.remotes);
    }
  }
  return { results };
}

interface RemoteConsent {
  approved: boolean;
  plan: DestructiveChangePlan | null;
}

/**
 * One prompt for both consent and the drift gate: asking twice would make
 * `--yes` mean two different answers.
 */
async function confirmRemotePinMove(input: {
  project: string;
  manifest: Manifest;
  kind: RemoteItemKind;
  name: string;
  entry: RemoteLockEntry;
  preview: Awaited<ReturnType<typeof previewRemoteUpdate>>;
  dryRun: boolean;
  json: boolean;
  yes: boolean;
}): Promise<RemoteConsent> {
  if (input.dryRun) return { approved: true, plan: null };
  const plugin = input.preview.plugin;
  const newRuns = input.preview.newRuns;
  const runsLines =
    newRuns !== null && runsHaveEntries(newRuns)
      ? newPluginRunsField("runs", newRuns)
      : [];
  if (input.yes) {
    for (const line of runsLines) console.error(line);
    return { approved: true, plan: null };
  }
  const destruction = await planRemotePinMove(input);
  // A plugin row reports its own facts because `remotePinMoveFactsLines` needs
  // a SKILL.md at the subpath, which a plugin root lacks.
  const factsLines =
    plugin === null
      ? await remotePinMoveFactsLines(input.entry, input.preview.to)
      : [];
  const block = [
    `  pinned    ${input.preview.from.slice(0, 7)}  ->  ${input.preview.to.slice(0, 7)}   (from the local cache, no network)`,
    ...(plugin === null ? [] : pluginVersionLines(plugin)),
    `  files     ${input.preview.changed.length} changed`,
    ...input.preview.changed.map(
      (path) => `              ${sanitizeDisplayText(path)}`,
    ),
    ...runsLines,
    ...(destruction.changes.length > 0
      ? ["", renderDestructiveChanges("Update", destruction.changes)]
      : []),
    "",
    ...(factsLines.length > 0 ? [...factsLines, ""] : []),
    "  capshelf does not review this content. Your agent runs it with your permissions.",
  ].join("\n");
  const context = confirmationContext();
  if (input.json || !context.stdinIsTTY || !context.stderrIsTTY) {
    const review = `review it, then authorize with --yes: ${PRODUCT_NAME} update ${input.kind}/${input.name} --yes`;
    const hint = [
      ...(plugin === null ? [] : pluginVersionLines(plugin)),
      ...runsLines,
    ];
    throw new PreconditionError(
      `not moving ${remoteKey(input.kind, input.name)} to ${input.preview.to.slice(0, 7)} without consent — it is content from a repository outside your shelf`,
      {
        hint:
          hint.length === 0
            ? review
            : [...hint, `  ${review}`].join("\n").replace(/^ {2}/, ""),
      },
    );
  }
  const answer = await context.prompt(`${block}\nMove the pin? [y/N] `);
  if (/^(y|yes)$/i.test(answer.trim())) {
    return { approved: true, plan: destruction };
  }
  context.stderr.write("Update cancelled; no changes were written.\n");
  return { approved: false, plan: null };
}

function pluginVersionLines(plugin: RemotePluginChange): string[] {
  if (plugin.versionFrom === null && plugin.versionTo === null) return [];
  const from = sanitizeDisplayText(plugin.versionFrom ?? "(none)");
  const to = sanitizeDisplayText(plugin.versionTo ?? "(none)");
  return [`  version   ${from}  ->  ${to}  (${PLUGIN_MANIFEST_REL})`];
}

/**
 * Read at the commit the pin would move to, not the pinned one; facts only
 * inform, so any read failure is caught and reported as one line rather than
 * failing the update.
 */
async function remotePinMoveFactsLines(
  entry: RemoteLockEntry,
  commit: string,
): Promise<string[]> {
  const cache = remoteCacheState(entry.upstream);
  const candidate = await candidateAtSubpath(
    cache.path,
    commit,
    entry.subpath,
  ).catch(() => null);
  if (candidate === null) {
    return [`  plugin facts could not be read at ${commit.slice(0, 7)}`];
  }
  const facts = candidate.plugin;
  return facts !== undefined && factsWarnOnInstall(facts)
    ? renderPluginFacts(facts)
    : [];
}

async function planRemotePinMove(input: {
  project: string;
  manifest: Manifest;
  kind: RemoteItemKind;
  name: string;
  entry: RemoteLockEntry;
  preview: Awaited<ReturnType<typeof previewRemoteUpdate>>;
}): Promise<DestructiveChangePlan> {
  const pin = input.preview.pin;
  if (pin === null) return createDestructiveChangePlan([]);
  const cache = remoteCacheState(input.entry.upstream);
  const current = remoteTreeSource(
    cache.path,
    input.entry.sourceCommit,
    input.entry.subpath,
  );
  const selected = remoteTreeSource(
    cache.path,
    pin.sourceCommit,
    input.entry.subpath,
  );
  const next: RemoteLockEntry = {
    ...input.entry,
    sourceCommit: pin.sourceCommit,
    sourcePinDigest: pin.sourcePinDigest,
  };
  // Keep the snapshot, not just the change list:
  // `assertDestructivePlanUnchanged` compares it to detect files edited while
  // the prompt was up.
  const planned = await planCopyDirectoryDestruction({
    project: input.project,
    currentSource: current,
    selectedSource: selected,
    manifest: input.manifest,
    kind: input.kind,
    name: input.name,
    key: remoteKey(input.kind, input.name),
    scope: "local",
    currentEntry: remoteEntryAsDataEntry(input.entry),
    selectedEntry: remoteEntryAsDataEntry(next),
    reviewCommand: `${PRODUCT_NAME} status ${input.kind}/${input.name} --diff-view installed`,
    repairUnresolvableCurrent: true,
  });
  return createDestructiveChangePlan(planned.changes, planned.snapshotParts);
}

function remoteResult(
  target: RemoteTarget,
  action: UpdateAction,
  entry: RemoteLockEntry,
  to: string,
  next?: RemoteLockEntry,
): UpdateResult {
  return {
    key: target.key,
    scope: "local",
    source: "remote",
    kind: target.kind,
    name: target.name,
    action,
    sha: next?.sourcePinDigest ?? entry.sourcePinDigest,
    lockedSha: entry.sourcePinDigest,
    plannedSha: next?.sourcePinDigest ?? entry.sourcePinDigest,
    sourceCommit: to,
  };
}

function printRemoteAdoptGuidance(results: UpdateResult[]): void {
  for (const result of results) {
    if (result.source !== "remote") continue;
    if (result.action !== "updated" && result.action !== "merged") continue;
    console.log(
      `  promote is not available for a remote ${result.kind === "plugins" ? "plugin" : "skill"}. to keep it permanently: ${PRODUCT_NAME} share ${result.kind}/${result.name} --adopt`,
    );
  }
}

function printRemoteSkipHint(results: UpdateResult[]): void {
  const skipped = results.filter(
    (result) => result.source === "remote" && result.action === "skipped",
  );
  if (skipped.length === 0) return;
  const noun = skipped.every((result) => result.kind === "skills")
    ? "skill"
    : skipped.every((result) => result.kind === "plugins")
      ? "plugin"
      : "item";
  console.log(
    `  ${skipped.length} remote ${skipped.length === 1 ? `${noun} was` : `${noun}s were`} left alone; a sweep never accepts new third-party content`,
  );
  console.log(
    `  move one: ${PRODUCT_NAME} update ${skipped[0]!.kind}/${skipped[0]!.name}`,
  );
  console.log(
    `  no network was used. check for newer upstreams: ${PRODUCT_NAME} status --check-upstream`,
  );
}

async function updateMergeTarget(input: {
  project: string;
  manifest: Manifest;
  dataRepo: string;
  target: ScopedTarget;
  projectLock: WritableLock;
  localLock: WritableLock;
  remotes: RemotesLock;
  dryRun: boolean;
  /**
   * The merge pins this upstream pin instead of a fresh one, and
   * `revalidateUpdateMergeInputs` refuses if the data repo moved past it during
   * the prompt.
   */
  upstreamPin?: PinnedSource;
  consent: PluginConsentOptions;
}): Promise<UpdateResult | null> {
  const { project, dataRepo, target, dryRun } = input;
  const lock = target.scope === "local" ? input.localLock : input.projectLock;
  const entry = lock.items[target.key];
  const parsed = parseLockKey(target.key);
  const scopeFlag = target.scope === "local" ? " --local" : "";
  if (entry?.source !== "data") {
    throw new PreconditionError(
      "update --merge requires a version 4 data lock entry",
    );
  }
  await assertUpdateMergeNotSkillsShOwned(project, parsed.kind, parsed.name);
  if (entry.local === true) {
    throw new PreconditionError(
      `not updating ${parsed.kind}/${parsed.name} --merge — marked as intentional project-local divergence\n` +
        `  clear the marker first:\n    ${PRODUCT_NAME} keep-local ${parsed.kind}/${parsed.name}${scopeFlag} --unset`,
    );
  }
  if (!isCopyDirectoryItemKind(parsed.kind)) {
    throw new PreconditionError(
      `update --merge supports only ${COPY_DIRECTORY_ITEM_KINDS.join(", ")}; ${parsed.kind}/${parsed.name} is not supported`,
    );
  }
  const kind = parsed.kind;
  if (target.scope === "local") {
    assertLocalScopeSupported(
      parsed.kind,
      parsed.name,
      "update --merge --local",
    );
  }

  await assertRepoClean(dataRepo);
  const repoRelPath = itemRepoRelPath(parsed.kind, parsed.name);
  const plannedHead = await headSha(dataRepo);
  const upstreamPin =
    input.upstreamPin ??
    (await pinCurrentSource(dataRepo, parsed.kind, parsed.name));
  const item = await findMasterItemByRef(dataRepo, {
    kind: parsed.kind,
    name: parsed.name,
  });
  if (!item) {
    throw new PreconditionError(
      `missing upstream item: ${parsed.kind}/${parsed.name}`,
    );
  }
  const needsSnapshot = await captureCommittedItemNeeds(dataRepo, item);
  const snapshot = await installedSnapshot(
    project,
    parsed.kind,
    parsed.name,
    target.scope,
  );
  if (snapshot === null) {
    throw new PreconditionError(
      `installed item is missing: ${installedPath(project, parsed.kind, parsed.name)}`,
    );
  }
  const [localFiles, localSidecar, upstreamFiles] = await Promise.all([
    namedFilesFromInstalledSnapshot(snapshot),
    sidecarFromInstalledSnapshot(snapshot),
    namedFilesAtCommit(dataRepo, repoRelPath, plannedHead),
  ]);
  const upstreamEntries = await itemTreeEntriesAtCommit(
    gitTreeSource({
      repo: dataRepo,
      kind: parsed.kind,
      name: parsed.name,
      commit: plannedHead,
    }),
    parsed.kind,
  );
  const hashWidth = hashWidthOf(upstreamEntries);
  const upstreamChanged = upstreamPin.sourcePinDigest !== entry.sourcePinDigest;
  const localSha = namedFilesPinDigest(localFiles, hashWidth);
  const localChanged = localSha !== entry.sourcePinDigest;

  let mergeBase = entry.sourceCommit;
  let resultFiles = upstreamFiles;
  let performedMerge = false;
  if (localChanged && upstreamChanged) {
    const resolvedBase = await resolveCommit(dataRepo, entry.sourceCommit);
    if (resolvedBase === null) {
      throw mergeUpdateProvenanceError(
        parsed.kind,
        parsed.name,
        "the locked source commit is not available in the data repo",
      );
    }
    mergeBase = resolvedBase;
    if (!(await isAncestor(dataRepo, mergeBase, plannedHead))) {
      throw mergeUpdateProvenanceError(
        parsed.kind,
        parsed.name,
        "the locked source commit is not an ancestor of data-repo HEAD",
      );
    }
    if (
      (await objectTypeAtCommit(dataRepo, mergeBase, repoRelPath)) !== "tree"
    ) {
      throw mergeUpdateProvenanceError(
        parsed.kind,
        parsed.name,
        "the locked source commit does not contain the item directory",
      );
    }
    const baseFiles = await namedFilesAtCommit(
      dataRepo,
      repoRelPath,
      mergeBase,
    );
    const baseEntries = await itemTreeEntriesAtCommit(
      gitTreeSource({
        repo: dataRepo,
        kind: parsed.kind,
        name: parsed.name,
        commit: mergeBase,
      }),
      parsed.kind,
    );
    if (sourcePinDigest(baseEntries) !== entry.sourcePinDigest) {
      throw mergeUpdateProvenanceError(
        parsed.kind,
        parsed.name,
        "the locked source commit does not reproduce the locked item content",
      );
    }
    const merged = await mergeNamedTrees(baseFiles, localFiles, upstreamFiles);
    if (!merged.ok) {
      throw new MergeConflictError(
        `automatic merge conflicts in ${parsed.kind}/${parsed.name}; nothing changed.\n\n` +
          `  conflicting paths:\n${merged.conflicts.map((path) => `    ${path}`).join("\n")}`,
        merged.conflicts,
      );
    }
    resultFiles = merged.files;
    performedMerge = !namedFilesEqual(resultFiles, upstreamFiles);
  } else if (localChanged && !upstreamChanged) {
    resultFiles = localFiles;
  }
  const kept = await keptByInstalledReconciliation(
    snapshot.localPath,
    localFiles,
    resultFiles,
  );
  assertMergedPluginName(kind, parsed.name, resultFiles, kept);

  const newEntry = refreshDataLockEntry(entry, {
    pin: upstreamPin,
    ...needsSnapshot,
  });
  const lockChanged = JSON.stringify(entry) !== JSON.stringify(newEntry);
  const filesChanged = !namedFilesEqual(localFiles, resultFiles);
  const mergeResultSha = namedFilesPinDigest(resultFiles, hashWidth);
  const action: UpdateAction = performedMerge
    ? dryRun
      ? "would-merge"
      : "merged"
    : lockChanged || filesChanged
      ? dryRun
        ? "would-update"
        : "updated"
      : "already-current";

  if (filesChanged) {
    await assertNoDestinationCollisions(
      `${parsed.kind}/${parsed.name}`,
      snapshot.localPath,
      resultFiles.map((file) => file.path),
    );
    const reconciliation = await copyDirectoryReconciliationFiles({
      project,
      source: contentSourceFor({
        entry: newEntry,
        kind,
        name: parsed.name,
        repo: dataRepo,
      }),
      manifest: input.manifest,
      kind,
      name: parsed.name,
      entry: newEntry,
      previous: {
        entry,
        source: contentSourceFor({
          entry,
          kind,
          name: parsed.name,
          repo: dataRepo,
        }),
      },
      scope: target.scope,
    });
    await assertNoPreservedPathCollisions({
      destination: snapshot.localPath,
      preserved: reconciliation.preserved,
      expected: resultFiles,
      kind,
      name: parsed.name,
    });
  }

  // Consent reads the exact merged tree being written, and
  // `revalidateUpdateMergeInputs` refuses if inputs moved during the prompt, so
  // approved files are the written files.
  const newRuns =
    (lockChanged || filesChanged) && installsAtSkillTarget(kind)
      ? await mergedPluginNewRuns({
          dataRepo,
          kind,
          name: parsed.name,
          entry,
          files: resultFiles,
          kept,
        })
      : null;
  if (
    newRuns !== null &&
    !(await confirmPluginConsent(
      [{ kind: "pin-move", ref: `${kind}/${parsed.name}`, runs: newRuns }],
      input.consent,
    ))
  ) {
    return null;
  }

  if (!dryRun && (lockChanged || filesChanged)) {
    if (installsAtSkillTarget(kind)) {
      await assertSkillTargetFree(
        project,
        kind,
        parsed.name,
        {
          project: input.projectLock,
          local: input.localLock,
          remotes: input.remotes,
        },
        { key: target.key },
      );
    }
    await revalidateUpdateMergeInputs({
      ...input,
      entry,
      parsed: { ...parsed, kind },
      plannedHead,
      upstreamPin,
      needsSnapshot,
      localFiles,
      localSidecar,
    });
    const transaction = filesChanged
      ? await beginInstalledReconciliation(
          snapshot.localPath,
          localFiles,
          resultFiles,
          { root: project },
        )
      : null;
    const previous = lock.items[target.key];
    lock.items[target.key] = newEntry;
    try {
      if (target.scope === "local")
        await saveLocalLock(project, input.localLock);
      else await saveLock(project, input.projectLock);
      await transaction?.commit();
    } catch (error) {
      if (previous) lock.items[target.key] = previous;
      await transaction?.rollback();
      throw error;
    }
  }

  return {
    key: target.key,
    scope: target.scope,
    source: parsed.source,
    kind: parsed.kind,
    name: parsed.name,
    action,
    sha: upstreamPin.sourcePinDigest,
    currentSha: localSha,
    lockedSha: entry.sourcePinDigest,
    plannedSha: upstreamPin.sourcePinDigest,
    sourceCommit: upstreamPin.sourceCommit,
    ...(dryRun && { dryRun: true as const }),
    ...(performedMerge && {
      merged: true as const,
      mergeResultSha,
      mergeBase,
      mergedUpstreamCommit: plannedHead,
    }),
    runtimeWarnings: runtimeWarningsForItem(project, parsed.kind, parsed.name),
    ...(dryRun && newRuns !== null && runsHaveEntries(newRuns) && { newRuns }),
  };
}

/**
 * Use an empty pinned tree when the old pin is unreadable so missing history
 * cannot hide new runs; kept local files still count on both sides.
 */
async function mergedPluginNewRuns(input: {
  dataRepo: string;
  kind: SkillTargetKind;
  name: string;
  entry: DataLockEntryV4;
  files: readonly NamedFile[];
  kept: readonly KeptInstalledEntry[];
}): Promise<PluginRuns | null> {
  const { dataRepo, kind, name, entry } = input;
  const previousEntries = await itemTreeEntriesAtCommit(
    gitTreeSource({ repo: dataRepo, kind, name, commit: entry.sourceCommit }),
    kind,
  ).catch(() => []);
  const extras = input.kept;
  const merged = await itemPluginRunsFromFiles(kind, input.files, extras);
  if (merged === null) return null;
  const previous = (await itemPluginRunsAtCommit(
    dataRepo,
    kind,
    previousEntries,
    extras,
  )) ?? { hooks: [], mcpServers: [], unknown: [] };
  return newRunsEntries(previous, merged);
}

async function revalidateUpdateMergeInputs(input: {
  project: string;
  dataRepo: string;
  target: ScopedTarget;
  projectLock: WritableLock;
  localLock: WritableLock;
  remotes: RemotesLock;
  entry: DataLockEntryV4;
  parsed: ReturnType<typeof parseLockKey> & {
    kind: CopyDirectoryItemKind;
  };
  plannedHead: string;
  upstreamPin: Awaited<ReturnType<typeof pinCurrentSource>>;
  needsSnapshot: Awaited<ReturnType<typeof captureCommittedItemNeeds>>;
  localFiles: Awaited<ReturnType<typeof namedFilesFromInstalledSnapshot>>;
  localSidecar: Buffer | null;
}): Promise<void> {
  await assertUpdateMergeNotSkillsShOwned(
    input.project,
    input.parsed.kind,
    input.parsed.name,
  );
  await assertRepoClean(input.dataRepo);
  const persistedLock =
    input.target.scope === "local"
      ? await loadLocalLock(input.project)
      : await loadLock(input.project);
  const currentLock = persistedLock.items[input.target.key];
  const currentSnapshot = await installedSnapshot(
    input.project,
    input.parsed.kind,
    input.parsed.name,
    input.target.scope,
  );
  const currentPin = await pinCurrentSource(
    input.dataRepo,
    input.parsed.kind,
    input.parsed.name,
  );
  const currentItem = await findMasterItemByRef(input.dataRepo, {
    kind: input.parsed.kind,
    name: input.parsed.name,
  });
  const currentNeeds = currentItem
    ? await captureCommittedItemNeeds(input.dataRepo, currentItem)
    : null;
  if (
    (await headSha(input.dataRepo)) !== input.plannedHead ||
    JSON.stringify(currentLock) !== JSON.stringify(input.entry) ||
    currentSnapshot === null ||
    !namedFilesEqual(
      await namedFilesFromInstalledSnapshot(currentSnapshot),
      input.localFiles,
    ) ||
    !bufferOrNullEqual(
      await sidecarFromInstalledSnapshot(currentSnapshot),
      input.localSidecar,
    ) ||
    currentPin.sourcePinDigest !== input.upstreamPin.sourcePinDigest ||
    currentPin.sourceCommit !== input.upstreamPin.sourceCommit ||
    JSON.stringify(currentNeeds) !== JSON.stringify(input.needsSnapshot)
  ) {
    throw new PreconditionError(
      `${input.parsed.kind}/${input.parsed.name} changed while preparing the merge; nothing was written. Rerun update --merge.`,
    );
  }
}

async function assertUpdateMergeNotSkillsShOwned(
  project: string,
  kind: ItemKind,
  name: string,
): Promise<void> {
  if (!installsAtSkillTarget(kind)) return;
  const external = await findSkillsShSkill(project, name);
  if (!external) return;
  throw new PreconditionError(
    `not updating ${kind}/${name} — ${skillsShConflictMessage(external)}`,
  );
}

function bufferOrNullEqual(a: Buffer | null, b: Buffer | null): boolean {
  return a === null ? b === null : b !== null && a.equals(b);
}

function namedFilesPinDigest(
  files: Awaited<ReturnType<typeof namedFilesFromInstalledSnapshot>>,
  width: 40 | 64,
): string {
  return sourcePinDigest(
    files.map((file) => ({
      path: file.path,
      mode: file.mode,
      blobId: blobIdOf(file.content, width),
      repoRelPath: file.path,
    })),
  );
}

function mergeUpdateProvenanceError(
  kind: string,
  name: string,
  reason: string,
): PreconditionError {
  return new PreconditionError(
    `cannot merge ${kind}/${name}: ${reason}; nothing changed`,
  );
}

export interface UpdateContext {
  memo: GitReadMemo;
  project: string;
  manifest: Manifest;
  dataRepo: string | undefined;
  dryRun: boolean;
  explicit: boolean;
  externalSkillByName: Map<string, ExternalSkill>;
  projectLock: Lock;
  localLock: Lock;
  remotes: RemotesLock;
  /**
   * The write pass records exactly these pins and needs, so a data-repo commit
   * after the prompt cannot reach the folder unasked.
   */
  approvedPins?: ReadonlyMap<string, ApprovedSource>;
  /**
   * Read once per preflight pass so every snapshot shares one commit; the next
   * pass re-reads `HEAD` so revalidation still sees a moved `HEAD`.
   */
  dataHead?: string;
  discardLocal?: boolean;
  yes?: boolean;
}

interface UpdatePreflight {
  results: UpdateResult[];
  destructivePlan: DestructiveChangePlan;
  pins: Map<string, ApprovedSource>;
  holds: UpdateHold[];
}

interface HeldUpdatePlan extends UpdatePreflight {
  writable: ScopedTarget[];
}

/** An item whose files this run must not write, because they hold edits. */
interface UpdateHold {
  target: ScopedTarget;
  result: UpdateResult;
  /** Set when only lock metadata moved, so the lock can move without a write. */
  lockOnlyEntry?: LockEntryV4;
  pin?: PinnedSource;
}

/**
 * Re-plans until no item is newly held: a held fragment keeps its old
 * contribution, which can make another fragment's shared output unsafe.
 */
async function planUpdateWithHolds(
  ctx: UpdateContext,
  targets: ScopedTarget[],
  projectLock: WritableLock,
  localLock: WritableLock,
): Promise<HeldUpdatePlan> {
  const holds = new Map<string, UpdateHold>();
  for (;;) {
    const writable = targets.filter(
      (target) => !holds.has(pinKey(target.scope, target.key)),
    );
    const plan = await planUpdatePreflight(
      ctx,
      writable,
      projectLock,
      localLock,
    );
    if (plan.holds.length === 0) {
      return { ...plan, holds: [...holds.values()], writable };
    }
    for (const hold of plan.holds) {
      holds.set(pinKey(hold.target.scope, hold.target.key), hold);
    }
  }
}

function holdFor(
  target: ScopedTarget,
  currentEntry: LockEntryV4,
  outcome: TargetOutcome,
  changes: readonly DestructiveChange[],
): UpdateHold {
  const selected = outcome.fragment?.entry ?? outcome.newEntry;
  const newer =
    selected !== undefined &&
    entryIdentity(selected) !== entryIdentity(currentEntry);
  const { newRuns: _newRuns, dryRun: _dryRun, ...row } = outcome.result;
  const editedFiles = new Set(changes.map((change) => change.path)).size;
  const localDifferences = changes.flatMap((change) =>
    change.detail !== undefined && change.detail !== "content edit"
      ? [{ path: change.path, detail: change.detail }]
      : [],
  );
  const facts = {
    editedFiles,
    ...(localDifferences.length > 0 && { localDifferences }),
  };
  if (!newer) {
    const lockMoved = outcome.fragment?.lockChanged ?? outcome.changed;
    return {
      target,
      result: { ...row, action: "kept-edits", ...facts },
      ...(lockMoved === true &&
        selected !== undefined && { lockOnlyEntry: selected }),
    };
  }
  const canMerge =
    currentEntry.source === "data" &&
    isCopyDirectoryItemKind(parseLockKey(target.key).kind);
  return {
    target,
    result: {
      ...row,
      action: "held",
      heldReason: canMerge ? "merge-needs-terminal" : "merge-unsupported",
      ...facts,
    },
    ...(outcome.approved !== undefined && { pin: outcome.approved.pin }),
  };
}

/**
 * Needs come from data-repo HEAD, not `pin.sourceCommit`, which excludes
 * sidecar commits so a needs-only change would never be seen.
 */
interface ApprovedSource {
  pin: PinnedSource;
  needs: Awaited<ReturnType<typeof captureCommittedItemNeeds>>;
}

function pinKey(scope: "project" | "local", key: string): string {
  return `${scope}:${key}`;
}

async function planUpdatePreflight(
  ctx: UpdateContext,
  targets: ScopedTarget[],
  projectLock: WritableLock,
  localLock: WritableLock,
): Promise<UpdatePreflight> {
  const dataHead =
    ctx.dataRepo === undefined
      ? undefined
      : await headSha(ctx.dataRepo).catch(() => undefined);
  const dryContext = {
    ...ctx,
    dryRun: true,
    ...(dataHead !== undefined && { dataHead }),
  };
  // An item path holds the same blobs at `HEAD` as at its last touching commit,
  // so one read at both commits covers every item.
  if (ctx.dataRepo !== undefined && dataHead !== undefined) {
    await prefetchSourceCommits(
      ctx.dataRepo,
      dataHead,
      targets.flatMap((target) => {
        const parsed = parseLockKey(target.key);
        return parsed.source === "data" ? [parsed] : [];
      }),
      ctx.memo,
    );
  }
  if (ctx.dataRepo !== undefined) {
    await prefetchItemBlobs(
      ctx.dataRepo,
      pinnedDataItems(targets, projectLock, localLock).flatMap((item) =>
        dataHead === undefined ? [item] : [item, { ...item, commit: dataHead }],
      ),
      ctx.memo,
    );
  }
  const results: UpdateResult[] = [];
  const changes: DestructiveChange[] = [];
  const snapshotParts: string[] = [];
  const fragmentNextLock = structuredClone(projectLock);
  const fragmentTargets = new Set<FragmentTarget>();
  const fragmentItems = new Map<FragmentTarget, Set<string>>();
  const fragmentOwners = new Map<
    FragmentTarget,
    { target: ScopedTarget; entry: LockEntryV4; outcome: TargetOutcome }[]
  >();
  const holds: UpdateHold[] = [];

  const pins = new Map<string, ApprovedSource>();
  for (const target of targets) {
    const lock = target.scope === "local" ? localLock : projectLock;
    const currentEntry = lock.items[target.key]!;
    const outcome = await updateOneTarget(dryContext, target, currentEntry);
    results.push(outcome.result);
    if (outcome.approved) {
      pins.set(pinKey(target.scope, target.key), outcome.approved);
    }
    snapshotParts.push(
      `update-result:${target.scope}:${target.key}:${JSON.stringify(outcome.result)}`,
    );
    if (outcome.result.action === "error") continue;

    const parsed = parseLockKey(target.key);
    const selectedEntry = outcome.fragment?.entry ?? outcome.newEntry;
    if (selectedEntry) {
      snapshotParts.push(
        `update-entry:${target.scope}:${target.key}:${lockEntrySnapshot(selectedEntry)}`,
      );
    }
    if (outcome.fragment) {
      fragmentNextLock.items[target.key] = outcome.fragment.entry;
      for (const fragmentTarget of outcome.fragment.targets) {
        fragmentTargets.add(fragmentTarget);
        const items = fragmentItems.get(fragmentTarget) ?? new Set<string>();
        items.add(`${parsed.kind}/${parsed.name}`);
        fragmentItems.set(fragmentTarget, items);
        fragmentOwners.set(fragmentTarget, [
          ...(fragmentOwners.get(fragmentTarget) ?? []),
          { target, entry: currentEntry, outcome },
        ]);
      }
      continue;
    }
    if (!selectedEntry || outcome.result.action === "kept-local") continue;

    const reviewCommand = itemReviewCommand(
      parsed.kind,
      parsed.name,
      target.scope,
    );
    // A planner failure is this item's failure, so one unresolvable pin cannot
    // stop healthy items from being written.
    try {
      if (isCopyDirectoryItemKind(parsed.kind)) {
        const planned = await planCopyDirectoryDestruction({
          project: ctx.project,
          currentSource: contentSourceOrNull({
            entry: currentEntry,
            kind: parsed.kind,
            name: parsed.name,
            repo: ctx.dataRepo,
          }),
          selectedSource: contentSourceOrNull({
            entry: selectedEntry,
            kind: parsed.kind,
            name: parsed.name,
            repo: ctx.dataRepo,
          }),
          manifest: ctx.manifest,
          kind: parsed.kind,
          name: parsed.name,
          key: target.key,
          scope: target.scope,
          currentEntry,
          selectedEntry,
          reviewCommand,
          repairUnresolvableCurrent: true,
          memo: ctx.memo,
        });
        snapshotParts.push(...planned.snapshotParts);
        // An edit that this machine proposed lives on the proposal branch.
        // When the default branch moves, the edit was merged, changed in
        // review, or replaced, so the new version replaces it without a
        // question.
        const proposed =
          planned.changes.length > 0 &&
          entryIdentity(selectedEntry) !== entryIdentity(currentEntry) &&
          (
            await proposalFor({
              project: ctx.project,
              dataRepo: ctx.dataRepo,
              manifest: ctx.manifest,
              kind: parsed.kind,
              name: parsed.name,
              scope: target.scope,
            })
          )?.matchesLocal === true;
        if (proposed) {
          snapshotParts.push(`proposed:${target.scope}:${target.key}`);
        } else if (
          ctx.discardLocal !== true &&
          planned.changes.length > 0 &&
          planned.currentUnresolved !== true
        ) {
          holds.push(holdFor(target, currentEntry, outcome, planned.changes));
        } else {
          changes.push(...planned.changes);
        }
      } else if (
        isCopyTargetFileItemKind(parsed.kind) &&
        currentEntry.source === "data" &&
        selectedEntry.source === "data" &&
        ctx.dataRepo
      ) {
        const planned = await planSubagentDestruction({
          project: ctx.project,
          dataRepo: ctx.dataRepo,
          name: parsed.name,
          key: target.key,
          scope: target.scope,
          currentEntry,
          selectedEntry,
          reviewCommand,
          repairUnresolvableCurrent: true,
          memo: ctx.memo,
        });
        snapshotParts.push(...planned.snapshotParts);
        const proposed =
          planned.changes.length > 0 &&
          entryIdentity(selectedEntry) !== entryIdentity(currentEntry) &&
          (
            await proposalFor({
              project: ctx.project,
              dataRepo: ctx.dataRepo,
              manifest: ctx.manifest,
              kind: parsed.kind,
              name: parsed.name,
              scope: target.scope,
            })
          )?.matchesLocal === true;
        if (proposed) {
          snapshotParts.push(`proposed:${target.scope}:${target.key}`);
        } else if (
          ctx.discardLocal !== true &&
          planned.changes.length > 0 &&
          planned.currentUnresolved !== true
        ) {
          holds.push(holdFor(target, currentEntry, outcome, planned.changes));
        } else {
          changes.push(...planned.changes);
        }
      }
    } catch (error) {
      const failed = results.findIndex(
        (result) => result.key === target.key && result.scope === target.scope,
      );
      const errorResult: UpdateResult = {
        key: target.key,
        scope: target.scope,
        source: parsed.source,
        kind: parsed.kind,
        name: parsed.name,
        action: "error",
        ...itemErrorFields(error),
      };
      if (failed === -1) results.push(errorResult);
      else results[failed] = errorResult;
      snapshotParts.push(
        `update-plan-error:${target.scope}:${target.key}:${errorResult.error}`,
      );
    }
  }

  if (fragmentTargets.size > 0 && ctx.dataRepo) {
    const plans: FragmentOutputPlan[] = [];
    for (const target of [...fragmentTargets].sort()) {
      try {
        plans.push(
          await planFragmentOutput({
            memo: ctx.memo,
            project: ctx.project,
            dataRepo: ctx.dataRepo,
            manifest: ctx.manifest,
            oldLock: projectLock,
            nextLock: fragmentNextLock,
            target,
          }),
        );
      } catch (error) {
        results.push({
          key: fragmentTargetKey(target),
          source: "data",
          kind: fragmentKindForTarget(target),
          name: "(merged)",
          action: "error",
          ...itemErrorFields(error),
        });
      }
    }
    for (const result of await applyFragmentOutputPlans(plans, {
      dryRun: true,
    })) {
      if (result.action !== "already-current") {
        results.push(fragmentMergedUpdateResult(result));
      }
    }
    const contributionStates = new Map<
      FragmentTarget,
      Awaited<ReturnType<typeof fragmentContributionState>>
    >();
    const reviewCommands = new Map<FragmentTarget, string>();
    for (const target of fragmentTargets) {
      contributionStates.set(
        target,
        await fragmentContributionState(
          ctx.project,
          ctx.dataRepo,
          ctx.manifest,
          projectLock,
          target,
          ctx.memo,
        ),
      );
      const refs = [...(fragmentItems.get(target) ?? [])].sort();
      if (refs.length > 0) {
        reviewCommands.set(
          target,
          `capshelf status ${refs.join(" ")} --diff-view installed`,
        );
      }
    }
    const heldKeys = new Set<string>();
    for (const plan of plans) {
      const fragmentDestruction = planFragmentDestruction({
        project: ctx.project,
        plans: [plan],
        contributionStates,
        reviewCommands,
      });
      snapshotParts.push(...fragmentDestruction.snapshotParts);
      if (
        ctx.discardLocal === true ||
        fragmentDestruction.changes.length === 0
      ) {
        changes.push(...fragmentDestruction.changes);
        continue;
      }
      // Edits that this machine proposed, and that the default branch now
      // replaces, are not lost: they are on the proposal branches. While no
      // owner's pin moves, the pull request is still open, so the edit stays.
      const ownerMoved = (fragmentOwners.get(plan.target) ?? []).some(
        (owner) =>
          owner.outcome.fragment?.entry !== undefined &&
          entryIdentity(owner.outcome.fragment.entry) !==
            entryIdentity(owner.entry),
      );
      if (
        ownerMoved &&
        ctx.dataRepo !== undefined &&
        (await outputEditsProposed({
          project: ctx.project,
          dataRepo: ctx.dataRepo,
          manifest: ctx.manifest,
          lock: projectLock,
          target: plan.target,
        }))
      ) {
        snapshotParts.push(`proposed-output:${plan.target}`);
        continue;
      }
      // Items share this output file, so one edit holds all of them.
      for (const owner of fragmentOwners.get(plan.target) ?? []) {
        const key = pinKey(owner.target.scope, owner.target.key);
        if (heldKeys.has(key)) continue;
        heldKeys.add(key);
        holds.push(
          holdFor(
            owner.target,
            owner.entry,
            owner.outcome,
            fragmentDestruction.changes,
          ),
        );
      }
    }
  }

  return {
    results,
    destructivePlan: createDestructiveChangePlan(changes, snapshotParts),
    pins,
    holds,
  };
}

function lockEntrySnapshot(entry: LockEntry): string {
  const { appliedAt: _appliedAt, ...stable } = entry;
  return JSON.stringify(stable);
}

function itemReviewCommand(
  kind: string,
  name: string,
  scope: "project" | "local",
): string {
  return `capshelf status ${kind}/${name}${scope === "local" ? " --local" : ""} --diff-view installed`;
}

function updateRerunCommand(refs: string[], local: boolean): string {
  return `capshelf update${refs.length > 0 ? ` ${refs.join(" ")}` : ""}${local ? " --local" : ""} --discard-local`;
}

function printUpdateOutput(opts: {
  project: string;
  dataRepo: string | undefined;
  dryRun: boolean;
  results: UpdateResult[];
  destructivePlan: DestructiveChangePlan;
  json: boolean;
  dataSync?: UpdateDataSync | null;
}): void {
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          project: opts.project,
          dataRepo: opts.dataRepo,
          dryRun: opts.dryRun,
          items: opts.results.map(withoutExitCode),
          destructiveChanges: opts.destructivePlan.changes,
          ...(opts.dataSync && { dataSync: opts.dataSync }),
        },
        null,
        2,
      ),
    );
    return;
  }
  printUpdateResults(opts.results);
  printKeptLocalHint(opts.results);
  if (opts.dryRun && opts.destructivePlan.changes.length > 0) {
    console.log(
      renderDestructiveChanges("Update", opts.destructivePlan.changes),
    );
  }
}

interface FragmentContribution {
  key: string;
  entry: LockEntryV4;
  targets: FragmentTarget[];
  lockChanged: boolean;
}

export interface TargetOutcome {
  result: UpdateResult;
  newEntry?: LockEntryV4;
  changed?: boolean;
  fragment?: FragmentContribution;
  approved?: ApprovedSource;
}

/**
 * Exported for tests, which check the write pass installs the pin and needs in
 * `ctx.approvedPins`, not a fresh read.
 */
export async function updateOneTarget(
  ctx: UpdateContext,
  target: ScopedTarget,
  entry: LockEntryV4,
): Promise<TargetOutcome> {
  const { scope, key } = target;
  const parsed = parseLockKey(key);
  const failed = (cause: unknown): TargetOutcome => ({
    result: {
      key,
      scope,
      source: parsed.source,
      kind: parsed.kind,
      name: parsed.name,
      action: "error",
      ...itemErrorFields(cause),
    },
  });
  if (
    installsAtSkillTarget(parsed.kind) &&
    ctx.externalSkillByName.has(parsed.name)
  ) {
    const message = skillsShConflictMessage(
      ctx.externalSkillByName.get(parsed.name)!,
    );
    if (ctx.explicit) {
      throw new PreconditionError(
        `not updating ${parsed.kind}/${parsed.name} — ${message}`,
      );
    }
    return {
      result: {
        key,
        source: parsed.source,
        kind: parsed.kind,
        name: parsed.name,
        action: "skipped-external",
        error: message,
      },
    };
  }
  // Outside the per-item `try` so an explicit `update <ref>` refuses with exit
  // 3 while a bare sweep records the failure and converges the rest.
  if (installsAtSkillTarget(parsed.kind)) {
    try {
      await assertSkillTargetFree(
        ctx.project,
        parsed.kind,
        parsed.name,
        {
          project: ctx.projectLock,
          local: ctx.localLock,
          remotes: ctx.remotes,
        },
        { key },
      );
    } catch (err) {
      if (ctx.explicit) throw err;
      return failed(err);
    }
  }
  // Outside the per-item `try` like the check above, so an explicit `update
  // plugins/<n>` whose new tree renames the plugin refuses with exit 3 before
  // any write. Consent and write share one pin: the approved one, else the
  // current tree.
  const approved = ctx.approvedPins?.get(pinKey(scope, key)) ?? null;
  const pin =
    entry.source === "data" &&
    entry.local !== true &&
    ctx.dataRepo !== undefined
      ? (approved?.pin ??
        (await pinCurrentSource(ctx.dataRepo, parsed.kind, parsed.name, {
          memo: ctx.memo,
          head: ctx.dataHead,
        }).catch(() => null)))
      : null;
  let newRuns: PluginRuns | null = null;
  if (
    installsAtSkillTarget(parsed.kind) &&
    entry.source === "data" &&
    entry.local !== true &&
    ctx.dataRepo !== undefined &&
    pin !== null
  ) {
    try {
      newRuns = await shelfPluginNewRuns(
        ctx.dataRepo,
        parsed.kind,
        parsed.name,
        entry,
        ctx.memo,
        { project: ctx.project, scope },
        pin,
      );
    } catch (err) {
      if (ctx.explicit) throw err;
      return failed(err);
    }
  }
  try {
    const outcome =
      entry.source === "data"
        ? await updateDataTarget(
            ctx,
            scope,
            key,
            parsed,
            entry,
            pin,
            approved?.needs ?? null,
          )
        : await updateSystemTarget(ctx, scope, key, parsed, entry);
    if (ctx.dryRun && newRuns !== null && runsHaveEntries(newRuns)) {
      outcome.result.newRuns = newRuns;
    }
    return outcome;
  } catch (err) {
    return failed(err);
  }
}

/**
 * Only an added runs entry asks; a script that changes behind an unchanged hook
 * line is not detected.
 */
async function shelfPluginNewRuns(
  dataRepo: string,
  kind: SkillTargetKind,
  name: string,
  entry: DataLockEntryV4,
  memo: GitReadMemo,
  installed: InstalledItem,
  next: PinnedSource,
): Promise<PluginRuns | null> {
  return (
    (
      await shelfPluginPinMove(
        dataRepo,
        kind,
        name,
        entry,
        memo,
        installed,
        next,
      )
    )?.newRuns ?? null
  );
}

interface InstalledItem {
  project: string;
  scope: "project" | "local";
}

/** Returns the new pin too, so the merge pins the tree the user approved. */
async function shelfPluginPinMove(
  dataRepo: string,
  kind: SkillTargetKind,
  name: string,
  entry: DataLockEntryV4,
  memo: GitReadMemo,
  installed?: InstalledItem,
  given?: PinnedSource,
): Promise<{ pin: PinnedSource; newRuns: PluginRuns } | null> {
  const next =
    given ??
    (await pinCurrentSource(dataRepo, kind, name, {
      memo,
    }).catch(() => null));
  if (next === null) return null;
  if (
    next.sourcePinDigest === entryIdentity(entry) &&
    next.sourceCommit === entry.sourceCommit
  ) {
    return null;
  }
  // An unreadable old pin compares against an empty tree, so every new entry
  // counts as new and the update asks for consent.
  const previous = await itemTreeEntriesAtCommit(
    gitTreeSource({
      repo: dataRepo,
      kind,
      name,
      commit: entry.sourceCommit,
    }),
    kind,
    memo,
  ).catch(() => []);
  // Update keeps ignored local files beside the new pinned files, and a kept
  // local manifest can arm a hook the new tree adds.
  const extras =
    installed === undefined
      ? []
      : (
          await installedPreservedEntries({
            project: installed.project,
            kind,
            name,
            scope: installed.scope,
            managedPaths: new Set([
              ...previous.map((item) => item.path),
              ...next.entries.map((item) => item.path),
            ]),
          })
        ).map(pluginExtraFile);
  if (kind === "plugins") {
    const change = await pluginChange(
      dataRepo,
      name,
      previous,
      next.entries,
      extras,
    );
    return { pin: next, newRuns: change.newRuns };
  }
  const newRuns = await itemPluginNewRuns(
    dataRepo,
    kind,
    previous,
    next.entries,
    extras,
  );
  return newRuns === null ? null : { pin: next, newRuns };
}

function pinMovePoints(result: UpdateResult): PluginConsentPoint[] {
  return result.source === "data" && result.newRuns !== undefined
    ? [
        {
          kind: "pin-move",
          ref: `${result.kind}/${result.name}`,
          runs: result.newRuns,
        },
      ]
    : [];
}

async function updateDataTarget(
  ctx: UpdateContext,
  scope: "project" | "local",
  key: string,
  parsed: ReturnType<typeof parseLockKey>,
  entry: DataLockEntryV4,
  givenPin: PinnedSource | null,
  givenNeeds: ApprovedSource["needs"] | null,
): Promise<TargetOutcome> {
  if (scope === "local") {
    assertLocalScopeSupported(parsed.kind, parsed.name, "update --local");
  }
  if (entry.local === true) {
    const runtimeWarnings = runtimeWarningsForItem(
      ctx.project,
      parsed.kind,
      parsed.name,
    );
    return {
      result: {
        key,
        scope,
        source: parsed.source,
        kind: parsed.kind,
        name: parsed.name,
        action: "kept-local",
        sha: entryIdentity(entry),
        sourceCommit: entry.sourceCommit,
        ...(entry.localReason !== undefined && {
          localReason: entry.localReason,
        }),
        ...(runtimeWarnings.length > 0 && { runtimeWarnings }),
      },
    };
  }
  if (!ctx.dataRepo) throw new Error("data repo is required");
  const item = await findMasterItemByRef(ctx.dataRepo, {
    kind: parsed.kind,
    name: parsed.name,
  });
  if (!item) {
    throw new Error(`missing upstream item: ${parsed.kind}/${parsed.name}`);
  }
  if (
    !isCopyDirectoryItemKind(parsed.kind) &&
    !isCopyTargetFileItemKind(parsed.kind) &&
    !isFragmentItemKind(parsed.kind)
  ) {
    throw new Error(`no update strategy for ${parsed.kind}/${parsed.name}`);
  }

  // Pin comes from the committed tree only, so checkout filters or index bits
  // cannot change the recorded value.
  const pin =
    givenPin ??
    (await pinCurrentSource(ctx.dataRepo, parsed.kind, parsed.name, {
      memo: ctx.memo,
      head: ctx.dataHead,
    }));
  const sha = pin.sourcePinDigest;
  const sourceCommit = pin.sourceCommit;
  if (isCopyDirectoryItemKind(parsed.kind)) {
    await assertNoDestinationCollisions(
      `${parsed.kind}/${parsed.name}`,
      installedPath(ctx.project, parsed.kind, parsed.name),
      pin.entries.map((treeEntry) => treeEntry.path),
    );
  }
  const currentSnapshot =
    givenNeeds ??
    (await captureCommittedItemNeeds(ctx.dataRepo, item, {
      head: ctx.dataHead,
      memo: ctx.memo,
    }));
  const lockedNeeds = entry.needs ?? null;
  const needsWouldChange =
    lockedNeeds === null || !needsEqual(lockedNeeds, currentSnapshot.needs);
  const snapshot = needsWouldChange
    ? currentSnapshot
    : {
        needs: entry.needs ?? currentSnapshot.needs,
        needsSourceCommit:
          entry.needsSourceCommit ?? currentSnapshot.needsSourceCommit,
      };
  const contentWouldChange =
    sha !== entry.sourcePinDigest || sourceCommit !== entry.sourceCommit;
  const lockWouldChange =
    contentWouldChange || needsWouldChange || entry.needsSourceCommit === null;
  const newEntry = refreshDataLockEntry(entry, {
    pin,
    ...snapshot,
    ...(!lockWouldChange && { appliedAt: entry.appliedAt }),
  });
  const changedAction: UpdateAction | undefined = lockWouldChange
    ? ctx.dryRun
      ? "would-update"
      : "updated"
    : undefined;

  if (isFragmentItemKind(parsed.kind)) {
    if (scope === "local") {
      throw new PreconditionError(
        `--local is not supported for ${parsed.kind} fragments`,
      );
    }
    // With the previous pin unreadable, a fragment's old contribution to shared
    // output can't be told from project-local values, so the item is refused
    // rather than risk discarding config or leaving dead state.
    const targets = await touchedFragmentTargetsForItem(
      ctx.dataRepo,
      parsed.kind,
      parsed.name,
      entry,
      ctx.manifest,
      ctx.memo,
    ).catch(async (cause: unknown) => {
      if (await commitExists(ctx.dataRepo!, entry.sourceCommit)) {
        throw new PreconditionError(
          `${cause instanceof Error ? cause.message : String(cause)}\n  repair the source or restore its Git objects, then retry`,
          { cause },
        );
      }
      throw new PreconditionError(
        `not updating ${parsed.kind}/${parsed.name} — its locked source commit ${entry.sourceCommit} cannot be resolved, and a fragment's contribution cannot be recovered from the merged output\n` +
          `  ${cause instanceof Error ? cause.message : String(cause)}\n` +
          "  remove and re-add the item instead:\n" +
          `    ${PRODUCT_NAME} rm ${parsed.kind}/${parsed.name}\n` +
          `    ${PRODUCT_NAME} add ${parsed.kind}/${parsed.name}`,
      );
    });
    return {
      result: {
        key,
        scope,
        source: parsed.source,
        kind: parsed.kind,
        name: parsed.name,
        action: changedAction ?? "already-current",
        sha,
        lockedSha: entryIdentity(entry),
        plannedSha: sha,
        sourceCommit,
        ...(ctx.dryRun && { dryRun: true as const }),
      },
      fragment: { key, entry: newEntry, targets, lockChanged: lockWouldChange },
      approved: { pin, needs: currentSnapshot },
    };
  }

  const installedSha = needsWouldChange
    ? parsed.kind === "subagents"
      ? await installedSubagentShaAtPin(
          ctx.project,
          ctx.dataRepo,
          parsed.name,
          entry.sourceCommit,
          ctx.memo,
        )
      : await shaOfInstalled(ctx.project, parsed.kind, parsed.name)
    : null;
  const skipMaterialize =
    needsWouldChange && !contentWouldChange && installedSha === entry.sha;
  const materialized = skipMaterialize
    ? {
        action: "already-current" as const,
        currentSha: installedSha,
        runtimeWarnings: runtimeWarningsForItem(
          ctx.project,
          parsed.kind,
          parsed.name,
        ),
      }
    : parsed.kind === "subagents"
      ? await (async () => {
          const dataRepo = ctx.dataRepo;
          if (!dataRepo) throw new Error("data repo is required");
          const before = await installedSubagentShaAtPin(
            ctx.project,
            dataRepo,
            parsed.name,
            entry.sourceCommit,
            ctx.memo,
          );
          const applied = await materializeSubagent({
            project: ctx.project,
            dataRepo,
            name: parsed.name,
            entry: newEntry,
            previousEntry: entry,
            dryRun: ctx.dryRun,
            memo: ctx.memo,
          });
          for (const warning of applied.warnings) {
            console.error(`⚠ ${warning}`);
          }
          return {
            action: ctx.dryRun
              ? applied.changed
                ? ("would-reconcile" as const)
                : ("already-current" as const)
              : applied.changed
                ? ("reconciled" as const)
                : ("already-current" as const),
            currentSha: before,
          };
        })()
      : await materializeLockEntry({
          project: ctx.project,
          source: contentSourceFor({
            entry: newEntry,
            kind: parsed.kind,
            name: parsed.name,
            repo: ctx.dataRepo,
          }),
          manifest: ctx.manifest,
          kind: parsed.kind,
          name: parsed.name,
          key,
          entry: newEntry,
          previous: {
            entry,
            source: contentSourceFor({
              entry,
              kind: parsed.kind,
              name: parsed.name,
              repo: ctx.dataRepo,
            }),
          },
          scope,
          dryRun: ctx.dryRun,
          memo: ctx.memo,
        });
  const runtimeWarnings = runtimeWarningsForItem(
    ctx.project,
    parsed.kind,
    parsed.name,
  );
  return {
    result: {
      key,
      scope,
      source: parsed.source,
      kind: parsed.kind,
      name: parsed.name,
      action: changedAction ?? materialized.action,
      sha,
      currentSha: materialized.currentSha,
      lockedSha: entryIdentity(entry),
      plannedSha: sha,
      sourceCommit,
      runtimeWarnings,
      ...(ctx.dryRun && { dryRun: true as const }),
    },
    newEntry,
    changed: lockWouldChange,
    approved: { pin, needs: currentSnapshot },
  };
}

/**
 * An unresolvable previous commit leaves installed state unclassifiable; report
 * a missing current value rather than refusing the update.
 */
async function installedSubagentShaAtPin(
  project: string,
  dataRepo: string,
  name: string,
  commit: string,
  memo: GitReadMemo,
): Promise<string | null> {
  return await shaOfInstalledSubagent(
    project,
    dataRepo,
    name,
    commit,
    memo,
  ).catch(() => null);
}

async function updateSystemTarget(
  ctx: UpdateContext,
  scope: "project" | "local",
  key: string,
  parsed: ReturnType<typeof parseLockKey>,
  entry: SystemLockEntry,
): Promise<TargetOutcome> {
  const item = findSystemItem(parsed.name);
  if (!item || item.kind !== parsed.kind) {
    throw new Error(
      `system item no longer bundled: ${parsed.kind}/${parsed.name}`,
    );
  }
  const sha = await shaOfSystemItem(item);
  // A teammate with an older binary must not undo the skill that a newer one
  // committed. Only a named item with --yes restores it on purpose.
  if (
    systemPinAge(entry, sha) === "newer" &&
    !(ctx.explicit && ctx.yes === true)
  ) {
    throw new PreconditionError(
      `not replacing ${parsed.kind}/${parsed.name} with an older version: ${upgradeAdvice(entry.cliVersion)}`,
      {
        hint: `to restore the older version on purpose: ${PRODUCT_NAME} update ${parsed.kind}/${parsed.name} --yes`,
      },
    );
  }
  const newEntry = systemLockEntryFor(sha, entry);
  const lockWouldChange = newEntry !== entry;
  const materialized = await materializeLockEntry({
    project: ctx.project,
    source: contentSourceFor({
      entry: newEntry,
      kind: parsed.kind,
      name: parsed.name,
    }),
    kind: parsed.kind,
    name: parsed.name,
    key,
    manifest: ctx.manifest,
    entry: newEntry,
    previous: {
      entry,
      source: contentSourceFor({
        entry,
        kind: parsed.kind,
        name: parsed.name,
      }),
    },
    scope,
    dryRun: ctx.dryRun,
  });
  return {
    result: {
      key,
      scope,
      source: parsed.source,
      kind: parsed.kind,
      name: parsed.name,
      action: lockWouldChange
        ? ctx.dryRun
          ? "would-update"
          : "updated"
        : materialized.action,
      sha,
      currentSha: materialized.currentSha,
      lockedSha: entryIdentity(entry),
      plannedSha: sha,
      cliVersion: newEntry.cliVersion,
      runtimeWarnings: materialized.runtimeWarnings,
      ...(ctx.dryRun && { dryRun: true as const }),
    },
    newEntry,
    changed: lockWouldChange,
  };
}

function printUpdateResults(results: UpdateResult[]): void {
  if (results.length === 0) {
    console.log("(no items tracked)");
    return;
  }
  for (const r of results) {
    const id = `${r.scope ? `${r.scope}/` : ""}${r.source}/${r.kind}/${r.name}`;
    if (r.action === "error") {
      console.log(`✗ ${id} error`);
      console.log(`  ${r.error}`);
      if (r.hint) console.log(`  ${r.hint.replaceAll("\n", "\n  ")}`);
    } else if (r.action === "skipped-external") {
      console.log(`• ${id} skipped`);
      console.log(`  ${r.error}`);
    } else if (r.action === "kept-edits") {
      printKeptEdits(id, r);
    } else if (r.action === "held") {
      printHeld(id, r);
    } else if (r.action === "would-update") {
      console.log(`• ${id} would update`);
      printUpdateDetails(r);
    } else if (r.action === "would-reconcile") {
      console.log(`• ${id} would reconcile`);
      printUpdateDetails(r);
    } else if (r.action === "skipped") {
      // Use `•` not `✓`: a bare sweep leaves remote pins alone, and a check
      // mark would read as done.
      console.log(`• ${id} skipped`);
      printUpdateDetails(r);
    } else if (r.action === "merged" || r.action === "would-merge") {
      console.log(
        `${r.action === "merged" ? "✓" : "•"} ${id} ${
          r.action === "merged"
            ? "merged upstream into installed copy"
            : "would merge upstream into installed copy"
        }`,
      );
      console.log(`  base: ${r.mergeBase}`);
      console.log(`  upstream pin: ${r.mergedUpstreamCommit}`);
      console.log(`  installed result: ${r.mergeResultSha}`);
      const scopeFlag =
        r.source !== "remote" && r.scope === "local" ? " --local" : "";
      console.log(
        `  review: ${PRODUCT_NAME} status ${r.kind}/${r.name}${scopeFlag} --diff-view installed`,
      );
      if (r.source !== "remote") {
        console.log(
          `  publish: ${PRODUCT_NAME} promote ${r.kind}/${r.name}${scopeFlag} -m "..."`,
        );
      }
      printRuntimeWarnings(r.runtimeWarnings);
    } else {
      console.log(`✓ ${id} ${r.action}`);
      if (r.action === "kept-local" && r.localReason) {
        console.log(`  ${r.localReason}`);
      }
      printUpdateDetails(r);
    }
  }
}

function fileCount(count: number | undefined): string {
  return `${count ?? 0} ${count === 1 ? "file" : "files"}`;
}

function printKeptEdits(id: string, r: UpdateResult): void {
  const ref = `${r.kind}/${r.name}`;
  const scopeFlag = r.scope === "local" ? " --local" : "";
  console.log(
    `= ${id} up to date, your edits are kept (${fileCount(r.editedFiles)})`,
  );
  printLocalDifferences(r, "  ");
  console.log(
    `  review:   ${PRODUCT_NAME} status ${ref}${scopeFlag} --diff-view installed`,
  );
  if (r.source === "data") {
    console.log(
      `  share:    ${PRODUCT_NAME} promote ${ref}${scopeFlag} -m "..."`,
    );
  }
  console.log(
    `  discard:  ${PRODUCT_NAME} update ${ref}${scopeFlag} --discard-local`,
  );
}

function printLocalDifferences(r: UpdateResult, indent: string): void {
  for (const { path, detail } of r.localDifferences ?? []) {
    console.log(`${indent}${sanitizeDisplayText(path)}: ${detail}`);
  }
}

const HELD_MESSAGES: Record<HeldReason, string> = {
  "merge-available": "would ask to merge the new version with your edits",
  "merge-needs-terminal": "not updated, a merge needs your answer",
  "merge-explicit": "not updated, your edits need a choice",
  "merge-conflict":
    "not updated, your edits and the new version change the same lines",
  "merge-unsupported": "not updated, this item cannot merge your edits",
  "merge-declined": "not updated, you declined the merge",
};

function printHeld(id: string, r: UpdateResult): void {
  const ref = `${r.kind}/${r.name}`;
  const scopeFlag = r.scope === "local" ? " --local" : "";
  console.log(`! ${id} ${HELD_MESSAGES[r.heldReason ?? "merge-unsupported"]}`);
  for (const path of r.conflicts ?? []) console.log(`    conflict: ${path}`);
  printLocalDifferences(r, "    ");
  if (r.hint) console.log(`    ${r.hint.replaceAll("\n", "\n    ")}`);
  console.log("    your files did not change");
  if (
    r.heldReason === "merge-needs-terminal" ||
    r.heldReason === "merge-explicit"
  ) {
    console.log(
      `    merge your edits: ${PRODUCT_NAME} update ${ref}${scopeFlag} --merge`,
    );
  }
  console.log(
    `    use the new version and lose your edits: ${PRODUCT_NAME} update ${ref}${scopeFlag} --discard-local`,
  );
}

/**
 * Print once per run: one command clears the marker, and repeating it per
 * marked item is noise.
 */
function printKeptLocalHint(results: UpdateResult[]): void {
  const first = results.find((result) => result.action === "kept-local");
  if (!first) return;
  console.log(
    `  clear a keep-local marker to have it reconciled again: ${PRODUCT_NAME} keep-local ${first.kind}/${first.name}${
      first.scope === "local" ? " --local" : ""
    } --unset`,
  );
}

function printUpdateDetails(r: UpdateResult): void {
  if (r.currentSha !== undefined) {
    console.log(`  current: ${shortIdentity(r.currentSha)}`);
  }
  if (r.lockedSha) console.log(`  locked: ${shortIdentity(r.lockedSha)}`);
  if (r.plannedSha) console.log(`  planned: ${shortIdentity(r.plannedSha)}`);
  if (r.sourceCommit) console.log(`  source commit: ${r.sourceCommit}`);
  if (r.cliVersion) console.log(`  cli version: ${r.cliVersion}`);
  if (r.newRuns !== undefined) {
    for (const line of newPluginRunsField("would ask", r.newRuns)) {
      console.log(line);
    }
  }
  printRuntimeWarnings(r.runtimeWarnings);
}

function fragmentMergedUpdateResult(result: FragmentApplyResult): UpdateResult {
  const kind = fragmentKindForTarget(result.target);
  return {
    key: result.key,
    source: "data",
    kind,
    name: "(merged)",
    action: result.action,
    currentSha: result.currentSha,
    plannedSha: result.plannedSha,
    ...(result.dryRun && { dryRun: true as const }),
  };
}
