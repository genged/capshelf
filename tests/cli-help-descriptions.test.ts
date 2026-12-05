import { describe, expect, test } from "bun:test";
import type { Command } from "commander";
import { createProgram } from "../src/cli";

function missing(command: Command, path: string[]): string[] {
  return [
    ...(command.description().trim() === ""
      ? [`command ${path.join(" ")}`]
      : []),
    ...command.options
      .filter((option) => (option.description ?? "").trim() === "")
      .map((option) => `option ${path.join(" ")} ${option.flags}`),
    ...command.commands.flatMap((child) =>
      missing(child, [...path, child.name()]),
    ),
  ];
}

describe("help text", () => {
  test("every command and option has a description", () => {
    expect(missing(createProgram(), ["capshelf"])).toEqual([]);
  });
});
