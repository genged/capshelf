/**
 * Creating a data repo for a first use: a bare repo on this machine, or an
 * empty GitHub repo. Capshelf makes the first commit, so the user types no
 * Git command.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { confirmationContext } from "./destructive-change";
import { CliError, PreconditionError } from "./errors";
import {
  normalizeRemoteUrl,
  repositoryFree,
  sourceRead,
  sourceWrite,
} from "./git";
import { PRODUCT_NAME } from "./identity";

export const DEFAULT_DATA_REPO_NAME = "agent-config";
const SEED_MESSAGE = "initialize shared agent config";

export function defaultLocalRepoDir(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const xdg = env.XDG_DATA_HOME;
  const base =
    xdg && xdg.trim().length > 0 ? xdg : join(homedir(), ".local", "share");
  return join(base, PRODUCT_NAME, "repos", `${name}.git`);
}

export function fileUpstream(path: string): string {
  const upstream = normalizeRemoteUrl(pathToFileURL(path).href, {
    allowFileUrls: true,
  });
  if (upstream === null) throw new Error(`cannot form a file URL for ${path}`);
  return upstream;
}

/**
 * The question goes through the one consent seam, so tests can answer it.
 * Without a terminal, or with `--json`, only `--yes` can answer.
 */
export async function confirmOrRefuse(input: {
  question: string;
  yes: boolean;
  json: boolean;
  refusal: string;
}): Promise<boolean> {
  if (input.yes) return true;
  const context = confirmationContext();
  if (input.json || !context.stdinIsTTY || !context.stderrIsTTY) {
    throw new PreconditionError(input.refusal, {
      hint: "rerun with --yes to allow it",
    });
  }
  const answer = await context.prompt(`${input.question} [y/N] `);
  return /^(y|yes)$/i.test(answer.trim());
}

export async function createLocalBareRepo(path: string): Promise<string> {
  if (existsSync(path) && (await readdir(path)).length > 0) {
    throw new PreconditionError(`the data repo path is not empty: ${path}`, {
      hint: "choose another path with --repo-dir",
    });
  }
  await mkdir(dirname(path), { recursive: true });
  const result = await repositoryFree(dirname(path), [
    "init",
    "--quiet",
    "--bare",
    "--initial-branch=main",
    path,
  ]);
  if (result.exitCode !== 0) {
    throw new CliError(`could not create the data repo: ${result.stderr}`);
  }
  return fileUpstream(path);
}

export async function runGh(args: string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  if (Bun.which("gh") === null) {
    return { exitCode: 127, stdout: "", stderr: "gh is not installed" };
  }
  const proc = Bun.spawn(["gh", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode: await proc.exited, stdout, stderr: stderr.trim() };
}

/** Returns the normalized upstream of the new repository. */
export async function createGithubRepo(input: {
  name: string;
  owner?: string;
  visibility: "private" | "public";
}): Promise<string> {
  const full = input.owner ? `${input.owner}/${input.name}` : input.name;
  const result = await runGh([
    "repo",
    "create",
    full,
    `--${input.visibility}`,
    "--description",
    "Shared coding-agent config, managed by capshelf",
  ]);
  if (result.exitCode !== 0) {
    throw new CliError(
      `could not create the GitHub repository ${full}: ${result.stderr || "gh failed"}`,
      {
        hint: "create an empty repository on GitHub, then run: capshelf init --data <url>",
      },
    );
  }
  const url = result.stdout
    .split(/\s+/)
    .find((word) => word.startsWith("https://"));
  const upstream = url ? normalizeRemoteUrl(url) : null;
  if (upstream === null) {
    throw new CliError(
      `gh created ${full} but printed no repository URL: ${result.stdout.trim()}`,
    );
  }
  return upstream;
}

export async function cloneHasCommit(clone: string): Promise<boolean> {
  return (
    (await sourceRead(clone, ["rev-parse", "--verify", "--quiet", "HEAD"]))
      .exitCode === 0
  );
}

/**
 * An empty upstream has no commit to pin. Make the first commit on `main` and
 * push it, so every later command finds a usable history.
 */
export async function seedEmptyClone(clone: string): Promise<void> {
  const steps: string[][] = [
    ["symbolic-ref", "HEAD", "refs/heads/main"],
    ["commit", "--quiet", "--allow-empty", "-m", SEED_MESSAGE],
    ["push", "--quiet", "-u", "origin", "main"],
  ];
  for (const args of steps) {
    const result = await sourceWrite(clone, args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    if (result.exitCode !== 0) {
      throw new CliError(
        `could not make the first commit in the data repo (git ${args[0]}): ${result.stderr}`,
      );
    }
  }
}
