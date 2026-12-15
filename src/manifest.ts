import { z } from "zod";
import { readFile } from "node:fs/promises";
import { ensureDir } from "./fs-utils";
import { rememberDocument, saveMergedDocument } from "./merged-save";
import { dirname } from "node:path";
import {
  clearInstallModeCache,
  DEFAULT_INSTALL_MODE,
  InstallModeSchema,
  manifestPath,
  manifestReadPath,
} from "./paths";
import type { InstallMode } from "./paths";
import { isConfigObject } from "./config-values";
import type { ConfigValue } from "./config-values";
import { assertFenceOrFederation, fenceFor } from "./manifest-fence";
import { normalizeRemoteUrl } from "./git";
import { isSafeItemName } from "./assert";
import { MANIFEST_FILE, METADATA_DIR, PRODUCT_NAME } from "./identity";
import type { ItemKind } from "./master";

export { hasShelvesKey } from "./manifest-fence";

// Manifest names are untrusted like lockfile names (e.g. `../../evil` reaching
// installedPath), so validate against the canonical rule.
const itemNameArray = z
  .array(
    z.string().refine(isSafeItemName, {
      message:
        "unsafe item name (must be non-empty, relative, no '..' segments, no leading '-')",
    }),
  )
  .default([]);

export const ManifestSchema = z
  .object({
    installMode: InstallModeSchema.default(DEFAULT_INSTALL_MODE),
    dataRepoUpstream: z
      .string()
      .optional()
      .refine(
        (value) =>
          value === undefined ||
          normalizeRemoteUrl(value, { allowFileUrls: true }) !== null,
        {
          message: "dataRepoUpstream must be a supported git remote URL",
        },
      ),
    dataRepo: z.never().optional(),
    skills: itemNameArray,
    plugins: itemNameArray,
    commands: z.array(z.string()).optional(),
    settings: itemNameArray,
    mcp: itemNameArray,
    codexConfig: itemNameArray,
    piExtensions: itemNameArray,
    subagents: itemNameArray,
  })
  .superRefine((manifest, ctx) => {
    if ((manifest.commands?.length ?? 0) > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["commands"],
        message:
          "commands are no longer managed by capshelf; convert them to skills under skills/<name>/SKILL.md",
      });
    }
  })
  .transform(
    ({ commands: _commands, dataRepo: _dataRepo, ...manifest }) => manifest,
  );

type ParsedManifest = z.infer<typeof ManifestSchema>;

export type Manifest = Omit<
  ParsedManifest,
  "piExtensions" | "subagents" | "plugins"
> & {
  installMode: InstallMode;
  piExtensions?: string[];
  subagents?: string[];
  plugins?: string[];
};

export function emptyManifest(): Manifest {
  return ManifestSchema.parse({});
}

export async function loadManifest(project: string): Promise<Manifest> {
  const p = manifestReadPath(project);
  if (!p) return emptyManifest();
  const parsed: ConfigValue = JSON.parse(await readFile(p, "utf-8"));
  if (p === manifestPath(project)) rememberDocument(p, parsed);
  // "shelves" is reserved for federation, except the plugin fence. Detect it
  // before zod parsing, because the non-strict schema would strip it and the
  // next save would silently delete the federation config or the fence.
  assertFenceOrFederation(p, parsed);
  if (isConfigObject(parsed)) delete parsed.shelves;
  const legacyDataRepo = legacyDataRepoOf(parsed);
  if (legacyDataRepo !== null) {
    throw new Error(
      `${p} uses the legacy dataRepo field.\n` +
        "  fix it manually, or migrate it directly with set-data:\n" +
        `    ${PRODUCT_NAME} set-data ${legacyDataRepo}\n` +
        "  manual steps:\n" +
        `    1. remove dataRepo from ${p}.\n` +
        "    2. point capshelf at that path:\n" +
        `         ${PRODUCT_NAME} set-data ${legacyDataRepo}\n` +
        `    3. optionally declare the upstream (commits to ${METADATA_DIR}/${MANIFEST_FILE}):\n` +
        `         ${PRODUCT_NAME} set-upstream <origin-url>`,
    );
  }
  return ManifestSchema.parse(parsed);
}

export async function loadManifestForDataBinding(project: string): Promise<{
  manifest: Manifest;
  legacyManifestPath: string | null;
}> {
  const p = manifestReadPath(project);
  if (!p) return { manifest: emptyManifest(), legacyManifestPath: null };
  const parsed: ConfigValue = JSON.parse(await readFile(p, "utf-8"));
  if (p === manifestPath(project)) rememberDocument(p, parsed);
  assertFenceOrFederation(p, parsed);
  if (isConfigObject(parsed)) delete parsed.shelves;
  if (!isConfigObject(parsed) || legacyDataRepoOf(parsed) === null) {
    return {
      manifest: ManifestSchema.parse(parsed),
      legacyManifestPath: null,
    };
  }
  const { dataRepo: _dataRepo, ...portable } = parsed;
  return {
    manifest: ManifestSchema.parse(portable),
    legacyManifestPath: p,
  };
}

export async function saveManifest(
  project: string,
  m: Manifest,
): Promise<void> {
  const p = manifestPath(project);
  await ensureDir(dirname(p), { root: project });
  await saveMergedDocument({
    project,
    path: p,
    ours: JSON.parse(serializeManifestDocument(JSON.parse(JSON.stringify(m)))),
    serialize: serializeManifestDocument,
  });
  // installMode may have changed, so drop the memoized value so later reads see
  // the new manifest.
  clearInstallModeCache(project);
}

/**
 * Validates and formats a manifest. The plugin fence is computed again, because
 * a merge can change the number of plugins.
 */
function serializeManifestDocument(document: ConfigValue): string {
  if (!isConfigObject(document)) throw new Error("manifest is not an object");
  const { shelves: _fence, ...rest } = document;
  const normalized = ManifestSchema.parse(rest);
  const out = { ...fenceFor(normalized.plugins?.length ?? 0), ...normalized };
  return `${JSON.stringify(out, null, 2)}\n`;
}

export function manifestNamesForKind(
  manifest: Manifest,
  kind: ItemKind,
): string[] {
  switch (kind) {
    case "skills":
      return manifest.skills;
    case "plugins":
      if (!manifest.plugins) manifest.plugins = [];
      return manifest.plugins;
    case "pi-extensions":
      if (!manifest.piExtensions) manifest.piExtensions = [];
      return manifest.piExtensions;
    case "settings":
      return manifest.settings;
    case "subagents":
      if (!manifest.subagents) manifest.subagents = [];
      return manifest.subagents;
    case "mcp":
      return manifest.mcp;
    case "codex-config":
      return manifest.codexConfig;
  }
}

export function addManifestName(
  manifest: Manifest,
  kind: ItemKind,
  name: string,
): void {
  const list = manifestNamesForKind(manifest, kind);
  if (!list.includes(name)) list.push(name);
}

export function removeManifestName(
  manifest: Manifest,
  kind: ItemKind,
  name: string,
): void {
  const list = manifestNamesForKind(manifest, kind);
  const index = list.indexOf(name);
  if (index !== -1) list.splice(index, 1);
}

const LegacyDataRepoProbe = z.object({
  dataRepo: z.string().min(1).optional(),
});

function legacyDataRepoOf(value: ConfigValue): string | null {
  const probe = LegacyDataRepoProbe.safeParse(value);
  return probe.success ? (probe.data.dataRepo ?? null) : null;
}
