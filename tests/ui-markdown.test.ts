import { describe, expect, test } from "bun:test";
import {
  parseBlocks,
  parseInlines,
  parseMarkdown,
  safeHref,
  splitFrontmatter,
} from "../src/ui/shared/markdown";

describe("splitFrontmatter", () => {
  test("separates a closed block and tolerates a BOM and CRLF", () => {
    const text = "﻿---\r\nname: x\r\ndescription: y\r\n---\r\n# Title\r\n";
    expect(splitFrontmatter(text)).toEqual({
      frontmatter: "name: x\ndescription: y",
      body: "# Title\n",
    });
  });

  test("an unclosed block is body text", () => {
    const text = "---\nname: x\n# Title\n";
    expect(splitFrontmatter(text)).toEqual({ frontmatter: null, body: text });
  });
});

describe("parseBlocks lists", () => {
  const lists = (lines: string[]) =>
    parseBlocks(lines.join("\n")).filter((block) => block.type === "list");

  test("blank lines between items keep one ordered list", () => {
    const found = lists(["1. a", "", "2. b", "", "", "3. c"]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ ordered: true });
    expect(found[0]?.type === "list" && found[0].items).toHaveLength(3);
  });

  test("blank lines between items keep one unordered list", () => {
    const found = lists(["- a", "", "- b", "", "- c"]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ ordered: false });
    expect(found[0]?.type === "list" && found[0].items).toHaveLength(3);
  });

  test("an indented fence after a blank line stays inside the item", () => {
    const blocks = parseBlocks(
      [
        "1. a",
        "",
        "   ```bash",
        "   make a",
        "   ```",
        "",
        "2. b",
        "",
        "   ```bash",
        "   make b",
        "   ```",
      ].join("\n"),
    );
    const found = blocks.filter((block) => block.type === "list");
    expect(found).toHaveLength(1);
    const items = (found[0]?.type === "list" && found[0].items) || [];
    expect(items).toHaveLength(2);
    expect(JSON.stringify(items[0])).toContain("make a");
    expect(JSON.stringify(items[1])).toContain("make b");
  });

  test("an indented item of the other type nests in the current item", () => {
    const found = lists(["1. a", "", "   - x", "", "2. b"]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ ordered: true });
    const items = (found[0]?.type === "list" && found[0].items) || [];
    expect(items).toHaveLength(2);
    expect(JSON.stringify(items[0])).toContain("x");
  });

  test("a blank line then the other list type ends the list", () => {
    expect(lists(["1. a", "", "- b"])).toHaveLength(2);
  });

  test("a blank line then a non-indented paragraph ends the list", () => {
    const blocks = parseBlocks(["1. a", "", "text", "", "2. b"].join("\n"));
    expect(blocks.map((block) => block.type)).toEqual([
      "list",
      "paragraph",
      "list",
    ]);
  });
});

describe("parseMarkdown", () => {
  test("reads headings, paragraphs, lists, fences, quotes, rules, and tables", () => {
    const text = [
      "# Skill",
      "",
      "One line",
      "two lines.",
      "",
      "- first",
      "- second",
      "  continued",
      "",
      "1. a",
      "2) b",
      "",
      "```bash",
      "echo hi",
      "```",
      "",
      "> quoted",
      "",
      "---",
      "",
      "| a | b |",
      "|---|---|",
    ].join("\n");
    const blocks = parseMarkdown(text).blocks;
    expect(blocks.map((block) => block.type)).toEqual([
      "heading",
      "paragraph",
      "list",
      "list",
      "code",
      "quote",
      "rule",
      "pre",
    ]);
    expect(blocks[0]).toMatchObject({ level: 1 });
    expect(blocks[1]).toMatchObject({
      children: [{ type: "text", text: "One line two lines." }],
    });
    expect(blocks[2]).toMatchObject({
      ordered: false,
      items: [
        [{ type: "text", text: "first" }],
        [{ type: "text", text: "second continued" }],
      ],
    });
    expect(blocks[3]).toMatchObject({ ordered: true });
    expect(blocks[4]).toMatchObject({ lang: "bash", text: "echo hi" });
    expect(blocks[7]).toMatchObject({ text: "| a | b |\n|---|---|" });
  });

  test("a fence keeps its content verbatim, blank lines included", () => {
    const text = "```\nline\n\n  indented\n```\n";
    expect(parseMarkdown(text).blocks).toEqual([
      { type: "code", lang: "", text: "line\n\n  indented" },
    ]);
  });

  test("a table without outer pipes is one pre block", () => {
    const table =
      "Failure | Fix\n--- | ---\nbuild | `make clean`\ndeploy | retry";
    expect(parseMarkdown(table).blocks).toEqual([{ type: "pre", text: table }]);
    expect(parseMarkdown(`Intro text.\n${table}`).blocks).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "Intro text." }] },
      { type: "pre", text: table },
    ]);
    expect(parseMarkdown("a | b\n:-: | --:\nc | d").blocks).toEqual([
      { type: "pre", text: "a | b\n:-: | --:\nc | d" },
    ]);
    expect(parseMarkdown("a | b\n|---|---|\nc | d").blocks).toEqual([
      { type: "pre", text: "a | b\n|---|---|\nc | d" },
    ]);
    expect(parseMarkdown("| a | b |\n|---|---|\n| c | d |").blocks).toEqual([
      { type: "pre", text: "| a | b |\n|---|---|\n| c | d |" },
    ]);
    expect(parseMarkdown("Use a | b in shell.\nNext line.").blocks).toEqual([
      {
        type: "paragraph",
        children: [{ type: "text", text: "Use a | b in shell. Next line." }],
      },
    ]);
    expect(parseMarkdown("text\n---").blocks).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "text" }] },
      { type: "rule" },
    ]);
    expect(parseMarkdown("a | b\n--- | ---\nc | d\n\ne | f").blocks).toEqual([
      { type: "pre", text: "a | b\n--- | ---\nc | d" },
      { type: "paragraph", children: [{ type: "text", text: "e | f" }] },
    ]);
    expect(parseMarkdown("a | b\n---").blocks).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "a | b" }] },
      { type: "rule" },
    ]);
    expect(
      parseMarkdown("a | b\n--- | ---\nc | d\n## Next | x").blocks,
    ).toEqual([
      { type: "pre", text: "a | b\n--- | ---\nc | d" },
      {
        type: "heading",
        level: 2,
        children: [{ type: "text", text: "Next | x" }],
      },
    ]);
    const long = parseMarkdown(`a | b\n${" ".repeat(50000)}| x`).blocks;
    expect(long.some((block) => block.type === "pre")).toBe(false);
    expect(parseMarkdown("a | b\n--- | ---\nc | d\nplain").blocks).toEqual([
      { type: "pre", text: "a | b\n--- | ---\nc | d" },
      { type: "paragraph", children: [{ type: "text", text: "plain" }] },
    ]);
  });
});

describe("parseInlines", () => {
  test("reads code, strong, emphasis, links, and autolinks", () => {
    expect(
      parseInlines(
        "run `capshelf add` **now** or *later* [docs](https://x.test/a) <https://y.test>",
      ),
    ).toEqual([
      { type: "text", text: "run " },
      { type: "code", text: "capshelf add" },
      { type: "text", text: " " },
      { type: "strong", children: [{ type: "text", text: "now" }] },
      { type: "text", text: " or " },
      { type: "em", children: [{ type: "text", text: "later" }] },
      { type: "text", text: " " },
      {
        type: "link",
        children: [{ type: "text", text: "docs" }],
        href: "https://x.test/a",
      },
      { type: "text", text: " " },
      {
        type: "link",
        children: [{ type: "text", text: "https://y.test" }],
        href: "https://y.test",
      },
    ]);
  });

  test("markup inside code stays text", () => {
    expect(parseInlines("`**not bold**`")).toEqual([
      { type: "code", text: "**not bold**" },
    ]);
  });
});

describe("parseInlines link destinations", () => {
  test("a destination keeps balanced parentheses", () => {
    expect(parseInlines("[r](references/a(1).md)")).toEqual([
      {
        type: "link",
        children: [{ type: "text", text: "r" }],
        href: "references/a(1).md",
      },
    ]);
  });

  test("a later parenthesis stays outside the destination", () => {
    expect(parseInlines("[a](b) and (c)")).toEqual([
      {
        type: "link",
        children: [{ type: "text", text: "a" }],
        href: "b",
      },
      { type: "text", text: " and (c)" },
    ]);
  });

  test("an unbalanced parenthesis does not crash or hang", () => {
    expect(parseInlines("[a](b(c)")).toEqual([
      { type: "text", text: "[a](b(c)" },
    ]);
    const long = `[a](${"(".repeat(50000)}`;
    expect(parseInlines(long)).toEqual([{ type: "text", text: long }]);
  });
});

describe("safeHref", () => {
  test("allows http, https, mailto, and relative targets only", () => {
    expect(safeHref("https://example.test/x")).toBe("https://example.test/x");
    expect(safeHref("mailto:a@b.test")).toBe("mailto:a@b.test");
    expect(safeHref("./guide.md")).toBe("./guide.md");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,hi")).toBeNull();
  });
});
