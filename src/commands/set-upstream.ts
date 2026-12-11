import { Command } from "commander";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { confirmOrRefuse } from "../data-create";
import { CliError, PreconditionError } from "../errors";
import { normalizeRemoteUrl, sourceWrite } from "../git";
import { loadLocalConfig, saveLocalConfig } from "../local-config";
import { loadManifest, saveManifest } from "../manifest";
import {
  ensureOwnedClone,
  manifestUpstream,
  ownedClonePath,
} from "../owned-clone";
import { normalizePath, projectRoot } from "../paths";
import { promoteModeFor, setPromoteMode } from "../user-config";

interface SetUpstreamOptions {
  json?: boolean;
  yes?: boolean;
}

export function buildSetUpstream(name: string): Command {
  return new Command(name)
    .description(
      "set the committed dataRepoUpstream URL in .capshelf/capshelf.json; a data repo on this machine moves there with its history",
    )
    .argument("<url>")
    .option("--yes", "push the history of a data repo on this machine")
    .option("--json", "output JSON")
    .action(async (url: string, opts: SetUpstreamOptions) => {
      // A data repo on disk is a file:// URL too (plan decision D2).
      const normalized = normalizeRemoteUrl(url, { allowFileUrls: true });
      if (!normalized) {
        throw new PreconditionError(`unsupported git remote URL: ${url}`);
      }

      const project = projectRoot();
      const manifest = await loadManifest(project);
      const previous = manifestUpstream(manifest);
      const moved =
        previous !== null && previous !== normalized
          ? await moveLocalDataRepo({
              project,
              from: previous,
              to: normalized,
              url,
              yes: opts.yes === true,
              json: opts.json === true,
            })
          : null;
      manifest.dataRepoUpstream = normalized;
      await saveManifest(project, manifest);
      if (moved !== null) {
        const local = await loadLocalConfig(project);
        if (
          local !== null &&
          normalizePath(local.dataRepo, project) ===
            normalizePath(ownedClonePath(previous!))
        ) {
          await saveLocalConfig(project, { ...local, dataRepo: moved.clone });
        }
      }
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              project,
              dataRepoUpstream: normalized,
              ...(moved !== null && { moved }),
            },
            null,
            2,
          ),
        );
        return;
      }
      console.log(`✓ data repo upstream: ${normalized}`);
      if (moved !== null) {
        console.log(`  pushed the history of ${moved.from}`);
        console.log(`  capshelf clone: ${moved.clone}`);
        console.log(`  promote mode: ${moved.mode}`);
      }
    });
}

/**
 * A data repo on this machine (a file:// upstream that capshelf cloned)
 * moves to a hosted remote with its whole history. Only the push needs
 * consent. A hosted upstream does not move: changing it only records the new
 * URL, as before.
 */
async function moveLocalDataRepo(input: {
  project: string;
  from: string;
  to: string;
  url: string;
  yes: boolean;
  json: boolean;
}): Promise<{ from: string; clone: string; mode: string } | null> {
  if (!input.from.startsWith("file://")) return null;
  const bare = fileURLToPath(input.from);
  if (!existsSync(bare)) return null;
  const allowed = await confirmOrRefuse({
    question: `push the full history of ${input.from} to ${input.to}?`,
    yes: input.yes,
    json: input.json,
    refusal: `not pushing the data repo history to ${input.to} without consent`,
  });
  if (!allowed) throw new PreconditionError("nothing was changed");
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const args of [
    ["push", "--quiet", input.url, "refs/heads/*:refs/heads/*"],
    ["push", "--quiet", input.url, "--tags"],
  ]) {
    const run = await sourceWrite(bare, args, { env });
    if (run.exitCode !== 0) {
      throw new CliError(`could not push to ${input.to}: ${run.stderr}`);
    }
  }
  const clone = await ensureOwnedClone(input.to, input.url);
  // The user chose a mode for the old repo; the same choice applies here.
  const { mode } = await promoteModeFor(input.from);
  await setPromoteMode(input.to, mode);
  return { from: input.from, clone, mode };
}
