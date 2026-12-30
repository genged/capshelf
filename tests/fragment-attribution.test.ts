import { describe, expect, test } from "bun:test";
import type { ConfigObject } from "../src/config-values";
import {
  applyFragmentChanges,
  attributeOutputChanges,
} from "../src/fragment-attribution";
import type { FragmentValue } from "../src/fragments";

function fragment(name: string, value: ConfigObject): FragmentValue {
  return {
    source: {
      kind: "settings",
      name,
      target: "claude-settings",
      format: "json",
      relPath: `settings/${name}/settings.json`,
    },
    value,
  };
}

const security = fragment("security", {
  permissions: { deny: ["Bash(rm -rf:*)"], allow: ["Read(*)"] },
});
const tools = fragment("tools", {
  model: "opus",
  permissions: { allow: ["Bash(npm test)", "Read(*)"] },
});

const merged: ConfigObject = {
  model: "opus",
  permissions: {
    allow: ["Bash(make build)", "Read(*)", "Bash(npm test)"],
    deny: ["Bash(rm -rf:*)"],
  },
};

describe("attributeOutputChanges", () => {
  test("an unchanged output has no changes, also with a project-only value", () => {
    expect(attributeOutputChanges(merged, [security, tools])).toEqual([]);
  });

  test("list order is not a change", () => {
    const reordered: ConfigObject = {
      model: "opus",
      permissions: {
        allow: ["Bash(npm test)", "Read(*)", "Bash(make build)"],
        deny: ["Bash(rm -rf:*)"],
      },
    };
    expect(attributeOutputChanges(reordered, [security, tools])).toEqual([]);
  });

  test("a changed scalar belongs to the one fragment that gives it", () => {
    const changes = attributeOutputChanges({ ...merged, model: "sonnet" }, [
      security,
      tools,
    ]);
    expect(changes).toEqual([
      {
        kind: "set",
        path: ["model"],
        value: "sonnet",
        owners: ["settings/tools/settings.json"],
      },
    ]);
  });

  test("a removed list entry that two fragments give names both", () => {
    const changes = attributeOutputChanges(
      {
        model: "opus",
        permissions: {
          allow: ["Bash(npm test)"],
          deny: ["Bash(rm -rf:*)"],
        },
      },
      [security, tools],
    );
    expect(changes).toEqual([
      {
        kind: "remove-element",
        path: ["permissions", "allow"],
        element: "Read(*)",
        owners: [
          "settings/security/settings.json",
          "settings/tools/settings.json",
        ],
      },
    ]);
  });

  test("a removed key belongs to its one owner", () => {
    const { model: _model, ...withoutModel } = merged;
    const changes = attributeOutputChanges(withoutModel, [security, tools]);
    expect(changes).toEqual([
      {
        kind: "remove",
        path: ["model"],
        owners: ["settings/tools/settings.json"],
      },
    ]);
  });
});

describe("applyFragmentChanges", () => {
  test("applies set and remove-element changes", () => {
    const next = applyFragmentChanges({
      value: tools.value,
      changes: [
        {
          kind: "set",
          path: ["model"],
          value: "sonnet",
          owners: ["settings/tools/settings.json"],
        },
        {
          kind: "remove-element",
          path: ["permissions", "allow"],
          element: "Bash(npm test)",
          owners: ["settings/tools/settings.json"],
        },
      ],
    });
    expect(next).toEqual({
      model: "sonnet",
      permissions: { allow: ["Read(*)"] },
    });
  });

  test("a pick adds only the entries no other fragment gives", () => {
    const next = applyFragmentChanges({
      value: security.value,
      changes: [],
      picks: [["permissions", "allow"]],
      current: merged,
      others: [tools],
    });
    expect(next).toEqual({
      permissions: {
        deny: ["Bash(rm -rf:*)"],
        allow: ["Read(*)", "Bash(make build)"],
      },
    });
  });

  test("an object pick adds only project-only keys and entries", () => {
    const next = applyFragmentChanges({
      value: security.value,
      changes: [],
      picks: [["permissions"]],
      current: {
        permissions: {
          allow: ["Bash(make build)", "Read(*)", "Bash(npm test)"],
          deny: ["Bash(rm -rf:*)"],
          ask: ["x"],
        },
      },
      others: [tools],
    });
    expect(next).toEqual({
      permissions: {
        deny: ["Bash(rm -rf:*)"],
        allow: ["Read(*)", "Bash(make build)"],
        ask: ["x"],
      },
    });
  });

  test("a scalar pick skips a value that another fragment gives", () => {
    const base = { value: security.value, changes: [], others: [tools] };
    expect(
      applyFragmentChanges({
        ...base,
        picks: [["model"]],
        current: { model: "opus" },
      }),
    ).toEqual(security.value);
    expect(
      applyFragmentChanges({
        ...base,
        picks: [["effort"]],
        current: { effort: "high" },
      }),
    ).toEqual({ ...security.value, effort: "high" });
  });

  test("a pick that others give in full writes nothing", () => {
    const base = { value: { model: "x" }, changes: [], others: [tools] };
    expect(
      applyFragmentChanges({
        ...base,
        picks: [["permissions", "allow"]],
        current: { permissions: { allow: ["Read(*)"] } },
      }),
    ).toEqual({ model: "x" });
    expect(
      applyFragmentChanges({
        ...base,
        picks: [["permissions"]],
        current: { permissions: { allow: ["Read(*)"] } },
      }),
    ).toEqual({ model: "x" });
  });

  test("removing the last key of an object removes the object", () => {
    const next = applyFragmentChanges({
      value: { permissions: { deny: ["x"] }, model: "opus" },
      changes: [
        { kind: "remove", path: ["permissions", "deny"], owners: ["a"] },
      ],
    });
    expect(next).toEqual({ model: "opus" });
  });
});
