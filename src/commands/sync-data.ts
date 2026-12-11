import { Command } from "commander";
import { projectRoot } from "../paths";
import { resolveDataRepo } from "../data-repo";
import { loadManifest } from "../manifest";
import { assertIsGitRepo } from "../git";
import { globalOpts } from "../global-options";
import { SYNC_DEPRECATION } from "../deprecations";
import { PreconditionError, ResultExitError } from "../errors";
import {
  explicitSyncCommand,
  formatSyncHuman,
  projectSelectedBinding,
  syncData,
} from "../data-sync";

interface SyncDataOptions {
  json?: boolean;
}

export function buildSyncData(name: string): Command {
  return new Command(name)
    .description(
      "fetch the bound data repo's origin and fast-forward when safe",
    )
    .option("--json", "output JSON")
    .action(async (opts: SyncDataOptions, cmd: Command) => {
      // A JSON caller parses the streams, so the warning is for people only.
      if (!opts.json) console.error(SYNC_DEPRECATION);
      const project = projectRoot();
      const manifest = await loadManifest(project);
      const override = globalOpts(cmd).data;
      const dataRepo = await resolveDataRepo({
        override,
        manifest,
        project,
      });
      await assertIsGitRepo(dataRepo);
      const refusal =
        override === undefined
          ? await projectSelectedBinding(project, dataRepo)
          : null;
      if (refusal !== null) {
        throw new PreconditionError(
          `did not fetch the data repo because ${refusal}. A Git config in that repository can run a program during a fetch.\nIf you trust this repository, run: ${explicitSyncCommand(dataRepo)}`,
        );
      }

      const report = await syncData(dataRepo);
      const { exitCode, ...json } = report;
      if (opts.json) {
        console.log(JSON.stringify(json, null, 2));
      } else {
        console.log(formatSyncHuman(report).join("\n"));
      }
      if (exitCode !== 0) throw new ResultExitError(exitCode);
    });
}
