/**
 * Settings of one user on one machine, outside every project and every data
 * repo. Today it holds the promote mode of each data repo, keyed by the
 * normalized upstream URL.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { atomicWriteFile } from "./fs-utils";
import { PRODUCT_NAME } from "./identity";

export type PromoteMode = "pr" | "direct";

export const PROMOTE_MODES: readonly PromoteMode[] = ["pr", "direct"];

const UserConfigSchema = z.object({
  promoteMode: z.record(z.enum(["pr", "direct"])).default({}),
});

type UserConfig = z.infer<typeof UserConfigSchema>;

export function userConfigPath(
  env: Record<string, string | undefined> = process.env,
): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && xdg.trim().length > 0 ? xdg : join(homedir(), ".config");
  return join(base, PRODUCT_NAME, "config.json");
}

async function loadUserConfig(path: string): Promise<UserConfig> {
  if (!existsSync(path)) return UserConfigSchema.parse({});
  return UserConfigSchema.parse(JSON.parse(await readFile(path, "utf-8")));
}

/**
 * A repo on disk has nobody to review a pull request, so it defaults to
 * direct. Every hosted repo defaults to a pull request.
 */
export function defaultPromoteMode(upstream: string): PromoteMode {
  return upstream.startsWith("file://") ? "direct" : "pr";
}

export function isPromoteMode(value: string): value is PromoteMode {
  return value === "pr" || value === "direct";
}

export async function promoteModeFor(
  upstream: string,
  path: string = userConfigPath(),
): Promise<{ mode: PromoteMode; source: "user" | "default" }> {
  const stored = (await loadUserConfig(path)).promoteMode[upstream];
  return stored === undefined
    ? { mode: defaultPromoteMode(upstream), source: "default" }
    : { mode: stored, source: "user" };
}

export async function setPromoteMode(
  upstream: string,
  mode: PromoteMode,
  path: string = userConfigPath(),
): Promise<void> {
  const config = await loadUserConfig(path);
  config.promoteMode[upstream] = mode;
  const root = dirname(path);
  await mkdir(root, { recursive: true });
  await atomicWriteFile(path, `${JSON.stringify(config, null, 2)}\n`, {
    root,
  });
}
