/**
 * A fragment edited in the project's own output file, such as
 * `.claude/settings.json`. The new source of each of the fragment's files is
 * its locked value with the changes that it alone owns, plus any `--pick`
 * paths.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { stableStringifyConfig } from "./config-values";
import type { ConfigObject } from "./config-values";
import { PreconditionError } from "./errors";
import {
  applyFragmentChanges,
  attributeOutputChanges,
  describeChange,
} from "./fragment-attribution";
import type { FragmentChange } from "./fragment-attribution";
import {
  fragmentOutputSpec,
  fragmentValuesForTarget,
  loadFragmentSourcesAtCommit,
  presentSources,
} from "./fragments";
import type { FragmentSource } from "./fragments";
import { dataKey } from "./lock";
import type { Lock } from "./lock";
import type { Manifest } from "./manifest";
import type { FragmentItemKind } from "./master";

export interface FragmentSourceEdit {
  source: FragmentSource;
  /** The new source text, in the source file's own format. */
  text: string;
  value: ConfigObject;
  changes: FragmentChange[];
}

export interface FragmentProjectEdits {
  edits: FragmentSourceEdit[];
  /** Changes that several fragments own, so the owner is not clear. */
  ambiguous: FragmentChange[];
}

export async function fragmentProjectEdits(input: {
  project: string;
  dataRepo: string;
  manifest: Manifest;
  lock: Lock;
  kind: FragmentItemKind;
  name: string;
  /** Dotted output paths whose values join this fragment. */
  picks?: readonly string[];
}): Promise<FragmentProjectEdits> {
  const { project, dataRepo, manifest, lock, kind, name } = input;
  const entry = lock.items[dataKey(kind, name)];
  if (entry?.source !== "data") return { edits: [], ambiguous: [] };
  const loaded = await loadFragmentSourcesAtCommit({
    dataRepo,
    kind,
    name,
    commit: entry.sourceCommit,
    manifest,
  });
  const picks = (input.picks ?? []).map((pick) => pick.split("."));
  const edits: FragmentSourceEdit[] = [];
  const ambiguous: FragmentChange[] = [];
  for (const source of presentSources(loaded.presence)) {
    const value = loaded.values.get(source.relPath);
    if (value === undefined) continue;
    const spec = fragmentOutputSpec(source.target);
    const outputPath = spec.outputPath(project);
    if (!existsSync(outputPath)) continue;
    const current = spec.parse(
      await readFile(outputPath, "utf-8"),
      relative(project, outputPath),
    );
    const fragments = await fragmentValuesForTarget({
      dataRepo,
      manifest,
      lock,
      target: source.target,
    });
    const mine = attributeOutputChanges(current, fragments).filter((change) =>
      change.owners.includes(source.relPath),
    );
    ambiguous.push(...mine.filter((change) => change.owners.length > 1));
    const sole = mine.filter((change) => change.owners.length === 1);
    const next = applyFragmentChanges({
      value,
      changes: sole,
      picks,
      current,
      others: fragments.filter(
        (fragment) => fragment.source.relPath !== source.relPath,
      ),
    });
    if (stableStringifyConfig(next) === stableStringifyConfig(value)) continue;
    edits.push({
      source,
      value: next,
      text: spec.stringify(next),
      changes: sole,
    });
  }
  return { edits, ambiguous };
}

export function ambiguousEditError(
  kind: FragmentItemKind,
  name: string,
  ambiguous: readonly FragmentChange[],
): PreconditionError {
  const lines = ambiguous.map(
    (change) => `  ${describeChange(change)} (in ${change.owners.join(", ")})`,
  );
  return new PreconditionError(
    `not promoting ${kind}/${name} — these values come from more than one fragment, so the owner is not clear:\n${lines.join("\n")}`,
    {
      hint: "undo the change in the project file, or remove the value from all but one fragment first",
    },
  );
}
