import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import {
  CLAUDE_TRUST_HINT,
  describe as describeRow,
  formatStatusHuman,
  formatUserSkillsHuman,
  glyph,
} from "../src/status-format";
import type { State, StatusRow } from "../src/status-core";

function row(overrides: Partial<StatusRow>): StatusRow {
  return {
    scope: "project",
    source: "data",
    kind: "skills",
    name: "a",
    state: "ok",
    lockedSha: "abc123",
    currentSha: "abc123",
    upstreamSha: "abc123",
    ...overrides,
  };
}

describe("glyph", () => {
  test("maps every state to a stable glyph", () => {
    const cases: Array<[State, string]> = [
      ["ok", "✓"],
      ["missing_source_commit", "!"],
      ["update_available", "⚠"],
      ["drifted_local", "✎"],
      ["drifted_and_update", "✎⚠"],
      ["missing_installed", "?"],
      ["missing_output", "?"],
      ["missing_upstream", "!"],
      ["upstream_dirty", "!"],
      ["source_dirty", "!"],
      ["drifted_and_upstream_dirty", "✎!"],
      ["output_drift", "✎"],
      ["source_dirty_and_output_drift", "✎!"],
      ["kept-local", "≠"],
    ];
    for (const [state, expected] of cases) {
      expect(glyph(state)).toBe(expected);
    }
  });
});

describe("describe", () => {
  test("up-to-date", () => {
    expect(describeRow(row({ state: "ok" }), "/data/repo")).toBe("up-to-date");
  });

  test("update_available distinguishes data from a cli upgrade", () => {
    expect(
      describeRow(
        row({ state: "update_available", upstreamSha: "newsha" }),
        "/data/repo",
      ),
    ).toBe("update available → newsha");
    expect(
      describeRow(
        row({ state: "update_available", source: "system", upstreamSha: "v2" }),
        "/data/repo",
      ),
    ).toBe("update available → v2 (cli upgraded)");
  });

  test("missing_upstream distinguishes data repo from bundled CLI", () => {
    expect(
      describeRow(
        row({ state: "missing_upstream", source: "data" }),
        "/data/repo",
      ),
    ).toBe("no longer in data repo");
    expect(
      describeRow(
        row({ state: "missing_upstream", source: "system" }),
        "/data/repo",
      ),
    ).toBe("no longer bundled in CLI");
  });

  test("a data row reads data repo not available when no data repo was read", () => {
    const unavailable =
      "data repo not available — run: capshelf data bind <path>";
    expect(
      describeRow(row({ state: "missing_upstream", source: "data" }), null),
    ).toBe(unavailable);
    expect(
      describeRow(
        row({ state: "missing_upstream", source: "data" }),
        "/data/repo",
      ),
    ).toBe("no longer in data repo");
    expect(
      describeRow(row({ state: "missing_upstream", source: "system" }), null),
    ).toBe("no longer bundled in CLI");
    expect(
      describeRow(row({ state: "missing_upstream", source: "remote" }), null),
    ).toBe("no longer in the upstream repository");
  });

  test("kept-local includes the reason when present", () => {
    expect(
      describeRow(
        row({ state: "kept-local", localReason: "forked" }),
        "/data/repo",
      ),
    ).toBe("kept local (forked)");
    expect(describeRow(row({ state: "kept-local" }), "/data/repo")).toBe(
      "kept local",
    );
  });

  test("drifted_local reports the current sha", () => {
    expect(
      describeRow(
        row({ state: "drifted_local", currentSha: "ff00" }),
        "/data/repo",
      ),
    ).toBe("drifted (current ff00)");
  });

  test("a sent change names the review state that status knows", () => {
    const drifted = (overrides: Partial<StatusRow>) =>
      describeRow(
        row({ state: "drifted_local", currentSha: "ff00", ...overrides }),
        "/data/repo",
      );
    const pull = (state: "open" | "merged" | "closed") => ({
      number: 42,
      state,
      url: "https://github.com/o/r/pull/42",
    });
    expect(drifted({ proposal: "sent" })).toBe(
      "drifted (current ff00) · sent for review",
    );
    expect(
      drifted({
        proposal: "sent",
        review: {
          pullRequest: pull("open"),
          merged: false,
          otherVersion: false,
        },
      }),
    ).toBe("drifted (current ff00) · waiting for review (#42)");
    expect(
      drifted({
        proposal: "sent",
        review: {
          pullRequest: pull("closed"),
          merged: false,
          otherVersion: false,
        },
      }),
    ).toBe("drifted (current ff00) · closed without a merge (#42)");
    expect(
      describeRow(
        row({
          state: "drifted_and_update",
          upstreamSha: "newsha",
          proposal: "merged",
        }),
        "/data/repo",
      ),
    ).toBe(
      "drifted + update available → newsha · merged — run: capshelf update skills/a",
    );
    expect(drifted({ proposal: "merged" })).toBe(
      "drifted (current ff00) · merged — run: capshelf update skills/a",
    );
    expect(
      drifted({
        proposal: "merged",
        review: {
          pullRequest: pull("merged"),
          merged: true,
          otherVersion: false,
        },
      }),
    ).toBe(
      "drifted (current ff00) · merged (#42) — run: capshelf update skills/a",
    );
    expect(
      drifted({
        proposal: "changed-since",
        review: {
          pullRequest: pull("open"),
          merged: false,
          otherVersion: true,
        },
      }),
    ).toBe(
      "drifted (current ff00) · changed again since you sent it (#42 waiting for review) · the review branch has another person's version",
    );
  });

  test("missing_source_commit names the unreachable pin", () => {
    expect(
      describeRow(
        row({
          state: "missing_source_commit",
          sourceCommit: "abc1234def5678",
        }),
        "/data/repo",
      ),
    ).toBe("locked sourceCommit abc1234 is not present in the data repo");
  });
});

describe("missing_source_commit guidance", () => {
  test("the row carries the re-pin fix", () => {
    const lines = formatStatusHuman({
      project: "/p",
      dataRepo: "/data",
      rows: [
        row({
          state: "missing_source_commit",
          name: "security-review",
          sourceCommit: "abc1234def5678",
        }),
      ],
      external: [],
      externalClaudePlugins: [],
      personalClaudeExternal: [],
    }).join("\n");
    expect(lines).toContain(
      "capshelf sync-data && capshelf update skills/security-review",
    );
    expect(lines).toContain(
      "if it only exists in another clone, fetch or push that clone first.",
    );
  });
});

describe("formatStatusHuman", () => {
  test("a project data row says the data repo is not available when none was read", () => {
    const missing = row({ name: "foo", state: "missing_upstream" });
    const render = (dataRepo: string | null): string =>
      formatStatusHuman({
        project: "/p",
        dataRepo,
        rows: [missing],
        external: [],
        externalClaudePlugins: [],
        personalClaudeExternal: [],
      }).join("\n");
    expect(render(null)).toContain("data repo not available");
    expect(render(null)).not.toContain("no longer in data repo");
    expect(render("/data/repo")).toContain("no longer in data repo");
  });

  test("reports nothing tracked when everything is empty", () => {
    expect(
      formatStatusHuman({
        project: "/p",
        dataRepo: null,
        rows: [],
        external: [],
        externalClaudePlugins: [],
        personalClaudeExternal: [],
      }),
    ).toEqual(["(no items tracked)"]);
  });

  test("renders a project header and row line", () => {
    const lines = formatStatusHuman({
      project: "/p",
      dataRepo: null,
      rows: [row({ scope: "project", name: "alpha", state: "ok" })],
      external: [],
      externalClaudePlugins: [],
      personalClaudeExternal: [],
    });
    expect(lines[0]).toBe("/p  (1 item)");
    expect(lines).toContain("project/");
    const rowLine = lines.find((l) => l.includes("data/skills/alpha"));
    expect(rowLine).toBeDefined();
    expect(rowLine).toContain("✓");
    expect(rowLine).toContain("up-to-date");
  });

  test("local section labels the data repo, or notes its absence", () => {
    const withRepo = formatStatusHuman({
      project: "/p",
      dataRepo: "/data/repo",
      rows: [row({ scope: "local", name: "beta" })],
      external: [],
      externalClaudePlugins: [],
      personalClaudeExternal: [],
    });
    expect(withRepo.some((l) => l.startsWith("local/  (from "))).toBe(true);

    const withoutRepo = formatStatusHuman({
      project: "/p",
      dataRepo: null,
      rows: [row({ scope: "local", name: "beta" })],
      external: [],
      externalClaudePlugins: [],
      personalClaudeExternal: [],
    });
    expect(withoutRepo.some((l) => l.includes("no data repo configured"))).toBe(
      true,
    );
  });

  test("renders remediation for every non-current needs state", () => {
    const lines = formatStatusHuman({
      project: "/p",
      dataRepo: "/data",
      rows: [
        row({ name: "stale", needsState: "update_available" }),
        row({ name: "legacy", needsState: "unknown" }),
        row({ name: "offline", needsState: "unavailable" }),
        row({ name: "current", needsState: "current" }),
      ],
      external: [],
      externalClaudePlugins: [],
      personalClaudeExternal: [],
    });

    expect(lines.filter((line) => line.includes("requirements"))).toEqual([
      "      requirements update available — run: capshelf update skills/stale",
      "      requirements snapshot unknown — run: capshelf update skills/legacy",
      "      requirements freshness unavailable",
    ]);
  });

  test("renders external skills.sh and Claude plugin sections", () => {
    const lines = formatStatusHuman({
      project: "/p",
      dataRepo: null,
      rows: [],
      external: [{ name: "ext", source: "acme/ext" }],
      externalClaudePlugins: [
        {
          id: "rev@co",
          name: "rev",
          marketplace: "co",
          scope: "project",
          enabled: true,
          settingsPath: "/p/.claude/settings.json",
        },
      ],
      personalClaudeExternal: [],
    });
    expect(lines).toContain("external/  (managed by skills.sh)");
    expect(
      lines.some((l) => l.includes("skills/ext") && l.includes("acme/ext")),
    ).toBe(true);
    expect(lines).toContain("external/  (Claude plugins)");
    // The external Claude marketplace plugin id collides with the `plugins`
    // kind, so the row is `claude-plugins/<id>`.
    expect(
      lines.some(
        (l) => l.includes("claude-plugins/rev@co") && l.includes("enabled"),
      ),
    ).toBe(true);
  });

  test("renders user-level skills and shadow annotations", () => {
    const claudePath = `${homedir()}/.claude/skills/alpha`;
    const codexPath = `${homedir()}/.agents/skills/beta`;
    const lines = formatUserSkillsHuman([
      {
        kind: "skills",
        name: "alpha",
        surface: "claude",
        path: claudePath,
        shadows: [{ scope: "project", source: "data" }],
      },
      {
        kind: "skills",
        name: "beta",
        surface: "codex",
        path: codexPath,
        shadows: [{ scope: "local", source: "data" }],
      },
    ]);

    expect(lines).toContain(
      "external/user/claude/  (Claude user-level skills)",
    );
    expect(lines).toContain("external/user/codex/  (Codex user-level skills)");
    expect(
      lines.indexOf("external/user/claude/  (Claude user-level skills)"),
    ).toBeLessThan(
      lines.indexOf("external/user/codex/  (Codex user-level skills)"),
    );
    expect(lines.some((line) => line.includes("skills/alpha"))).toBe(true);
    expect(lines.some((line) => line.includes("skills/beta"))).toBe(true);
    expect(lines.some((line) => line.includes("~/.claude/skills/alpha"))).toBe(
      true,
    );
    expect(lines.some((line) => line.includes("~/.agents/skills/beta"))).toBe(
      true,
    );
    expect(lines).toContain("      shadows project/data/skills/alpha");
    expect(lines).toContain(
      "      same name as local/data/skills/beta; Codex offers both",
    );
  });
});

describe("plugin row workspace trust (M8)", () => {
  test("an untrusted plugin row carries the hint, right after it", () => {
    const lines = formatStatusHuman({
      project: "/p",
      dataRepo: null,
      rows: [
        row({ kind: "plugins", name: "worker", claudeTrust: "untrusted" }),
      ],
      external: [],
      externalClaudePlugins: [],
      personalClaudeExternal: [],
    });
    const rowIndex = lines.findIndex((l) => l.includes("data/plugins/worker"));
    expect(rowIndex).toBeGreaterThanOrEqual(0);
    expect(lines[rowIndex + 1]).toBe(`      ${CLAUDE_TRUST_HINT}`);
  });

  test("a trusted or unknown plugin row prints no hint", () => {
    for (const claudeTrust of ["trusted", "unknown"] as const) {
      const lines = formatStatusHuman({
        project: "/p",
        dataRepo: null,
        rows: [row({ kind: "plugins", name: "worker", claudeTrust })],
        external: [],
        externalClaudePlugins: [],
        personalClaudeExternal: [],
      });
      expect(lines.some((l) => l.includes(CLAUDE_TRUST_HINT))).toBe(false);
    }
  });

  test("several untrusted plugin rows print the hint once, under the first", () => {
    const lines = formatStatusHuman({
      project: "/p",
      dataRepo: null,
      rows: [
        row({ kind: "plugins", name: "alpha", claudeTrust: "untrusted" }),
        row({ kind: "plugins", name: "beta", claudeTrust: "untrusted" }),
      ],
      external: [],
      externalClaudePlugins: [],
      personalClaudeExternal: [],
    });
    expect(lines.filter((l) => l.includes(CLAUDE_TRUST_HINT))).toHaveLength(1);
    const alphaIndex = lines.findIndex((l) => l.includes("data/plugins/alpha"));
    expect(lines[alphaIndex + 1]).toBe(`      ${CLAUDE_TRUST_HINT}`);
  });

  test("a non-plugin row's trust is never read, even if a caller sets it", () => {
    const lines = formatStatusHuman({
      project: "/p",
      dataRepo: null,
      rows: [{ ...row({ name: "alpha" }), claudeTrust: "untrusted" }],
      external: [],
      externalClaudePlugins: [],
      personalClaudeExternal: [],
    });
    expect(lines.some((l) => l.includes(CLAUDE_TRUST_HINT))).toBe(false);
  });
});
