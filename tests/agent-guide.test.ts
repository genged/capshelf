import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { GUIDE_TOPICS, guideIndex } from "../src/agent-guide";
import { findSystemItem, shaOfSystemItem } from "../src/bundled";
import { arrayField, jsonOutput, runInProcess, tempDir } from "./cli-fixtures";

/**
 * Claude Code 2.1.332 showed a 29 KB command output inline and replaced a
 * 44 KB one with a 2 KB preview.
 */
const INLINE_OUTPUT_LIMIT_BYTES = 25_000;

const STUB = findSystemItem("capshelf")!.files[0]!.content;

describe("agent-guide", () => {
  test("prints the rules, every topic, and each topic outside a project", async () => {
    const cwd = await tempDir("capshelf-agent-guide-");
    const run = runInProcess(cwd);

    const index = await run(["agent-guide"]);
    expect(index.exitCode).toBe(0);
    const text = index.stdout.toString();
    expect(text).toContain("## Safety rules");
    for (const topic of GUIDE_TOPICS) {
      expect(text).toContain(`- \`${topic.name}\`: `);
      const page = await run(["agent-guide", topic.name]);
      expect(page.exitCode).toBe(0);
      expect(page.stdout.toString().trimEnd()).toBe(topic.markdown.trimEnd());
    }
    expect(await readdir(cwd)).toEqual([]);
  });

  test("--json carries the page and the topic list", async () => {
    const run = runInProcess(await tempDir("capshelf-agent-guide-json-"));

    const page = jsonOutput(await run(["agent-guide", "plugins", "--json"]));
    expect(page.topic).toBe("plugins");
    expect(page.markdown).toContain("# Plugins");
    expect(arrayField(page, "topics")).toHaveLength(GUIDE_TOPICS.length);

    const index = jsonOutput(await run(["agent-guide", "--json"]));
    expect(index.topic).toBeNull();
    expect(index.markdown).toBe(guideIndex());
  });

  test("an unknown topic exits 2 and names the topics", async () => {
    const run = runInProcess(await tempDir("capshelf-agent-guide-unknown-"));
    const result = await run(["agent-guide", "nope"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("unknown guide topic: nope");
    expect(result.stderr.toString()).toContain("troubleshooting");
  });

  test("every bundled guide file is reachable", async () => {
    const files = await readdir(
      join(import.meta.dir, "..", "src", "bundled", "guide"),
    );
    expect(files.sort()).toEqual(
      ["index", ...GUIDE_TOPICS.map((topic) => topic.name)]
        .map((name) => `${name}.md`)
        .sort(),
    );
  });

  test("every page fits in one command output", () => {
    for (const page of [guideIndex(), ...GUIDE_TOPICS.map((t) => t.markdown)]) {
      expect(Buffer.byteLength(page)).toBeLessThan(INLINE_OUTPUT_LIMIT_BYTES);
    }
  });

  test("every topic that the guide and the skill name exists", () => {
    const names = new Set(GUIDE_TOPICS.map((topic) => topic.name));
    const text = [STUB, guideIndex(), ...GUIDE_TOPICS.map((t) => t.markdown)];
    const named = [
      ...text.join("\n").matchAll(/capshelf agent-guide ([a-z][a-z-]*)/g),
    ].map((match) => match[1]!);
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((name) => !names.has(name))).toEqual([]);
  });
});

describe("the committed skill stub", () => {
  // Older stubs stay in projects after an upgrade, so these literals must not
  // follow a rename. Keep the old name working instead.
  test.each([
    [["agent-guide"], "## Safety rules"],
    [["agent-guide", "workflow"], "# The agent decision loop"],
  ])("keeps the released command %j working", async (args, heading) => {
    const run = runInProcess(await tempDir("capshelf-agent-guide-released-"));
    const result = await run(args);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain(heading);
  });

  test("changes only on purpose", async () => {
    expect(
      await shaOfSystemItem(findSystemItem("capshelf")!),
      "The stub changed. Every project must commit this change. If it belongs in the guide, move it to src/bundled/guide/. If it must be in the stub, update this hash.",
    ).toBe("daf3e70160c4");
  });
});
