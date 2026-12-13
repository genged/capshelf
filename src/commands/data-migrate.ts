/**
 * `capshelf data migrate` moves a project from a recorded binding (a clone
 * that the user chose, through `.capshelf/local.json` or `$CAPSHELF_HOME`) to
 * the capshelf-owned clone. Nothing leaves the machine without consent.
 *
 *   1. The upstream comes from the manifest, or from the old clone's origin.
 *      An old clone with no remote is copied to a bare repo on this machine.
 *   2. Lock entries that pin a commit the remote does not have were promoted
 *      without a push. They are pushed to `propose/migrate-<date>`.
 *   3. The owned clone is made, and the project binds to it.
 */
import { Command } from "commander";
import { mkdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
  confirmOrRefuse,
  defaultLocalRepoDir,
  fileUpstream,
} from "../data-create";
import { CliError, PreconditionError } from "../errors";
import {
  fetchOrigin,
  normalizeRemoteUrl,
  originRemoteUrl,
  repositoryFree,
  sourceRead,
  sourceWrite,
} from "../git";
import { HOME_ENV, PRODUCT_NAME } from "../identity";
import { isRemoteDataUrl } from "../data-bootstrap";
import { loadLocalConfig, saveLocalConfig } from "../local-config";
import { loadLocalLock, loadLock } from "../lock";
import type { Lock } from "../lock";
import { loadManifest, saveManifest } from "../manifest";
import {
  OWNED_FETCH_TIMEOUT_MS,
  ensureOwnedClone,
  fetchMissingCommits,
  isOwnedClone,
  manifestUpstream,
} from "../owned-clone";
import { normalizePath, projectRoot } from "../paths";
import { proposalBranchFor } from "../proposal";
import {
  UpstreamVerificationError,
  verifyDataRepoUpstream,
} from "../upstream-check";

interface MigrateOptions {
  yes?: boolean;
  json?: boolean;
}

interface MigrateReport {
  project: string;
  from: string;
  upstream: string;
  bareCopy?: string;
  unpushed: string[];
  pushedBranch?: string;
  clone: string;
  missing: string[];
}

function pinnedCommits(locks: readonly Lock[]): string[] {
  return [
    ...new Set(
      locks.flatMap((lock) =>
        Object.values(lock.items).flatMap((entry) =>
          entry.source === "data" ? [entry.sourceCommit] : [],
        ),
      ),
    ),
  ];
}

/** Commits that no remote-tracking branch of the old clone contains. */
async function unpushedCommits(
  clone: string,
  commits: readonly string[],
): Promise<string[]> {
  const out: string[] = [];
  for (const commit of commits) {
    const exists = await sourceRead(clone, [
      "cat-file",
      "-e",
      `${commit}^{commit}`,
    ]);
    if (exists.exitCode !== 0) continue;
    const remote = await sourceRead(clone, [
      "branch",
      "-r",
      "--contains",
      commit,
    ]);
    if (remote.stdout.toString().trim().length === 0) out.push(commit);
  }
  return out;
}

export function buildDataMigrate(name: string): Command {
  return new Command(name)
    .description(
      "move this project from a data repo path that you chose to the capshelf-owned clone",
    )
    .option("--yes", "allow the pushes and the copy without asking")
    .option("--json", "output JSON")
    .action(async (opts: MigrateOptions) => {
      const project = projectRoot();
      const manifest = await loadManifest(project);
      const local = await loadLocalConfig(project);
      // Read the recorded binding directly: resolution would refuse a clone
      // whose origin no longer matches the manifest, the case to repair here.
      const recorded = local?.dataRepo ?? process.env[HOME_ENV] ?? null;
      const bindingSource = local !== null ? "local" : "env";
      if (recorded === null) {
        throw new PreconditionError(
          "nothing to migrate: this project records no data repo path",
        );
      }
      const from = normalizePath(recorded, project);
      if (isOwnedClone(manifest, from)) {
        throw new PreconditionError(
          "nothing to migrate: this project already uses the capshelf-owned clone",
        );
      }
      const json = opts.json === true;
      const yes = opts.yes === true;

      let upstream = manifestUpstream(manifest);
      let bareCopy: string | undefined;
      let switched = false;
      if (upstream === null) {
        const origin = await originRemoteUrl(from);
        upstream = origin
          ? normalizeRemoteUrl(origin, { allowFileUrls: true })
          : null;
        if (upstream === null) {
          bareCopy = defaultLocalRepoDir(basename(from).replace(/\.git$/, ""));
          const allowed = await confirmOrRefuse({
            question: `${from} has no remote. Copy it to the bare repo ${bareCopy}?`,
            yes,
            json,
            refusal: `not copying ${from} without consent`,
          });
          if (!allowed) throw new PreconditionError("nothing was changed");
          await mkdir(dirname(bareCopy), { recursive: true });
          const copy = await repositoryFree(dirname(bareCopy), [
            "clone",
            "--quiet",
            "--bare",
            "--",
            from,
            bareCopy,
          ]);
          if (copy.exitCode !== 0) {
            throw new CliError(`could not copy ${from}: ${copy.stderr}`);
          }
          upstream = fileUpstream(bareCopy);
        }
      } else {
        try {
          await verifyDataRepoUpstream(from, manifest);
        } catch (error) {
          if (!(error instanceof UpstreamVerificationError)) throw error;
          // The project now names another data repo than this machine's
          // clone. Following it is a trust decision, so it needs consent.
          const allowed = await confirmOrRefuse({
            question: `this project now names the data repo ${upstream}, not the one in ${from}. Use ${upstream}?`,
            yes,
            json,
            refusal: `the project names a different data repo (${upstream}), and switching to it needs consent`,
          });
          if (!allowed) throw new PreconditionError("nothing was changed");
          switched = true;
        }
      }

      const locks = [await loadLock(project), await loadLocalLock(project)];
      const commits = pinnedCommits(locks);
      let unpushed: string[] = [];
      let pushedBranch: string | undefined;
      if (
        bareCopy === undefined &&
        !switched &&
        (await originRemoteUrl(from)) !== null
      ) {
        await fetchOrigin(from, { timeoutMs: OWNED_FETCH_TIMEOUT_MS });
        unpushed = await unpushedCommits(from, commits);
        if (unpushed.length > 0) {
          pushedBranch = proposalBranchFor(
            `migrate-${new Date().toISOString().slice(0, 10)}`,
          );
          const head = (await sourceRead(from, ["rev-parse", "HEAD"])).stdout
            .toString()
            .trim();
          for (const commit of unpushed) {
            const ancestor = await sourceRead(from, [
              "merge-base",
              "--is-ancestor",
              commit,
              head,
            ]);
            if (ancestor.exitCode !== 0) {
              throw new PreconditionError(
                `the lock pins ${commit}, which is in ${from} but not on its current branch or the remote`,
                {
                  hint: `push it yourself, for example: git -C ${from} push origin ${commit}:refs/heads/${pushedBranch}`,
                },
              );
            }
          }
          const allowed = await confirmOrRefuse({
            question: `the lock pins ${unpushed.length} commit(s) that were never pushed. Push ${from} HEAD to ${pushedBranch}?`,
            yes,
            json,
            refusal: `the lock pins ${unpushed.length} commit(s) that were never pushed, and the push needs consent`,
          });
          if (!allowed) throw new PreconditionError("nothing was changed");
          const push = await sourceWrite(
            from,
            ["push", "--quiet", "origin", `HEAD:refs/heads/${pushedBranch}`],
            { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
          );
          if (push.exitCode !== 0) {
            throw new CliError(
              `could not push ${pushedBranch}: ${push.stderr}`,
            );
          }
        }
      }

      if (manifestUpstream(manifest) !== upstream) {
        manifest.dataRepoUpstream = upstream;
        await saveManifest(project, manifest);
      }
      // Clone through the old clone's origin as written, so SSH access works.
      // An origin that is a filesystem path is not a URL, so it is not used.
      const origin =
        bareCopy === undefined && !switched
          ? (await originRemoteUrl(from))?.trim()
          : undefined;
      const clone = await ensureOwnedClone(
        upstream,
        origin !== undefined && isRemoteDataUrl(origin) ? origin : upstream,
      );
      const { missing } = await fetchMissingCommits(clone, commits);
      await saveLocalConfig(project, {
        dataRepo: clone,
        skills: local?.skills ?? [],
        plugins: local?.plugins ?? [],
        piExtensions: local?.piExtensions ?? [],
        settings: local?.settings ?? [],
        mcp: local?.mcp ?? [],
      });

      const report: MigrateReport = {
        project,
        from,
        upstream,
        ...(bareCopy !== undefined && { bareCopy }),
        unpushed,
        ...(pushedBranch !== undefined && { pushedBranch }),
        clone,
        missing,
      };
      if (json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(`✓ migrated to the capshelf-owned clone`);
      console.log(`  from:     ${from}`);
      console.log(`  upstream: ${upstream}`);
      console.log(`  clone:    ${clone}`);
      if (bareCopy) console.log(`  copied to the bare repo ${bareCopy}`);
      if (pushedBranch) {
        console.log(
          `  pushed ${unpushed.length} unpushed commit(s) to ${pushedBranch}. Open a pull request, and after the merge run: ${PRODUCT_NAME} update`,
        );
      }
      if (missing.length > 0) {
        console.log(
          `  ⚠ the clone lacks ${missing.length} pinned commit(s): ${missing.join(", ")}`,
        );
      }
      if (bindingSource === "env") {
        console.log(
          "  $CAPSHELF_HOME is no longer needed; .capshelf/local.json now names the clone",
        );
      }
      console.log(
        `  ${from} is no longer used by this project. Keep it or delete it.`,
      );
    });
}
