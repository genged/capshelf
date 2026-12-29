import type { Command, Command as CmdType } from "commander";
import { findProjectRoot, projectRoot } from "../paths";
import { loadLocalLock, loadLock } from "../lock";
import {
  loadRemotesLock,
  remoteKeysForRef,
  saveRemotesLock,
} from "../remotes-lock";
import { checkRemoteUpstreams } from "../remote-status";
import type { UpstreamFetchReport } from "../remote-status";
import { loadManifest } from "../manifest";
import { NotFoundError, PreconditionError, ResultExitError } from "../errors";
import { CLI_VERSION } from "../bundled";
import { globalOpts } from "../global-options";
import { parseItemRef } from "../item-ref";
import { listUserSkills, withUserSkillShadows } from "../external";
import type { ExternalUserSkill } from "../external";
import type { StatusDiff, StatusDiffView } from "../status-diff";
import { assertNoScopeCollisions } from "../status-core";
import { createSkillInvocationReader } from "../skill-invocations";
import { matchRefAcrossScopes } from "../targets";
import { formatStatusHuman, formatUserSkillsHuman } from "../status-format";
import {
  addReviewStates,
  buildStatusReport,
  collectStatusDiffs,
  filterUserSkillsForRef,
  resolveStatusDataRepo,
  rowFailsStrict,
} from "../status-report";
import { prepareOwnedDataRepo } from "../command-context";
import { isOwnedClone, manifestUpstream, syncOwnedClone } from "../owned-clone";
import type { Manifest } from "../manifest";

interface StatusOptions {
  json?: boolean;
  offline?: boolean;
  checkUpstream?: boolean;
  strict?: boolean;
  diff?: boolean;
  diffView?: string;
  project?: boolean;
  local?: boolean;
  user?: boolean;
}

export function registerStatus(program: Command): void {
  program
    .command("status [item]")
    .description("drift / update report for the current project")
    .option("--json", "output JSON")
    .option(
      "--strict",
      "exit 4 if any item is neither up-to-date nor kept-local",
    )
    .option(
      "--diff",
      "show installed and committed upstream diffs against the locked content",
    )
    .option(
      "--diff-view <view>",
      "select installed, upstream, or all (implies --diff)",
    )
    .option(
      "--offline",
      "do not clone or fetch the data repo, even when a pinned commit is missing",
    )
    .option("--project", "show committed project-scope items only")
    .option("--local", "show clone-local items only")
    .option("--user", "show user-level runtime skills only")
    .option(
      "--check-upstream",
      "fetch the data repo clone and every tracked remote repository; report which pins moved and the state of each pull request this project sent",
    )
    .action(
      async (
        itemRef: string | undefined,
        opts: StatusOptions,
        cmd: CmdType,
      ) => {
        const diffView = parseDiffView(opts.diffView);
        if (opts.diffView !== undefined) opts.diff = true;
        if (opts.user) {
          await statusUser(itemRef, opts);
          return;
        }

        const project = projectRoot();
        const manifest = await loadManifest(project);
        if (opts.project && opts.local) {
          throw new PreconditionError(
            "--project and --local cannot be used together",
          );
        }
        const projectLock = await loadLock(project);
        const localLock = await loadLocalLock(project);
        const loadedRemotes = await loadRemotesLock(project);
        assertNoScopeCollisions(projectLock, localLock);
        await prepareOwnedDataRepo({
          project,
          manifest,
          cmd,
          locks: [projectLock, localLock],
          offline: opts.offline === true,
        });
        const dataRepo = await resolveStatusDataRepo({
          override: globalOpts(cmd).data,
          manifest,
          project,
        });

        // The owned clone is fetched first, so every proposal fact below reads
        // the new `main` and the new proposal branches.
        const ownedFetch =
          opts.checkUpstream && opts.offline !== true
            ? await fetchOwnedClone(manifest, dataRepo)
            : null;
        const check = opts.checkUpstream
          ? await checkRemoteUpstreams({ remotes: loadedRemotes })
          : null;
        if (check) {
          // With no tracked remotes, saving would create the lock and modify
          // `.capshelf/.gitignore`, dirtying the worktree during status.
          if (check.fetches.length > 0) {
            await saveRemotesLock(project, check.remotes);
          }
          if (ownedFetch !== null) check.fetches.unshift(ownedFetch);
        }
        const remotes = check?.remotes ?? loadedRemotes;

        const ref = itemRef ? parseItemRef(itemRef) : undefined;
        const report = await buildStatusReport({
          project,
          manifest,
          projectLock,
          localLock,
          remotes,
          dataRepo,
          ref,
          scope: { project: opts.project, local: opts.local },
          skillInvocations: createSkillInvocationReader({ persist: "disk" }),
        });
        if (ownedFetch !== null && dataRepo !== null) {
          await addReviewStates(report.rows, {
            project,
            clone: dataRepo,
            upstream: manifestUpstream(manifest),
          });
        }
        const {
          rows,
          external,
          externalClaudePlugins,
          externalUserSkills,
          personalClaudeExternal,
          contextCost,
        } = report;

        if (
          ref &&
          rows.length === 0 &&
          external.length === 0 &&
          externalClaudePlugins.length === 0 &&
          externalUserSkills.length === 0 &&
          personalClaudeExternal.length === 0 &&
          matchRefAcrossScopes(projectLock, localLock, ref).length === 0 &&
          remoteKeysForRef(remotes, ref).length === 0
        ) {
          throw new NotFoundError(`not tracked in this project: ${itemRef}`);
        }

        if (check && !opts.json) printFetches(check.fetches);

        const diffs: StatusDiff[] = opts.diff
          ? await collectStatusDiffs({
              project,
              dataRepo,
              manifest,
              projectLock,
              localLock,
              rows,
              view: diffView,
            })
          : [];

        if (opts.json) {
          console.log(
            JSON.stringify(
              {
                project,
                dataRepo,
                cliVersion: CLI_VERSION,
                count: rows.length,
                items: rows,
                ...(check && { fetches: check.fetches }),
                ...(opts.diff && { diffs }),
                external,
                externalClaudePlugins,
                externalUserSkills,
                personalClaudeExternal,
                contextCost,
              },
              null,
              2,
            ),
          );
        } else {
          console.log(
            formatStatusHuman({
              project,
              dataRepo,
              rows,
              external,
              externalClaudePlugins,
              externalUserSkills,
              personalClaudeExternal,
              // A ref or a scope flag asks about some rows; the context cost
              // is a fact about the whole project.
              ...(ref === undefined &&
                !opts.project &&
                !opts.local && { contextCost }),
            }).join("\n"),
          );
          if (opts.diff) {
            printDiffs(
              diffs,
              rows.some((row) => row.needsState === "update_available"),
            );
          }
        }

        if (opts.strict && rows.some(rowFailsStrict)) {
          throw new ResultExitError(4);
        }
      },
    );
}

async function statusUser(
  itemRef: string | undefined,
  opts: StatusOptions,
): Promise<void> {
  if (opts.project || opts.local) {
    throw new PreconditionError(
      "--user cannot be combined with --project or --local",
    );
  }
  if (opts.diff) {
    throw new PreconditionError("--diff is not supported with --user");
  }
  if (opts.checkUpstream) {
    throw new PreconditionError(
      "--check-upstream is not supported with --user; user-level skills have no capshelf pin",
    );
  }

  const ref = itemRef ? parseItemRef(itemRef) : undefined;
  const project = currentProjectRootOrNull();
  const skills = await userSkillsWithProjectShadows(project);
  const filtered = filterUserSkillsForRef(skills, ref);

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          project,
          dataRepo: null,
          cliVersion: CLI_VERSION,
          count: filtered.length,
          items: [],
          externalUserSkills: filtered,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(formatUserSkillsHuman(filtered).join("\n"));
}

async function userSkillsWithProjectShadows(
  project: string | null,
): Promise<ExternalUserSkill[]> {
  const skills = await listUserSkills();
  if (!project) return skills;
  const projectLock = await loadLock(project);
  const localLock = await loadLocalLock(project);
  return withUserSkillShadows(skills, projectLock, localLock);
}

function currentProjectRootOrNull(): string | null {
  return findProjectRoot();
}

function printDiffs(diffs: StatusDiff[], needsChanged: boolean): void {
  console.log("");
  if (diffs.length === 0) {
    console.log(
      needsChanged
        ? "(no content differences; declared needs changed)"
        : "(no content differences)",
    );
    return;
  }

  for (const [index, diff] of diffs.entries()) {
    if (index > 0) console.log("");
    console.log(`diff ${diff.item} [locked -> ${diff.view}]`);
    if (diff.text === null) {
      console.log(`${diff.view} diff unavailable: ${diff.unavailableReason}`);
    } else {
      process.stdout.write(diff.text);
    }
    if (diff.note) console.log(`note: ${diff.note}`);
  }
}

/** Fetches and fast-forwards the owned clone, reported like a remote fetch. */
async function fetchOwnedClone(
  manifest: Manifest,
  dataRepo: string | null,
): Promise<UpstreamFetchReport | null> {
  const upstream = manifestUpstream(manifest);
  if (upstream === null || dataRepo === null) return null;
  if (!isOwnedClone(manifest, dataRepo)) return null;
  const sync = await syncOwnedClone(dataRepo);
  const ok = sync.state === "up_to_date" || sync.state === "fast_forwarded";
  return {
    upstream,
    ok,
    head: sync.after,
    newCommits:
      sync.state === "fast_forwarded"
        ? sync.behind
        : sync.state === "up_to_date"
          ? 0
          : null,
    stderr: ok ? "" : (sync.fetchStderr ?? sync.guidance),
  };
}

function printFetches(fetches: UpstreamFetchReport[]): void {
  for (const fetch of fetches) {
    const detail = !fetch.ok
      ? `failed — ${fetch.stderr.split("\n")[0] ?? "no output"}`
      : fetch.newCommits === null || fetch.newCommits === 0
        ? "up to date"
        : `${fetch.newCommits} new ${fetch.newCommits === 1 ? "commit" : "commits"}`;
    console.log(`  fetching  ${fetch.upstream} ... ${detail}`);
  }
  if (fetches.length > 0) console.log("");
}

function parseDiffView(value: string | undefined): StatusDiffView {
  if (value === undefined) return "all";
  if (value === "installed" || value === "upstream" || value === "all") {
    return value;
  }
  throw new PreconditionError(
    `invalid --diff-view ${value}; expected installed, upstream, or all`,
  );
}
