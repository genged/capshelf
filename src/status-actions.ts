/**
 * Every command must run as printed from the project root, with arguments
 * quoted by `shellArg`, because the web UI shows them verbatim.
 */
import { capshelfCommandPrefix, shellArg } from "./paths";
import { allCanonicalItemRelPaths, isCopyDirectoryItemKind } from "./master";
import type { StatusRow } from "./status-core";

export interface StatusAction {
  command: string;
  purpose: string;
}

export interface StatusActionOptions {
  dataOverride?: string;
  dataRepo?: string | null;
}

export function actionsForRow(
  row: StatusRow,
  options: StatusActionOptions = {},
): StatusAction[] {
  const prefix = capshelfCommandPrefix(options.dataOverride);
  const ref = shellArg(`${row.kind}/${row.name}`);
  const local = row.scope === "local" ? " --local" : "";
  const verb = (name: string, extra = ""): string =>
    `${prefix} ${name} ${ref}${local}${extra}`;
  const out: StatusAction[] = [];
  const add = (command: string, purpose: string): void => {
    if (out.some((action) => action.command === command)) return;
    out.push({ command, purpose });
  };
  const shelfEdit = (): void => {
    if (!options.dataRepo) return;
    const repo = shellArg(options.dataRepo);
    const paths = allCanonicalItemRelPaths(row.kind, row.name)
      .map(shellArg)
      .join(" ");
    add(
      `git -C ${repo} status --short -- ${paths}`,
      "Show the uncommitted edit in the data repo.",
    );
    add(
      `git -C ${repo} add -- ${paths} && git -C ${repo} commit`,
      "Commit the data repo edit, then run status again.",
    );
  };
  const system = row.source === "system";

  // Remote rows get their own branch because `promote`, `keep-local`, and
  // `revert` all refuse for them, so listing those would be dead ends.
  if (row.source === "remote") {
    // No `--local` suffix: every remote row is local scope and `share` has no
    // such flag, so the printed command must omit it to run as printed.
    const remoteVerb = (name: string, extra = ""): string =>
      `${prefix} ${name} ${ref}${extra}`;
    const adopt = remoteVerb("share", " --adopt");
    if (row.remote?.alsoTrackedInShelf === true) {
      add(adopt, "Finish the adopt that left the skill with two owners.");
    }
    switch (row.state) {
      case "update_available":
        add(
          remoteVerb("update"),
          "Take the newer upstream content. It asks first.",
        );
        break;
      case "drifted_local":
        add(adopt, "Keep the edit by taking ownership.");
        add(remoteVerb("apply"), "Discard the edit and restore the pin.");
        break;
      case "drifted_and_update":
        add(
          remoteVerb("update", " --merge"),
          "Merge the upstream change into the local edit.",
        );
        add(remoteVerb("update"), "Take the upstream version over the edit.");
        add(adopt, "Keep the edit by taking ownership.");
        break;
      case "missing_installed":
      case "missing_output":
      case "output_drift":
        add(remoteVerb("apply"), "Reinstall from the cached pin.");
        break;
      case "missing_source_commit":
        // With the cache gone, `apply` has nothing to reinstall from and
        // refuses; only the fetch restores it.
        add(
          `${prefix} status --check-upstream`,
          "Re-create the clone cache this machine no longer has.",
        );
        break;
      case "missing_upstream":
        add(
          remoteVerb("rm"),
          "Remove it. The upstream repository no longer has it.",
        );
        break;
      default:
        break;
    }
    return out;
  }

  // A change this project sent for review: what to run depends on the
  // review, not only on the drift (src/owned-proposals.ts sentState).
  const proposal = system ? undefined : row.proposal;
  if (proposal === "merged") {
    add(verb("update"), "Take the merged version. It holds your change.");
    return out;
  }
  const sent = proposal === "sent";
  const later = proposal === "changed-since";
  // "keep the edit …" becomes a sentence about a declined or closed review.
  const declined = (action: string): string =>
    row.review?.pullRequest?.state === "closed"
      ? `The pull request was closed without a merge. ${action[0]!.toUpperCase()}${action.slice(1)}`
      : `If the pull request is declined, ${action}`;
  if (sent) {
    add(
      `${prefix} status ${ref} --check-upstream`,
      "See whether the pull request is open, merged, or closed.",
    );
  }
  const promote = (extra: string, purpose: string): void => {
    if (sent) return;
    add(
      verb("promote", extra),
      later ? "Add the later edit to the pull request." : purpose,
    );
  };
  const keepLocal = (): void =>
    add(
      verb("keep-local"),
      sent
        ? declined("keep the edit in this project.")
        : "Keep the edit as intended divergence.",
    );
  const revert = (): void =>
    add(
      verb("revert"),
      sent
        ? declined("discard the edit and restore the pin.")
        : "Discard the edit and restore the pin.",
    );

  switch (row.state) {
    case "ok":
    case "source_filtered":
      break;
    case "update_available":
      add(
        verb("update"),
        system
          ? "Re-pin to the version bundled in this CLI."
          : "Take the shelf version.",
      );
      break;
    case "drifted_local":
      if (system) {
        add(
          verb("revert"),
          "Discard the edit and restore the bundled content.",
        );
        break;
      }
      promote("", "Publish the edit to the shelf.");
      keepLocal();
      revert();
      break;
    case "drifted_and_update":
      if (isCopyDirectoryItemKind(row.kind) && !system) {
        add(
          verb("update", " --merge"),
          "Merge the shelf change into the local edit.",
        );
      }
      add(
        verb("update"),
        "Take the shelf version. The command asks before it overwrites the edit.",
      );
      if (!system) {
        promote(
          " --stale-ok",
          "Publish the local edit over the newer shelf version.",
        );
        keepLocal();
      }
      revert();
      break;
    case "missing_installed":
      add(verb("apply"), "Materialize the pinned content.");
      break;
    case "missing_output":
    case "output_drift":
      if ((row.fragmentEdits?.length ?? 0) > 0) {
        promote("", "Publish the values this project changed.");
      }
      add(verb("apply"), "Rewrite the generated output from the pin.");
      break;
    case "missing_source_commit":
      add(
        `${prefix} data sync && ${verb("update")}`,
        "Fetch the shelf, then re-pin to a commit the clone can reach.",
      );
      break;
    case "missing_upstream":
      if (!system && options.dataRepo === null) {
        return out;
      }
      add(
        verb("rm"),
        system
          ? "Remove the item. This CLI no longer bundles it."
          : "Remove the item. The shelf no longer has it.",
      );
      break;
    case "upstream_dirty":
    case "source_dirty":
      shelfEdit();
      break;
    case "drifted_and_upstream_dirty":
      shelfEdit();
      add(verb("keep-local"), "Keep the edit as intended divergence.");
      add(verb("revert"), "Discard the edit and restore the pin.");
      break;
    case "source_dirty_and_output_drift":
      shelfEdit();
      add(verb("apply"), "Rewrite the generated output from the pin.");
      break;
    case "kept-local":
      add(
        verb("keep-local", " --unset"),
        "Resume reconciliation of this item.",
      );
      add(verb("revert"), "Restore the pin. The marker stays set.");
      break;
  }

  if (
    row.source === "data" &&
    (row.needsState === "update_available" || row.needsState === "unknown")
  ) {
    add(
      verb("update"),
      row.needsState === "unknown"
        ? "Record the requirements snapshot the lock does not have."
        : "Take the shelf's changed requirements declaration.",
    );
  }
  return out;
}
