import type { Command } from "commander";
import { PreconditionError } from "../errors";
import { loadManifest } from "../manifest";
import { manifestUpstream } from "../owned-clone";
import { projectRoot } from "../paths";
import {
  isPromoteMode,
  promoteModeFor,
  setPromoteMode,
  userConfigPath,
} from "../user-config";

interface PromoteModeOptions {
  json?: boolean;
}

/**
 * Settings of this user on this machine. They live outside every project, so
 * changing one changes no project file.
 */
export function registerConfig(program: Command): void {
  const config = program
    .command("config")
    .description("show or change settings of this user on this machine");
  // `.command()` copies the root's settings, such as
  // allowExcessArguments(false); `new Command()` would not.
  config
    .command("promote-mode")
    .description(
      "show or set how promote sends a change for this project's data repo: pr (a branch and a pull request) or direct (a push to the default branch)",
    )
    .argument("[mode]", "pr or direct")
    .option("--json", "output JSON")
    .action(async (mode: string | undefined, opts: PromoteModeOptions) => {
      const project = projectRoot();
      const upstream = manifestUpstream(await loadManifest(project));
      if (upstream === null) {
        throw new PreconditionError(
          "this project records no data repo upstream",
          { hint: "run capshelf init --data <url> or capshelf init --new" },
        );
      }
      if (mode !== undefined) {
        if (!isPromoteMode(mode)) {
          throw new PreconditionError(
            `promote mode must be pr or direct, got ${mode}`,
          );
        }
        await setPromoteMode(upstream, mode);
      }
      const current = await promoteModeFor(upstream);
      if (opts.json) {
        console.log(
          JSON.stringify(
            { upstream, ...current, path: userConfigPath() },
            null,
            2,
          ),
        );
        return;
      }
      console.log(
        `promote mode for ${upstream}: ${current.mode}${current.source === "default" ? " (default)" : ""}`,
      );
    });
}
