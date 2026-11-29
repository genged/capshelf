import { expect, test } from "bun:test";
import { installedPath, installedPathForDisplay } from "../src/installed";
import { ITEM_KINDS } from "../src/master";
import { tempDir } from "./cli-fixtures";

test("the display path is the checked path for every kind and install mode", async () => {
  const project = await tempDir("capshelf-display-");
  for (const mode of ["codex-compatible", "claude-only"] as const) {
    for (const kind of ITEM_KINDS) {
      let checked: string | null;
      try {
        checked = installedPath(project, kind, "demo", mode);
      } catch {
        // A subagent has one output for each runtime.
        checked = null;
      }
      expect({
        mode,
        kind,
        path: installedPathForDisplay(project, kind, "demo", mode),
      }).toEqual({ mode, kind, path: checked });
      expect(checked === null).toBe(kind === "subagents");
    }
  }
});
