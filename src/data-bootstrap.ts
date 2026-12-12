import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { CliError, PreconditionError } from "./errors";
import {
  cloneRepository,
  sourceRead,
  isGitWorkTreeRoot,
  normalizeRemoteUrl,
  originRemoteUrl,
} from "./git";
import { PRODUCT_NAME } from "./identity";
import { homeRelative, normalizePath } from "./paths";

/**
 * For `init`, a remote `--data` URL is bootstrap input only: it is cloned once,
 * and every later command uses the local writable clone.
 */
export type ResolvedDataInput =
  | { kind: "local-path"; path: string }
  | {
      kind: "remote-bootstrap";
      url: string;
      upstream: string;
      clonePath: string;
    };

export interface ResolveDataInputOptions {
  cwd?: string;
  dataDir?: string;
  env?: Record<string, string | undefined>;
}

const REMOTE_URL_SCHEMES = /^(https?|ssh|git|file):\/\//i;
const SCP_LIKE_REMOTE = /^git@[^:/]+:.+/;

export function isRemoteDataUrl(input: string): boolean {
  const trimmed = input.trim();
  return SCP_LIKE_REMOTE.test(trimmed) || REMOTE_URL_SCHEMES.test(trimmed);
}

const URL_SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const SSH_USER_AT = /^[A-Za-z0-9._-]+@/;

function hasUserinfoMarker(text: string): boolean {
  return text.includes("@") || text.toLowerCase().includes("%40");
}

function carriesCredential(input: string): boolean {
  let normalized = "";
  for (const char of input) {
    const code = char.charCodeAt(0);
    if (code > 0x20 && code !== 0x7f) normalized += char;
  }
  const scheme = URL_SCHEME.exec(normalized);
  if (!scheme) return false;
  const rest = normalized.slice(scheme[0].length);
  const afterSlashes = /^file:\/\//i.test(normalized)
    ? rest.slice(2)
    : rest.replace(/^[/\\]+/, "");
  const slash = afterSlashes.indexOf("/");
  const authority = slash === -1 ? afterSlashes : afterSlashes.slice(0, slash);
  if (!hasUserinfoMarker(authority)) return false;
  return !isPlainSshAuthority(input);
}

// Git reads the raw text, so a space or control character in the authority can hide a password.
function isPlainSshAuthority(input: string): boolean {
  if (!/^ssh:\/\//i.test(input)) return false;
  const rest = input.slice("ssh://".length);
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const user = SSH_USER_AT.exec(authority);
  if (!user) return false;
  const host = authority.slice(user[0].length);
  if (host.length === 0 || host.includes("@") || host.includes("\\"))
    return false;
  if (host.toLowerCase().includes("%40")) return false;
  for (const char of host) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function resolveDataInput(
  input: string,
  opts: ResolveDataInputOptions = {},
): ResolvedDataInput {
  const cwd = opts.cwd ?? process.cwd();
  const trimmed = input.trim();
  if (trimmed.length === 0) throw rejectDataInput(input);
  if (carriesCredential(trimmed)) throw rejectCredentialUrl();

  if (isRemoteDataUrl(trimmed)) {
    const upstream = normalizeRemoteUrl(trimmed, { allowFileUrls: true });
    if (!upstream) throw rejectDataInput(input);
    const clonePath = opts.dataDir
      ? normalizePath(opts.dataDir, cwd)
      : defaultClonePath(upstream, opts.env ?? process.env);
    return { kind: "remote-bootstrap", url: trimmed, upstream, clonePath };
  }

  if (
    hasExplicitPathPrefix(trimmed) ||
    existsSync(normalizePath(trimmed, cwd))
  ) {
    return { kind: "local-path", path: normalizePath(trimmed, cwd) };
  }

  throw rejectDataInput(input);
}

export function defaultClonePath(
  upstream: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const xdg = env.XDG_DATA_HOME;
  const base =
    xdg && xdg.trim().length > 0 ? xdg : join(homedir(), ".local", "share");
  return join(base, PRODUCT_NAME, "data", ...dataCloneSegments(upstream));
}

/**
 * A file:// upstream gets a short name plus a hash of its full path, so a
 * status line stays readable and two repos with one name do not collide.
 * Every other upstream mirrors its host and path.
 */
function dataCloneSegments(upstream: string): string[] {
  if (!upstream.startsWith("file://")) return cloneRelativeSegments(upstream);
  const path = new URL(upstream).pathname.replace(/\/+$/, "");
  const name = basename(path).replace(/\.git$/, "") || "data";
  const hash = createHash("sha256").update(upstream).digest("hex").slice(0, 8);
  return ["local", `${name}-${hash}`];
}

/**
 * Shared with the remote-skill cache so one upstream never lands in two
 * differently shaped paths.
 */
export function cloneRelativeSegments(upstream: string): string[] {
  const url = new URL(upstream);
  // Sanitize `:` from a non-default port so the segment is a plain directory
  // name.
  const host = (url.host.toLowerCase() || "localhost").replace(":", "_");
  const segments = url.pathname.split("/").filter(Boolean);
  return [host, ...segments];
}

function hasExplicitPathPrefix(input: string): boolean {
  if (input.startsWith("/") || input === "~" || input.startsWith("~/")) {
    return true;
  }
  return (
    input === "." ||
    input === ".." ||
    input.startsWith("./") ||
    input.startsWith("../")
  );
}

export interface EnsureCloneResult {
  cloned: boolean;
}

/**
 * Wording travels as labels because the validator is shared with the
 * remote-skill cache but the repair advice differs.
 */
export interface ClonePathLabels {
  subject: string;
  repair: string;
  partialClone: string;
  cloneFailedSubject: string;
  cloneFailedAdvice: string;
}

const DATA_REPO_CLONE_LABELS: ClonePathLabels = {
  subject: "data repo cache path",
  repair: `use an explicit local path with:\n  ${PRODUCT_NAME} init --data <local-path>`,
  partialClone:
    "the clone may be partial or corrupted; remove it and retry, or",
  cloneFailedSubject: "data repo",
  cloneFailedAdvice: `fix the URL, authenticate with Git, or clone manually and run:\n  ${PRODUCT_NAME} init --data <local-path>`,
};

/** Never fetches or pulls: after bootstrap the clone is user-owned state. */
export async function ensureClone(
  url: string,
  clonePath: string,
  upstream: string,
  labels: Partial<ClonePathLabels> = {},
): Promise<EnsureCloneResult> {
  const {
    subject,
    repair,
    partialClone,
    cloneFailedSubject,
    cloneFailedAdvice,
  } = {
    ...DATA_REPO_CLONE_LABELS,
    ...labels,
  };
  if (await cloneTargetAbsent(clonePath)) {
    await mkdir(dirname(clonePath), { recursive: true });
    const clone = await cloneRepository(dirname(clonePath), url, clonePath);
    if (clone.exitCode !== 0) {
      throw new CliError(
        cloneFailedMessage(
          url,
          clone.stderr,
          cloneFailedSubject,
          cloneFailedAdvice,
        ),
        {},
      );
    }
    return { cloned: true };
  }

  if (!(await isGitWorkTreeRoot(clonePath))) {
    throw new PreconditionError(
      `${subject} already exists but is not a git working tree.\n\n` +
        "path:\n" +
        `  ${homeRelative(clonePath)}\n\n` +
        repair,
    );
  }

  const origin = await originRemoteUrl(clonePath);
  const normalizedOrigin = origin
    ? normalizeRemoteUrl(origin, { allowFileUrls: true })
    : null;
  if (normalizedOrigin !== upstream) {
    const found = normalizedOrigin ?? origin?.trim() ?? "(no origin remote)";
    throw new PreconditionError(
      `${subject} already exists but points at a different upstream.\n\n` +
        "path:\n" +
        `  ${homeRelative(clonePath)}\n\n` +
        "expected:\n" +
        `  ${upstream}\n\n` +
        "found:\n" +
        `  ${found}\n\n` +
        repair,
    );
  }

  // A killed clone can leave origin configured with no commit checked out.
  const head = await sourceRead(clonePath, ["rev-parse", "--verify", "HEAD"]);
  if (head.exitCode !== 0) {
    throw new PreconditionError(
      `${subject} already exists but has no usable HEAD commit.\n\n` +
        "path:\n" +
        `  ${homeRelative(clonePath)}\n\n` +
        `${partialClone}\n` +
        repair,
    );
  }

  return { cloned: false };
}

/** `git clone` accepts an existing empty directory, so it counts as absent. */
async function cloneTargetAbsent(clonePath: string): Promise<boolean> {
  if (!existsSync(clonePath)) return true;
  try {
    return (await readdir(clonePath)).length === 0;
  } catch {
    return false;
  }
}

function cloneFailedMessage(
  url: string,
  stderr: string,
  subject: string,
  advice: string,
): string {
  const reported = stderr.length > 0 ? stderr : "(no output)";
  const indented = reported
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
  return (
    `failed to clone ${subject}:\n` +
    `  ${url}\n\n` +
    "git reported:\n" +
    `${indented}\n\n` +
    advice
  );
}

function rejectCredentialUrl(): PreconditionError {
  return new PreconditionError(
    "the data URL carries a credential; remove it and authenticate with Git instead",
    {
      hint:
        "git clone would store the URL in the clone's .git/config; " +
        "use a URL without a user name or password and let the git " +
        "credential helper supply the credential",
    },
  );
}

function rejectDataInput(input: string): PreconditionError {
  const echo = hasUserinfoMarker(input) ? "" : `: ${input}`;
  return new PreconditionError(
    `data must be a local path or supported git remote URL${echo}`,
    {
      hint:
        "shorthand like owner/repo or github:owner/repo is not supported; " +
        "pass a full remote data repo URL such as https://github.com/owner/repo, " +
        "git@github.com:owner/repo.git, or ssh://git@github.com/owner/repo.git",
    },
  );
}
