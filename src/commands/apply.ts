import type { Command } from "commander";
import { GitReadMemo } from "../git-read-memo";
import { prefetchItemBlobs } from "../pin";
import {
  loadProjectContext,
  prepareOwnedDataRepo,
  resolveProjectDataRepo,
} from "../command-context";
import {
  assertDestructivePlanUnchanged,
  confirmDestructiveChanges,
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
import {
  findSystemItem,
  shaOfSystemItem,
  systemLockEntryFor,
} from "../bundled";
import { parseLockKey, shaOfInstalled } from "../installed";
import { contentSourceFor } from "../item-source";
import type { GitTreeSource } from "../item-source";
import { PRODUCT_NAME } from "../identity";
import { dataKey, entryIdentity } from "../lock";
import type { Lock } from "../lock";
import type { Manifest } from "../manifest";
import { systemPinAge } from "../system-pin-age";
import { assertNoScopeCollisions } from "../status-core";
import {
  itemErrorFields,
  itemErrorsExitCode,
  PreconditionError,
  ResultExitError,
  withoutExitCode,
} from "../errors";
import { parseItemRef } from "../item-ref";
import {
  assertRefNotSplitAcrossPopulations,
  pinnedDataItems,
  resolveTrackedTarget,
} from "../targets";
import type { ScopedTarget } from "../targets";
import {
  assertFragmentEntryMatchesLock,
  materializeLockEntry,
} from "../materialize";
import { remoteCacheState } from "../remote-cache";
import { remoteTreeSource } from "../remote-discovery";
import {
  coldCacheRefusal,
  reconcileRemoteItem,
  remoteEntryAsDataEntry,
} from "../remote-item";
import {
  loadRemotesLock,
  parseRemoteKey,
  remoteKeysForNamedRef,
} from "../remotes-lock";
import type {
  RemoteItemKind,
  RemoteLockEntry,
  RemotesLock,
} from "../remotes-lock";
import type { MaterializeResult } from "../materialize";
import {
  findSkillsShSkill,
  listSkillsShSkills,
  skillsShConflictMessage,
} from "../external";
import { printRuntimeWarnings } from "../runtime-warnings";
import { assertLocalScopeSupported } from "../local-config";
import {
  installsAtSkillTarget,
  isCopyDirectoryItemKind,
  isFragmentKindName,
  isMaterializedItemKind,
} from "../master";
import { assertSkillTargetFree } from "../skill-target";
import { materializeSubagent, shaOfInstalledSubagent } from "../subagents";
import {
  applyFragmentOutputPlans,
  fragmentContributionState,
  fragmentKindForTarget,
  fragmentTargetKey,
  lockedFragmentTargetsForItem,
  isFragmentKind,
  planFragmentOutput,
  type FragmentOutputPlan,
  type FragmentApplyResult,
  type FragmentTarget,
} from "../fragments";

interface ApplyOptions {
  offline?: boolean;
  json?: boolean;
  dryRun?: boolean;
  local?: boolean;
  yes?: boolean;
}

interface ApplyError {
  scope: "project" | "local";
  key: string;
  source: string;
  kind: string;
  name: string;
  action: "error";
  error: string;
  hint?: string;
  exitCode?: number;
}

interface ApplyExternalSkip {
  scope: "project" | "local";
  key: string;
  source: string;
  kind: string;
  name: string;
  action: "skipped-external";
  message: string;
}

/** Separate variant because a remote row is not an `ItemSource`. */
interface ApplyRemoteResult {
  scope: "local";
  key: string;
  source: "remote";
  kind: RemoteItemKind;
  name: string;
  action: MaterializeResult["action"];
  path: string;
  sha: string | null;
  currentSha?: string | null;
  plannedSha?: string | null;
}

type ApplyResult =
  | MaterializeResult
  | ApplyError
  | ApplyExternalSkip
  | ApplyRemoteResult;

interface ApplyPreflightInput {
  memo: GitReadMemo;
  project: string;
  manifest: Manifest;
  projectLock: Lock;
  localLock: Lock;
  dataRepo: string | undefined;
  targets: ScopedTarget[];
  remoteTargets: RemoteApplyTarget[];
  remotes: RemotesLock;
  externalSkillNames: Set<string>;
  explicit: boolean;
}

interface RemoteApplyTarget {
  kind: RemoteItemKind;
  name: string;
  key: string;
}

interface ApplyPreflight {
  results: ApplyResult[];
  destructivePlan: DestructiveChangePlan;
}

export function registerApply(program: Command): void {
  program
    .command("apply [item]")
    .description(
      "converge installed files to match the manifest and lock after reviewing local changes",
    )
    .option("--dry-run", "preview planned changes without writing files")
    .option(
      "--offline",
      "do not clone or fetch the data repo, even when a pinned commit is missing",
    )
    .option("--local", "apply only local project items")
    .option("--yes", "authorize destructive changes found by preflight")
    .option("--json", "output JSON")
    .action(
      async (itemRef: string | undefined, opts: ApplyOptions, cmd: Command) => {
        if (itemRef && opts.local) {
          const ref = parseItemRef(itemRef);
          if (ref.kind) {
            assertLocalScopeSupported(ref.kind, ref.name, "apply --local");
          }
        }
        const { project, manifest, projectLock, localLock } =
          await loadProjectContext({ cmd });
        assertNoScopeCollisions(projectLock, localLock, "applying");
        const remotes = await loadRemotesLock(project);
        // Resolve remote rows before the shared resolver, which would throw
        // `not tracked in this project` for them; they are local scope, so a
        // bare run and `--local` both include them.
        const remoteTargets: RemoteApplyTarget[] = (
          itemRef === undefined
            ? Object.keys(remotes.items)
            : remoteKeysForNamedRef(remotes, parseItemRef(itemRef))
        ).map((key) => {
          const parsed = parseRemoteKey(key);
          return { key, kind: parsed.kind, name: parsed.name };
        });

        if (itemRef) {
          assertRefNotSplitAcrossPopulations(
            projectLock,
            localLock,
            parseItemRef(itemRef),
            remoteTargets.map((target) => target.key),
            { local: opts.local },
          );
        }

        let targets: ScopedTarget[];
        if (itemRef && remoteTargets.length > 0) {
          targets = [];
        } else if (itemRef) {
          targets = [
            await resolveTrackedTarget(
              project,
              projectLock,
              localLock,
              itemRef,
              { local: opts.local, verb: "applying" },
            ),
          ];
        } else {
          targets = [
            ...(!opts.local
              ? Object.keys(projectLock.items).map((key) => ({
                  scope: "project" as const,
                  key,
                }))
              : []),
            ...Object.keys(localLock.items).map((key) => ({
              scope: "local" as const,
              key,
            })),
          ];
        }

        const needsDataRepo = targets.some(
          (target) => parseLockKey(target.key).source === "data",
        );
        if (needsDataRepo) {
          await prepareOwnedDataRepo({
            project,
            manifest,
            cmd,
            locks: [projectLock, localLock],
            offline: opts.offline === true || opts.dryRun === true,
          });
        }
        const dataRepo = needsDataRepo
          ? await resolveProjectDataRepo(project, manifest, cmd, {
              // Offline and dry runs report a missing clone instead.
              clone: opts.offline !== true && opts.dryRun !== true,
            })
          : undefined;

        const memo = new GitReadMemo();
        const externalSkills = await listSkillsShSkills(project);
        const externalSkillNames = new Set(externalSkills.map((s) => s.name));
        const preflight = await planApplyPreflight({
          memo,
          project,
          manifest,
          projectLock,
          localLock,
          dataRepo,
          targets,
          remoteTargets,
          remotes,
          externalSkillNames,
          explicit: itemRef !== undefined,
        });
        if (opts.dryRun) {
          printApplyOutput({
            project,
            dataRepo,
            dryRun: true,
            results: preflight.results,
            destructivePlan: preflight.destructivePlan,
            json: opts.json === true,
          });
          if (preflight.results.some((result) => result.action === "error")) {
            throw new ResultExitError(itemErrorsExitCode(preflight.results));
          }
          return;
        }
        // Only fragment targets are all-or-nothing, since they share output
        // files and a partial write diverges the runtime from the lock; copy
        // items are independent.
        const fragmentPreflightFailed = preflight.results.some(
          (result) =>
            result.action === "error" && isFragmentKindName(result.kind),
        );
        if (fragmentPreflightFailed) {
          printApplyOutput({
            project,
            dataRepo,
            dryRun: false,
            // Show only the errors: nothing ran, so `would reconcile` previews
            // would misreport outcomes.
            results: preflight.results.filter(
              (result) => result.action === "error",
            ),
            destructivePlan: preflight.destructivePlan,
            json: opts.json === true,
          });
          if (!opts.json) {
            console.log(
              "  no changes were written; fragment outputs are reconciled together",
            );
          }
          throw new ResultExitError(itemErrorsExitCode(preflight.results));
        }
        if (
          !(await confirmDestructiveChanges(preflight.destructivePlan, {
            operation: "Apply",
            json: opts.json === true,
            yes: opts.yes === true,
            dryRun: false,
            rerunCommand: applyRerunCommand(itemRef, opts.local === true),
          }))
        ) {
          return;
        }
        const revalidated = await planApplyPreflight({
          memo,
          project,
          manifest,
          projectLock,
          localLock,
          dataRepo,
          targets,
          remoteTargets,
          remotes,
          externalSkillNames,
          explicit: itemRef !== undefined,
        });
        assertDestructivePlanUnchanged(
          preflight.destructivePlan,
          revalidated.destructivePlan,
        );

        const results: ApplyResult[] = [];
        const fragmentTargets = new Set<FragmentTarget>();
        for (const target of targets) {
          const { scope, key } = target;
          const lock = scope === "local" ? localLock : projectLock;
          const parsed = parseLockKey(key);
          if (scope === "local") {
            assertLocalScopeSupported(
              parsed.kind,
              parsed.name,
              "apply --local",
            );
          }
          if (
            installsAtSkillTarget(parsed.kind) &&
            externalSkillNames.has(parsed.name)
          ) {
            const external = await findSkillsShSkill(project, parsed.name);
            const message = external
              ? skillsShConflictMessage(external)
              : "managed by skills.sh";
            if (itemRef) {
              throw new PreconditionError(
                `not applying ${parsed.kind}/${parsed.name} — ${message}`,
              );
            }
            results.push({
              scope,
              key,
              source: parsed.source,
              kind: parsed.kind,
              name: parsed.name,
              action: "skipped-external",
              message,
            });
            continue;
          }
          if (isFragmentKind(parsed.kind)) {
            try {
              if (!dataRepo) throw new Error("data repo is required");
              const entry = lock.items[key]!;
              if (entry.source !== "data") {
                throw new Error(`expected data lock entry for ${key}`);
              }
              await assertFragmentEntryMatchesLock({
                dataRepo,
                manifest,
                kind: parsed.kind,
                name: parsed.name,
                entry,
                memo,
              });
              for (const outputTarget of await lockedFragmentTargetsForItem(
                dataRepo,
                parsed.kind,
                parsed.name,
                entry,
                manifest,
                memo,
              )) {
                fragmentTargets.add(outputTarget);
              }
            } catch (err) {
              results.push({
                scope,
                key,
                source: parsed.source,
                kind: parsed.kind,
                name: parsed.name,
                action: "error",
                ...itemErrorFields(err),
              });
            }
            continue;
          }
          if (!isMaterializedItemKind(parsed.kind)) {
            throw new Error(
              `no apply strategy for ${parsed.kind}/${parsed.name}`,
            );
          }
          if (installsAtSkillTarget(parsed.kind)) {
            try {
              await assertSkillTargetFree(
                project,
                parsed.kind,
                parsed.name,
                { project: projectLock, local: localLock, remotes },
                { key },
              );
            } catch (err) {
              if (itemRef) throw err;
              results.push({
                scope,
                key,
                source: parsed.source,
                kind: parsed.kind,
                name: parsed.name,
                action: "error",
                ...itemErrorFields(err),
              });
              continue;
            }
          }
          try {
            if (parsed.kind === "subagents") {
              if (!dataRepo) throw new Error("data repo is required");
              const entry = lock.items[key]!;
              if (entry.source !== "data") {
                throw new Error(`expected data lock entry for ${key}`);
              }
              const applied = await materializeSubagent({
                project,
                dataRepo,
                name: parsed.name,
                entry,
                memo,
              });
              for (const warning of applied.warnings) {
                console.error(`⚠ ${warning}`);
              }
              results.push(
                addScope(scope, {
                  key,
                  source: parsed.source,
                  kind: parsed.kind,
                  name: parsed.name,
                  action: applied.changed ? "reconciled" : "already-current",
                  path: applied.paths.join(", "),
                  sha: entryIdentity(entry),
                }),
              );
              continue;
            }
            const entry = lock.items[key]!;
            results.push(
              addScope(
                scope,
                await materializeLockEntry({
                  project,
                  source: contentSourceFor({
                    entry,
                    kind: parsed.kind,
                    name: parsed.name,
                    repo: dataRepo,
                  }),
                  manifest,
                  kind: parsed.kind,
                  name: parsed.name,
                  key,
                  entry,
                  scope,
                  memo,
                }),
              ),
            );
          } catch (err) {
            results.push({
              scope,
              key,
              source: parsed.source,
              kind: parsed.kind,
              name: parsed.name,
              action: "error",
              ...itemErrorFields(err),
            });
          }
        }

        // A remote row converges to a pin the user already accepted, so no
        // re-consent; the destructive plan still gates local loss.
        for (const target of remoteTargets) {
          const entry = remotes.items[target.key]!;
          // skills.sh can claim the name after the pull, and reconciling anyway
          // would overwrite another tool's content.
          const external = externalSkillNames.has(target.name)
            ? await findSkillsShSkill(project, target.name)
            : null;
          if (external) {
            results.push({
              scope: "local",
              key: target.key,
              source: "remote",
              kind: target.kind,
              name: target.name,
              action: "skipped-external",
              message: skillsShConflictMessage(external),
            });
            continue;
          }
          try {
            await assertSkillTargetFree(
              project,
              target.kind,
              target.name,
              { project: projectLock, local: localLock, remotes },
              { key: target.key },
            );
          } catch (err) {
            if (itemRef) throw err;
            results.push({
              scope: "local",
              key: target.key,
              source: "remote",
              kind: target.kind,
              name: target.name,
              action: "error",
              ...itemErrorFields(err),
            });
            continue;
          }
          try {
            results.push(
              remoteApplyRow(
                target,
                entry,
                await reconcileRemoteItem({
                  project,
                  kind: target.kind,
                  name: target.name,
                  entry,
                }),
              ),
            );
          } catch (err) {
            results.push({
              scope: "local",
              key: target.key,
              source: "remote",
              kind: target.kind,
              name: target.name,
              action: "error",
              ...itemErrorFields(err),
            });
          }
        }

        const fragmentResults =
          fragmentTargets.size > 0
            ? await reconcileFragmentTargets({
                memo,
                project,
                dataRepo,
                manifest,
                projectLock,
                // Sorted, so the write order is the order preflight planned.
                targets: [...fragmentTargets].sort(),
              })
            : [];
        results.push(...fragmentResults);

        printApplyOutput({
          project,
          dataRepo,
          dryRun: false,
          results,
          destructivePlan: preflight.destructivePlan,
          json: opts.json === true,
        });
        if (
          !opts.json &&
          fragmentResults.some((result) => result.action === "error")
        ) {
          console.log(
            "  no fragment output changed; fragment outputs are reconciled together",
          );
        }

        if (results.some((r) => r.action === "error")) {
          throw new ResultExitError(itemErrorsExitCode(results));
        }
      },
    );
}

/**
 * Apply all fragment outputs in one `applyFragmentOutputPlans` call so a
 * failure rolls earlier writes back; the error is returned as a row so `--json`
 * keeps its `items` and exit 1.
 */
async function reconcileFragmentTargets(input: {
  memo: GitReadMemo;
  project: string;
  dataRepo: string | undefined;
  manifest: Manifest;
  projectLock: Lock;
  targets: FragmentTarget[];
}): Promise<ApplyResult[]> {
  const results: ApplyResult[] = [];
  const plans: FragmentOutputPlan[] = [];
  let planFailed = false;
  for (const target of input.targets) {
    try {
      if (!input.dataRepo) throw new Error("data repo is required");
      plans.push(
        await planFragmentOutput({
          memo: input.memo,
          project: input.project,
          dataRepo: input.dataRepo,
          manifest: input.manifest,
          oldLock: input.projectLock,
          nextLock: input.projectLock,
          target,
          verifyPins: true,
        }),
      );
    } catch (error) {
      planFailed = true;
      results.push(fragmentApplyError(target, error));
    }
  }
  // Stop the batch on an unplannable target: outputs reconcile together, so
  // writing the rest would leave the set half applied.
  if (planFailed) return results;

  // The preflight read can fail before any plan is in flight; report that under
  // the first target, as `update` does.
  let attempted: FragmentTarget | undefined;
  try {
    const applied = await applyFragmentOutputPlans(plans, {
      beforeWrite: async (plan) => {
        attempted = plan.target;
      },
    });
    for (const result of applied) {
      results.push(addScope("project", fragmentApplyResult(result)));
    }
  } catch (error) {
    // Every attempted write was rolled back, so no target reports an outcome:
    // a `reconciled` row for a plan that was undone would be false.
    results.push(fragmentApplyError(attempted ?? plans[0]!.target, error));
  }
  return results;
}

async function planApplyPreflight(
  input: ApplyPreflightInput,
): Promise<ApplyPreflight> {
  const results: ApplyResult[] = [];
  const changes: DestructiveChange[] = [];
  const snapshotParts: string[] = [];
  const fragmentTargets = new Set<FragmentTarget>();
  const fragmentItems = new Map<FragmentTarget, Set<string>>();

  if (input.dataRepo !== undefined) {
    await prefetchItemBlobs(
      input.dataRepo,
      pinnedDataItems(input.targets, input.projectLock, input.localLock),
      input.memo,
    );
  }

  for (const { scope, key } of input.targets) {
    const lock = scope === "local" ? input.localLock : input.projectLock;
    const parsed = parseLockKey(key);
    const entry = lock.items[key]!;
    snapshotParts.push(`apply-entry:${scope}:${key}:${JSON.stringify(entry)}`);
    if (scope === "local") {
      assertLocalScopeSupported(parsed.kind, parsed.name, "apply --local");
    }
    if (
      installsAtSkillTarget(parsed.kind) &&
      input.externalSkillNames.has(parsed.name)
    ) {
      const external = await findSkillsShSkill(input.project, parsed.name);
      const message = external
        ? skillsShConflictMessage(external)
        : "managed by skills.sh";
      if (input.explicit) {
        throw new PreconditionError(
          `not applying ${parsed.kind}/${parsed.name} — ${message}`,
        );
      }
      results.push({
        scope,
        key,
        source: parsed.source,
        kind: parsed.kind,
        name: parsed.name,
        action: "skipped-external",
        message,
      });
      continue;
    }
    if (isFragmentKind(parsed.kind)) {
      try {
        if (!input.dataRepo) throw new Error("data repo is required");
        if (entry.source !== "data") {
          throw new Error(`expected data lock entry for ${key}`);
        }
        await assertFragmentEntryMatchesLock({
          dataRepo: input.dataRepo,
          manifest: input.manifest,
          kind: parsed.kind,
          name: parsed.name,
          entry,
          memo: input.memo,
        });
        for (const target of await lockedFragmentTargetsForItem(
          input.dataRepo,
          parsed.kind,
          parsed.name,
          entry,
          input.manifest,
          input.memo,
        )) {
          fragmentTargets.add(target);
          const items = fragmentItems.get(target) ?? new Set<string>();
          items.add(`${parsed.kind}/${parsed.name}`);
          fragmentItems.set(target, items);
        }
      } catch (error) {
        results.push(applyError(scope, key, parsed, error));
      }
      continue;
    }
    if (!isMaterializedItemKind(parsed.kind)) {
      throw new Error(`no apply strategy for ${parsed.kind}/${parsed.name}`);
    }

    try {
      const reviewCommand = itemReviewCommand(parsed.kind, parsed.name, scope);
      if (parsed.kind === "subagents") {
        if (!input.dataRepo) throw new Error("data repo is required");
        if (entry.source !== "data") {
          throw new Error(`expected data lock entry for ${key}`);
        }
        const before = await shaOfInstalledSubagent(
          input.project,
          input.dataRepo,
          parsed.name,
          entry.sourceCommit,
          input.memo,
        );
        const applied = await materializeSubagent({
          project: input.project,
          dataRepo: input.dataRepo,
          name: parsed.name,
          entry,
          dryRun: true,
          memo: input.memo,
        });
        results.push(
          addScope(scope, {
            key,
            source: parsed.source,
            kind: parsed.kind,
            name: parsed.name,
            action: applied.changed
              ? ("would-reconcile" as const)
              : ("already-current" as const),
            path: applied.paths.join(", "),
            sha: before,
            currentSha: before,
            // Deliberately not `entryIdentity(entry)`: `currentSha` is a legacy
            // content hash, so a pin digest here would never match it, even for
            // `already-current`.
            plannedSha: entry.sha,
            dryRun: true,
          }),
        );
        const planned = await planSubagentDestruction({
          project: input.project,
          dataRepo: input.dataRepo,
          name: parsed.name,
          key,
          scope,
          currentEntry: entry,
          selectedEntry: entry,
          reviewCommand,
          memo: input.memo,
        });
        changes.push(...planned.changes);
        snapshotParts.push(...planned.snapshotParts);
        continue;
      }

      const source = contentSourceFor({
        entry,
        kind: parsed.kind,
        name: parsed.name,
        repo: input.dataRepo,
      });
      let selectedEntry: Lock["items"][string] = entry;
      const bundled =
        entry.source === "system" ? findSystemItem(parsed.name) : null;
      if (entry.source === "system" && bundled?.kind === parsed.kind) {
        const bundledSha = await shaOfSystemItem(bundled);
        if (systemPinAge(entry, bundledSha) === "older") {
          const installed = await shaOfInstalled(
            input.project,
            parsed.kind,
            parsed.name,
          );
          if (installed === null || installed === entry.sha) {
            selectedEntry = systemLockEntryFor(bundledSha, entry);
          }
        }
      }
      const selectedSource =
        selectedEntry === entry
          ? source
          : contentSourceFor({
              entry: selectedEntry,
              kind: parsed.kind,
              name: parsed.name,
            });
      const materialized = addScope(
        scope,
        await materializeLockEntry({
          project: input.project,
          source: selectedSource,
          manifest: input.manifest,
          kind: parsed.kind,
          name: parsed.name,
          key,
          entry: selectedEntry,
          previous: selectedEntry === entry ? undefined : { entry, source },
          scope,
          dryRun: true,
          memo: input.memo,
        }),
      );
      results.push(materialized);
      if (
        materialized.action !== "kept-local" &&
        isCopyDirectoryItemKind(parsed.kind)
      ) {
        const planned = await planCopyDirectoryDestruction({
          project: input.project,
          currentSource: source,
          selectedSource,
          manifest: input.manifest,
          kind: parsed.kind,
          name: parsed.name,
          key,
          scope,
          currentEntry: entry,
          selectedEntry,
          reviewCommand,
          memo: input.memo,
        });
        changes.push(...planned.changes);
        snapshotParts.push(...planned.snapshotParts);
      }
    } catch (error) {
      results.push(applyError(scope, key, parsed, error));
    }
  }

  const fragmentPlans: FragmentOutputPlan[] = [];
  if (fragmentTargets.size > 0 && input.dataRepo) {
    for (const target of [...fragmentTargets].sort()) {
      try {
        fragmentPlans.push(
          await planFragmentOutput({
            memo: input.memo,
            project: input.project,
            dataRepo: input.dataRepo,
            manifest: input.manifest,
            oldLock: input.projectLock,
            nextLock: input.projectLock,
            target,
            verifyPins: true,
          }),
        );
      } catch (error) {
        results.push(fragmentApplyError(target, error));
      }
    }
    for (const result of await applyFragmentOutputPlans(fragmentPlans, {
      dryRun: true,
    })) {
      results.push(addScope("project", fragmentApplyResult(result)));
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
          input.project,
          input.dataRepo,
          input.manifest,
          input.projectLock,
          target,
          input.memo,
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
    const planned = planFragmentDestruction({
      project: input.project,
      plans: fragmentPlans,
      contributionStates,
      reviewCommands,
    });
    changes.push(...planned.changes);
    snapshotParts.push(...planned.snapshotParts);
  }

  // Remote bytes live in the clone cache, so plan against a git-tree source at
  // the recorded subpath, not `skills/<name>`.
  for (const target of input.remoteTargets) {
    const entry = input.remotes.items[target.key]!;
    try {
      // Check before planning so another owner's content never enters the
      // destructive plan, and an explicit ref refuses before any prompt.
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
      const source = remoteApplySource(target.kind, target.name, entry);
      results.push(
        remoteApplyRow(
          target,
          entry,
          await materializeLockEntry({
            project: input.project,
            source,
            manifest: input.manifest,
            kind: target.kind,
            name: target.name,
            key: dataKey(target.kind, target.name),
            entry: remoteEntryAsDataEntry(entry),
            scope: "local",
            dryRun: true,
          }),
        ),
      );
      const planned = await planCopyDirectoryDestruction({
        project: input.project,
        currentSource: source,
        selectedSource: source,
        manifest: input.manifest,
        kind: target.kind,
        name: target.name,
        key: target.key,
        scope: "local",
        currentEntry: remoteEntryAsDataEntry(entry),
        selectedEntry: remoteEntryAsDataEntry(entry),
        reviewCommand: `${PRODUCT_NAME} status ${target.kind}/${target.name} --diff-view installed`,
      });
      changes.push(...planned.changes);
      snapshotParts.push(...planned.snapshotParts);
    } catch (error) {
      if (input.explicit) throw error;
      results.push({
        scope: "local",
        key: target.key,
        source: "remote",
        kind: target.kind,
        name: target.name,
        action: "error",
        ...itemErrorFields(error),
      });
    }
  }

  for (const result of results) {
    snapshotParts.push(`apply-result:${JSON.stringify(result)}`);
  }
  return {
    results,
    destructivePlan: createDestructiveChangePlan(changes, snapshotParts),
  };
}

function remoteApplySource(
  kind: RemoteItemKind,
  name: string,
  entry: RemoteLockEntry,
): GitTreeSource {
  const cache = remoteCacheState(entry.upstream);
  if (!cache.present) throw coldCacheRefusal(kind, name, entry);
  return remoteTreeSource(cache.path, entry.sourceCommit, entry.subpath);
}

function applyError(
  scope: "project" | "local",
  key: string,
  parsed: { source: string; kind: string; name: string },
  cause: unknown,
): ApplyError {
  return {
    scope,
    key,
    source: parsed.source,
    kind: parsed.kind,
    name: parsed.name,
    action: "error",
    ...itemErrorFields(cause),
  };
}

function fragmentApplyError(
  target: FragmentTarget,
  cause: unknown,
): ApplyError {
  return applyError(
    "project",
    fragmentTargetKey(target),
    {
      source: "data",
      kind: fragmentKindForTarget(target),
      name: "(merged)",
    },
    cause,
  );
}

function itemReviewCommand(
  kind: string,
  name: string,
  scope: "project" | "local",
): string {
  return `capshelf status ${kind}/${name}${scope === "local" ? " --local" : ""} --diff-view installed`;
}

function applyRerunCommand(
  itemRef: string | undefined,
  local: boolean,
): string {
  return `capshelf apply${itemRef ? ` ${itemRef}` : ""}${local ? " --local" : ""} --yes`;
}

function printApplyOutput(opts: {
  project: string;
  dataRepo: string | undefined;
  dryRun: boolean;
  results: ApplyResult[];
  destructivePlan: DestructiveChangePlan;
  json: boolean;
}): void {
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          project: opts.project,
          dataRepo: opts.dataRepo,
          dryRun: opts.dryRun,
          items: opts.results.map((item) =>
            item.action === "error" ? withoutExitCode(item) : item,
          ),
          destructiveChanges: opts.destructivePlan.changes,
        },
        null,
        2,
      ),
    );
    return;
  }
  printApplyResults(opts.results);
  // Say it once per run: one command clears the marker, so several marked items
  // shouldn't repeat it.
  const keptLocal = opts.results.filter(
    (result) => result.action === "kept-local",
  );
  if (keptLocal.length > 0) {
    const first = keptLocal[0]!;
    const scope = "scope" in first ? first.scope : "project";
    console.log(
      `  clear a keep-local marker to have it reconciled again: ${PRODUCT_NAME} keep-local ${first.kind}/${first.name}${
        scope === "local" ? " --local" : ""
      } --unset`,
    );
  }
  if (opts.dryRun && opts.destructivePlan.changes.length > 0) {
    console.log(
      renderDestructiveChanges("Apply", opts.destructivePlan.changes),
    );
  }
}

function remoteApplyRow(
  target: RemoteApplyTarget,
  entry: RemoteLockEntry,
  result: MaterializeResult,
): ApplyRemoteResult {
  return {
    scope: "local",
    key: target.key,
    source: "remote",
    kind: target.kind,
    name: target.name,
    action: result.action,
    path: result.path,
    sha: entry.sourcePinDigest,
    ...(result.currentSha !== undefined && { currentSha: result.currentSha }),
    ...(result.plannedSha !== undefined && { plannedSha: result.plannedSha }),
  };
}

function printApplyResults(results: ApplyResult[]): void {
  if (results.length === 0) {
    console.log("(no items tracked)");
    return;
  }
  for (const r of results) {
    const scope = "scope" in r ? r.scope : "project";
    const id = `${scope}/${r.source}/${r.kind}/${r.name}`;
    if (r.action === "error") {
      console.log(`✗ ${id} error`);
      console.log(`  ${r.error}`);
      if (r.hint) console.log(`  ${r.hint.replaceAll("\n", "\n  ")}`);
    } else if (r.action === "skipped-external") {
      console.log(`• ${id} skipped`);
      console.log(`  ${r.message}`);
    } else if (r.action === "kept-local") {
      console.log(`• ${id} kept local`);
      // A remote row is never kept-local: the marker is a shelf-lock field and
      // a remote entry has none.
      if ("message" in r && r.message) console.log(`  ${r.message}`);
    } else if (r.action === "would-reconcile") {
      console.log(`• ${id} would reconcile`);
      console.log(`  ${r.path}`);
      console.log(`  current: ${r.currentSha ?? "(missing)"}`);
      console.log(`  planned: ${r.plannedSha}`);
    } else {
      console.log(`✓ ${id} ${r.action}`);
      console.log(`  ${r.path}`);
    }
    if ("runtimeWarnings" in r) printRuntimeWarnings(r.runtimeWarnings);
  }
}

function fragmentApplyResult(result: FragmentApplyResult): MaterializeResult {
  const kind = fragmentKindForTarget(result.target);
  return {
    key: result.key,
    source: "data",
    kind,
    name: "(merged)",
    action: result.action,
    path: result.path,
    sha: result.plannedSha,
    currentSha: result.currentSha,
    plannedSha: result.plannedSha,
    ...(result.dryRun && { dryRun: true as const }),
  };
}

function addScope<T extends MaterializeResult>(
  scope: "project" | "local",
  result: T,
): T & { scope: "project" | "local" } {
  return { ...result, scope };
}
