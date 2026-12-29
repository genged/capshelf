/**
 * Runs in its own process, because it replaces `rename` for the whole
 * process. A read-only unit folder holds the layout in place, so the detach
 * moves one entry at a time. The second move of the detach fails, and the
 * first move back fails too. Prints what is in the target and in the folder
 * that the error names.
 */
import { mock } from "bun:test";
import * as realFs from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  beginDirectoryReplacement,
  beginInstalledReconciliation,
} from "../src/promote-transaction";

const [mode, target] = process.argv.slice(2);
if ((mode !== "replace" && mode !== "reconcile") || !target) {
  throw new Error("usage: detach-undo-child replace|reconcile <target>");
}

let detachMoves = 0;
let undoMoves = 0;
const realRename = realFs.rename;
function injected(message: string): Error {
  return Object.assign(new Error(message), { code: "EIO" });
}
void mock.module("node:fs/promises", () => ({
  ...realFs,
  rename: async (from: string, to: string) => {
    const intoBackup =
      from.startsWith(`${target}/`) && to.includes("/original/");
    const outOfBackup =
      from.includes("/original/") && to.startsWith(`${target}/`);
    if (intoBackup && ++detachMoves === 2) throw injected("detach failure");
    if (outOfBackup && ++undoMoves === 1) throw injected("undo failure");
    return await realRename(from, to);
  },
}));

const scope = { root: join(target, "..") };
let message = "";
try {
  if (mode === "replace") {
    await beginDirectoryReplacement(target, scope, async (replacement) => {
      await realFs.mkdir(replacement, { recursive: true });
      await realFs.writeFile(join(replacement, "SKILL.md"), "new\n");
      return ["cache", "notes.md"];
    });
  } else {
    await beginInstalledReconciliation(
      target,
      [{ path: "SKILL.md", content: Buffer.from("old\n"), mode: "100644" }],
      [{ path: "SKILL.md", content: Buffer.from("new\n"), mode: "100644" }],
      scope,
    );
  }
} catch (error) {
  message = error instanceof Error ? error.message : String(error);
}
const named = /They are in (\S+)\.$/.exec(message)?.[1] ?? null;
const listing = async (path: string | null) =>
  path !== null && existsSync(path) ? (await realFs.readdir(path)).sort() : [];
console.log(
  JSON.stringify({
    message,
    named,
    target: await listing(target),
    backup: await listing(named),
  }),
);
