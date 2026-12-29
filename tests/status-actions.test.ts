import { describe, expect, test } from "bun:test";
import { actionsForRow } from "../src/status-actions";
import type { State, StatusRow } from "../src/status-core";

function row(overrides: Partial<StatusRow> & { state: State }): StatusRow {
  return {
    scope: "project",
    source: "data",
    kind: "skills",
    name: "security-review",
    lockedSha: "a".repeat(64),
    currentSha: "a".repeat(64),
    upstreamSha: "a".repeat(64),
    ...overrides,
  };
}

const commands = (actions: ReturnType<typeof actionsForRow>): string[] =>
  actions.map((action) => action.command);

describe("actionsForRow", () => {
  test("an up-to-date row has nothing to run", () => {
    expect(actionsForRow(row({ state: "ok" }))).toEqual([]);
  });

  test("update available offers update, with --local for local scope", () => {
    expect(commands(actionsForRow(row({ state: "update_available" })))).toEqual(
      ["capshelf update skills/security-review"],
    );
    expect(
      commands(
        actionsForRow(row({ state: "update_available", scope: "local" })),
      ),
    ).toEqual(["capshelf update skills/security-review --local"]);
  });

  test("drift offers promote, keep-local, and revert, in that order", () => {
    expect(commands(actionsForRow(row({ state: "drifted_local" })))).toEqual([
      "capshelf promote skills/security-review",
      "capshelf keep-local skills/security-review",
      "capshelf revert skills/security-review",
    ]);
  });

  test("a merged change offers only update", () => {
    for (const state of ["drifted_local", "drifted_and_update"] as const) {
      const actions = actionsForRow(row({ state, proposal: "merged" }));
      expect(commands(actions)).toEqual([
        "capshelf update skills/security-review",
      ]);
      expect(actions[0]?.purpose).toBe(
        "Take the merged version. It holds your change.",
      );
    }
  });

  test("a change sent for review offers no promote, and checks the review first", () => {
    const actions = actionsForRow(
      row({ state: "drifted_local", proposal: "sent" }),
    );
    expect(commands(actions)).toEqual([
      "capshelf status skills/security-review --check-upstream",
      "capshelf keep-local skills/security-review",
      "capshelf revert skills/security-review",
    ]);
    expect(actions[2]?.purpose).toBe(
      "If the pull request is declined, discard the edit and restore the pin.",
    );

    const withUpdate = commands(
      actionsForRow(row({ state: "drifted_and_update", proposal: "sent" })),
    );
    expect(withUpdate[0]).toBe(
      "capshelf status skills/security-review --check-upstream",
    );
    expect(withUpdate.some((command) => command.includes("promote"))).toBe(
      false,
    );
  });

  test("a closed pull request says so in the choices", () => {
    const actions = actionsForRow(
      row({
        state: "drifted_local",
        proposal: "sent",
        review: {
          pullRequest: {
            number: 42,
            state: "closed",
            url: "https://github.com/o/r/pull/42",
          },
          merged: false,
          otherVersion: false,
        },
      }),
    );
    expect(actions.map((action) => action.purpose)).toContain(
      "The pull request was closed without a merge. Discard the edit and restore the pin.",
    );
  });

  test("a change made after the send is added to the pull request", () => {
    const actions = actionsForRow(
      row({ state: "drifted_local", proposal: "changed-since" }),
    );
    expect(actions[0]).toEqual({
      command: "capshelf promote skills/security-review",
      purpose: "Add the later edit to the pull request.",
    });
  });

  test("fragment values that were sent are not offered for promote again", () => {
    const fragment = (proposal: "sent" | "changed-since") =>
      commands(
        actionsForRow(
          row({
            state: "output_drift",
            kind: "settings",
            name: "base",
            fragmentEdits: ["permissions.allow"],
            proposal,
          }),
        ),
      );
    expect(fragment("sent")).not.toContain("capshelf promote settings/base");
    expect(fragment("changed-since")).toContain(
      "capshelf promote settings/base",
    );
  });

  test("a drifted system item can only be reverted", () => {
    expect(
      commands(
        actionsForRow(
          row({ state: "drifted_local", source: "system", name: "capshelf" }),
        ),
      ),
    ).toEqual(["capshelf revert skills/capshelf"]);
  });

  test("drift plus update offers --merge for copy items only", () => {
    const skill = commands(actionsForRow(row({ state: "drifted_and_update" })));
    expect(skill[0]).toBe("capshelf update skills/security-review --merge");
    expect(skill).toContain(
      "capshelf promote skills/security-review --stale-ok",
    );
    const fragment = commands(
      actionsForRow(
        row({ state: "drifted_and_update", kind: "settings", name: "base" }),
      ),
    );
    expect(fragment[0]).toBe("capshelf update settings/base");
    expect(fragment.some((command) => command.includes("--merge"))).toBe(false);
  });

  test("missing content and drifted output both run apply", () => {
    expect(
      commands(actionsForRow(row({ state: "missing_installed" }))),
    ).toEqual(["capshelf apply skills/security-review"]);
    expect(
      commands(
        actionsForRow(row({ state: "output_drift", kind: "mcp", name: "gh" })),
      ),
    ).toEqual(["capshelf apply mcp/gh"]);
  });

  test("a missing source commit re-pins after a sync", () => {
    expect(
      commands(actionsForRow(row({ state: "missing_source_commit" }))),
    ).toEqual(["capshelf data sync && capshelf update skills/security-review"]);
  });

  test("a dirty shelf names git commands in the data repo", () => {
    const actions = actionsForRow(
      row({ state: "source_dirty", kind: "mcp", name: "gh" }),
      { dataRepo: "/home/me/shelf" },
    );
    expect(commands(actions)).toEqual([
      "git -C /home/me/shelf status --short -- mcp/gh/claude.json mcp/gh/codex.toml",
      "git -C /home/me/shelf add -- mcp/gh/claude.json mcp/gh/codex.toml && git -C /home/me/shelf commit",
    ]);
    expect(
      actionsForRow(row({ state: "upstream_dirty" }), { dataRepo: null }),
    ).toEqual([]);
  });

  test("a missing upstream data row offers rm only when a data repo was read", () => {
    const missing = row({ state: "missing_upstream" });
    expect(actionsForRow(missing, { dataRepo: null })).toEqual([]);
    expect(
      actionsForRow(row({ state: "missing_upstream", needsState: "unknown" }), {
        dataRepo: null,
      }),
    ).toEqual([]);
    expect(
      commands(actionsForRow(missing, { dataRepo: "/data/repo" })),
    ).toEqual(["capshelf rm skills/security-review"]);
    expect(commands(actionsForRow(missing))).toEqual([
      "capshelf rm skills/security-review",
    ]);
    expect(
      commands(
        actionsForRow(row({ state: "missing_upstream", source: "system" }), {
          dataRepo: null,
        }),
      ),
    ).toEqual(["capshelf rm skills/security-review"]);
  });

  test("kept-local offers --unset and revert", () => {
    expect(
      commands(actionsForRow(row({ state: "kept-local", local: true }))),
    ).toEqual([
      "capshelf keep-local skills/security-review --unset",
      "capshelf revert skills/security-review",
    ]);
  });

  test("a requirements change adds update once", () => {
    const actions = actionsForRow(
      row({ state: "update_available", needsState: "update_available" }),
    );
    expect(commands(actions)).toEqual([
      "capshelf update skills/security-review",
    ]);
    const okRow = actionsForRow(row({ state: "ok", needsState: "unknown" }));
    expect(commands(okRow)).toEqual(["capshelf update skills/security-review"]);
    expect(okRow[0]?.purpose).toMatch(/snapshot/);
  });

  test("quotes names the shell would expand and repeats --data", () => {
    const actions = actionsForRow(
      row({ state: "update_available", kind: "settings", name: "$(whoami)" }),
      { dataOverride: "/tmp/my shelf" },
    );
    expect(commands(actions)).toEqual([
      "capshelf --data '/tmp/my shelf' update 'settings/$(whoami)'",
    ]);
  });
});

describe("actionsForRow for a remote skill", () => {
  const remoteRow = (overrides: Partial<StatusRow> & { state: State }) =>
    row({
      scope: "local",
      source: "remote",
      name: "pdf",
      remote: {
        upstream: "https://github.com/anthropics/skills",
        ref: "main",
        subpath: "skills/pdf",
        lastChecked: null,
        upstreamHead: null,
        cachePresent: true,
        alsoTrackedInShelf: false,
      },
      ...overrides,
    });

  test("an up-to-date remote skill has nothing to run", () => {
    expect(actionsForRow(remoteRow({ state: "ok" }))).toEqual([]);
  });

  test("a drifted remote skill is adopted or reapplied, never promoted", () => {
    const actions = commands(
      actionsForRow(remoteRow({ state: "drifted_local" })),
    );
    expect(actions).toEqual([
      "capshelf share skills/pdf --adopt",
      "capshelf apply skills/pdf",
    ]);
    expect(actions.join(" ")).not.toContain("promote");
    expect(actions.join(" ")).not.toContain("keep-local");
    expect(actions.join(" ")).not.toContain("revert");
  });

  test("a drifted remote skill with an update offers the merge first", () => {
    expect(
      commands(actionsForRow(remoteRow({ state: "drifted_and_update" }))),
    ).toEqual([
      "capshelf update skills/pdf --merge",
      "capshelf update skills/pdf",
      "capshelf share skills/pdf --adopt",
    ]);
  });

  test("an update available offers the update alone", () => {
    expect(
      commands(actionsForRow(remoteRow({ state: "update_available" }))),
    ).toEqual(["capshelf update skills/pdf"]);
  });

  test("a remote skill gone upstream offers removal, never a shelf command", () => {
    const actions = commands(
      actionsForRow(remoteRow({ state: "missing_upstream" })),
    );
    expect(actions).toEqual(["capshelf rm skills/pdf"]);
  });

  test("an absent clone cache offers the fetch, not the apply that refuses", () => {
    const actions = commands(
      actionsForRow(remoteRow({ state: "missing_source_commit" })),
    );
    expect(actions).toEqual(["capshelf status --check-upstream"]);
    expect(actions.join(" ")).not.toContain("sync-data");
  });

  test("an unfinished adopt names the command that completes it", () => {
    const actions = commands(
      actionsForRow(
        remoteRow({
          state: "ok",
          remote: {
            upstream: "https://github.com/anthropics/skills",
            ref: "main",
            subpath: "skills/pdf",
            lastChecked: null,
            upstreamHead: null,
            cachePresent: true,
            alsoTrackedInShelf: true,
          },
        }),
      ),
    );
    expect(actions).toEqual(["capshelf share skills/pdf --adopt"]);
  });

  test("a remote skill never gets the needs-update action", () => {
    expect(
      commands(
        actionsForRow(
          remoteRow({ state: "ok", needsState: "update_available" }),
        ),
      ),
    ).toEqual([]);
  });
});
