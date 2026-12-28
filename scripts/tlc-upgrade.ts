/**
 * Looks for a new build of the TLC jar that `tla/models.json` pins. TLC
 * rebuilds the jar of its release on each commit to its master branch, so the
 * pin names a copy on a release of this repository. See docs/testing.md,
 * "The model layer".
 *
 *   bun scripts/tlc-upgrade.ts            open a pull request for a new build
 *   bun scripts/tlc-upgrade.ts --dry-run  check and print, change nothing
 *   bun scripts/tlc-upgrade.ts --local    copy a new build to a release, and
 *                                         write the pin to tla/models.json
 *
 * Needs `gh` with GH_TOKEN, `git`, and `unzip`. GITHUB_REPOSITORY names this
 * repository (default genged/capshelf). The weekly workflow
 * `.github/workflows/tlc-upgrade.yml` runs it.
 *
 * Exit 0: no new build, or the pull request is open. Exit 1: the new jar
 * failed a check, or a command failed.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const ROOT = join(import.meta.dir, "..");
const MODELS = join(ROOT, "tla", "models.json");
const UPSTREAM = "tlaplus/tlaplus";
const BRANCH_PREFIX = "tlc-upgrade/";
const JAR = "tla2tools.jar";

export interface Pin {
  version: string;
  commit: string;
  url: string;
  sha256: string;
}

const PinSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  // A pin from before this script has no commit and no url.
  commit: z.string().optional(),
  url: z.string().optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const ReleaseSchema = z.object({
  assets: z.array(
    z.object({
      name: z.string(),
      browser_download_url: z.string(),
      digest: z.string().nullable().optional(),
    }),
  ),
});

const PullsSchema = z.array(
  z.object({
    number: z.number(),
    headRefName: z.string(),
    state: z.string(),
  }),
);

/** The release tag of this repository that holds one TLC build. */
export function releaseTag(version: string, commit: string): string {
  return `tlc-${version}-${commit.slice(0, 7)}`;
}

export function upgradeBranch(version: string, commit: string): string {
  return `${BRANCH_PREFIX}${releaseTag(version, commit)}`;
}

/** The release tag that an upgrade branch names, or null for another branch. */
export function tagOfBranch(branch: string): string | null {
  if (!branch.startsWith(BRANCH_PREFIX)) return null;
  const tag = branch.slice(BRANCH_PREFIX.length);
  return /^tlc-\d+\.\d+\.\d+-[0-9a-f]{7}$/.test(tag) ? tag : null;
}

export function releaseUrl(repository: string, tag: string): string {
  return `https://github.com/${repository}/releases/download/${tag}/${JAR}`;
}

/** The TLC commit in the jar manifest, from the `X-Git-Revision` line. */
export function jarRevision(manifest: string): string | null {
  return /^X-Git-Revision:\s*([0-9a-f]{40})\s*$/m.exec(manifest)?.[1] ?? null;
}

/**
 * The digest that GitHub records for a release file, for example
 * `sha256:<hex>`. GitHub computes it when the file is uploaded.
 */
export function recordedSha256(
  digest: string | null | undefined,
): string | null {
  return /^sha256:([0-9a-f]{64})$/.exec(digest ?? "")?.[1] ?? null;
}

/** True when the pin names the current build through a copy in `repository`. */
export function pinIsCurrent(
  pin: z.infer<typeof PinSchema>,
  upstreamSha256: string,
  repository: string,
): boolean {
  return (
    pin.sha256 === upstreamSha256 &&
    (pin.url ?? "").startsWith(`https://github.com/${repository}/releases/`)
  );
}

/**
 * Replaces the `tlc` object of tla/models.json and keeps the rest of the text
 * as it is, so the diff of the pull request shows only the pin.
 */
export function withPin(models: string, pin: Pin): string {
  const block = /^ {2}"tlc": \{\n[\s\S]*?\n {2}\},?$/m.exec(models);
  if (block === null) throw new Error('tla/models.json has no "tlc" object');
  const comma = block[0].endsWith(",") ? "," : "";
  const lines = [
    `    "version": ${JSON.stringify(pin.version)},`,
    `    "commit": ${JSON.stringify(pin.commit)},`,
    `    "url": ${JSON.stringify(pin.url)},`,
    `    "sha256": ${JSON.stringify(pin.sha256)}`,
  ];
  const next = `  "tlc": {\n${lines.join("\n")}\n  }${comma}`;
  return (
    models.slice(0, block.index) +
    next +
    models.slice(block.index + block[0].length)
  );
}

/**
 * The release tags to delete: the copy of each upgrade pull request that was
 * closed without a merge. The copy that the pin names stays, and so does the
 * copy of each merged pull request, because old commits pin it.
 */
export function abandonedTags(
  pulls: z.infer<typeof PullsSchema>,
  pinnedTag: string | null,
): string[] {
  const kept = new Set<string>();
  const closed = new Set<string>();
  for (const pull of pulls) {
    const tag = tagOfBranch(pull.headRefName);
    if (tag === null) continue;
    if (pull.state === "CLOSED") closed.add(tag);
    else kept.add(tag);
  }
  if (pinnedTag !== null) kept.add(pinnedTag);
  return [...closed].filter((tag) => !kept.has(tag)).sort();
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function run(cmd: string[], input?: string): Promise<string> {
  const child = Bun.spawn({
    cmd,
    cwd: ROOT,
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if ((await child.exited) !== 0) {
    throw new Error(`${cmd.join(" ")} failed:\n${stderr.trim()}`);
  }
  return stdout;
}

async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`could not download ${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** The current TLC build: its bytes, checked against GitHub's record. */
async function upstreamBuild(version: string, dir: string) {
  const release = ReleaseSchema.parse(
    JSON.parse(
      await run(["gh", "api", `repos/${UPSTREAM}/releases/tags/v${version}`]),
    ),
  );
  const asset = release.assets.find((entry) => entry.name === JAR);
  if (asset === undefined) throw new Error(`TLC ${version} has no ${JAR}`);
  const bytes = await download(asset.browser_download_url);
  const digest = sha256(bytes);
  const recorded = recordedSha256(asset.digest);
  if (recorded !== digest) {
    throw new Error(
      `the downloaded ${JAR} has SHA-256 ${digest}, but GitHub records ${asset.digest ?? "no digest"} for it`,
    );
  }
  const path = join(dir, JAR);
  await writeFile(path, bytes);
  const commit = jarRevision(
    await run(["unzip", "-p", path, "META-INF/MANIFEST.MF"]),
  );
  if (commit === null) throw new Error(`${JAR} names no X-Git-Revision`);
  // The commit must be on master. A jar from another branch is not a build of the release.
  const status = (
    await run([
      "gh",
      "api",
      `repos/${UPSTREAM}/compare/master...${commit}`,
      "--jq",
      ".status",
    ])
  ).trim();
  if (status !== "identical" && status !== "behind") {
    throw new Error(
      `${JAR} was built from ${commit}, which is not on ${UPSTREAM} master (${status})`,
    );
  }
  return { path, sha256: digest, commit };
}

/** Uploads the jar to its release, once, and checks the copy. */
async function keepCopy(
  repository: string,
  build: { path: string; sha256: string; commit: string },
  version: string,
) {
  const tag = releaseTag(version, build.commit);
  const exists = await run([
    "gh",
    "release",
    "view",
    tag,
    "--repo",
    repository,
    "--json",
    "tagName",
  ])
    .then(() => true)
    .catch(() => false);
  if (!exists) {
    const notes = [
      `A copy of \`${JAR}\` from the TLC ${version} release, built from ${UPSTREAM}@${build.commit}.`,
      "",
      `SHA-256: \`${build.sha256}\``,
      "",
      "`tla/models.json` pins this copy, because TLC replaces the jar of its release on each commit to master. This is not a capshelf release.",
    ].join("\n");
    await run([
      "gh",
      "release",
      "create",
      tag,
      build.path,
      "--repo",
      repository,
      "--title",
      `TLC ${version} build ${build.commit.slice(0, 7)}`,
      "--notes",
      notes,
      "--prerelease",
      "--latest=false",
    ]);
  }
  const url = releaseUrl(repository, tag);
  const copy = sha256(await download(url));
  if (copy !== build.sha256) {
    throw new Error(`${url} has SHA-256 ${copy}, not ${build.sha256}`);
  }
  return { tag, url };
}

async function listPulls(repository: string) {
  const all = PullsSchema.parse(
    JSON.parse(
      await run([
        "gh",
        "pr",
        "list",
        "--repo",
        repository,
        "--state",
        "all",
        "--limit",
        "200",
        "--json",
        "number,headRefName,state",
      ]),
    ),
  );
  return all.filter((pull) => tagOfBranch(pull.headRefName) !== null);
}

async function openPull(
  repository: string,
  models: string,
  pin: Pin,
  old: z.infer<typeof PinSchema>,
  pulls: z.infer<typeof PullsSchema>,
): Promise<void> {
  const branch = upgradeBranch(pin.version, pin.commit);
  await run(["git", "switch", "--create", branch]);
  await writeFile(MODELS, withPin(models, pin));
  await run(["git", "add", "tla/models.json"]);
  const subject = `chore(tla): pin TLC ${pin.version} build ${pin.commit.slice(0, 7)}`;
  await run(
    ["git", "commit", "--quiet", "--file", "-"],
    `${subject}\n\nThe weekly TLC upgrade job found a new build. Its jar is kept on\nrelease ${releaseTag(pin.version, pin.commit)}.\n`,
  );
  await run(["git", "push", "--quiet", "origin", branch]);
  const changes = old.commit
    ? `https://github.com/${UPSTREAM}/compare/${old.commit}...${pin.commit}`
    : `https://github.com/${UPSTREAM}/commits/${pin.commit}`;
  const body = [
    `TLC ${pin.version} has a new build. This pull request pins a copy of it.`,
    "",
    `- TLC changes: ${changes}`,
    `- Built from: ${UPSTREAM}@${pin.commit}`,
    `- Copy: ${pin.url}`,
    `- SHA-256: \`${old.sha256}\` → \`${pin.sha256}\``,
    "",
    "The job checked that the jar has the digest that GitHub records for the TLC release file, and that its commit is on TLC master. The job started the Test workflow on this branch. Its TLA+ models job runs every check on the new jar.",
    "",
    "Merge to upgrade. Close to keep the current TLC: the job then deletes the copy, and opens a pull request again only for a newer build.",
  ].join("\n");
  const url = (
    await run([
      "gh",
      "pr",
      "create",
      "--repo",
      repository,
      "--base",
      "main",
      "--head",
      branch,
      "--title",
      `Upgrade TLC ${pin.version} to build ${pin.commit.slice(0, 7)}`,
      "--body",
      body,
    ])
  ).trim();
  console.log(`tlc-upgrade: opened ${url}`);
  // A pull request that the workflow token opens starts no workflow, but a
  // workflow_dispatch does. The Test run checks the head commit of the pull
  // request, so its results show on the pull request.
  await run([
    "gh",
    "workflow",
    "run",
    "test.yml",
    "--repo",
    repository,
    "--ref",
    branch,
  ]);
  console.log(`tlc-upgrade: started the Test workflow on ${branch}`);
  for (const pull of pulls) {
    if (pull.state !== "OPEN") continue;
    await run([
      "gh",
      "pr",
      "close",
      String(pull.number),
      "--repo",
      repository,
      "--delete-branch",
      "--comment",
      `A newer TLC build replaces this one: ${url}`,
    ]);
    pull.state = "CLOSED";
  }
  pulls.push({ number: 0, headRefName: branch, state: "OPEN" });
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has("--dry-run");
  const local = args.has("--local");
  const repository = process.env.GITHUB_REPOSITORY || "genged/capshelf";
  const models = await readFile(MODELS, "utf-8");
  const old = PinSchema.parse(
    z.object({ tlc: z.unknown() }).parse(JSON.parse(models)).tlc,
  );
  const dir = await mkdtemp(join(tmpdir(), "capshelf-tlc-upgrade-"));
  try {
    const build = await upstreamBuild(old.version, dir);
    const tag = releaseTag(old.version, build.commit);
    const current = pinIsCurrent(old, build.sha256, repository);
    const found = `TLC ${old.version} build ${build.commit.slice(0, 7)}`;
    if (dryRun) {
      console.log(
        current
          ? `tlc-upgrade: the pin is the current ${found}`
          : `tlc-upgrade: new ${found} with SHA-256 ${build.sha256}. A real run copies it to release ${tag} and opens a pull request.`,
      );
      return;
    }
    if (local) {
      if (current) {
        console.log(`tlc-upgrade: the pin is the current ${found}`);
        return;
      }
      const copy = await keepCopy(repository, build, old.version);
      await writeFile(
        MODELS,
        withPin(models, {
          version: old.version,
          commit: build.commit,
          url: copy.url,
          sha256: build.sha256,
        }),
      );
      console.log(
        `tlc-upgrade: wrote the pin for ${copy.tag} to tla/models.json`,
      );
      return;
    }
    const pulls = await listPulls(repository);
    const earlier = pulls.find(
      (pull) => pull.headRefName === upgradeBranch(old.version, build.commit),
    );
    if (current) {
      console.log(`tlc-upgrade: the pin is the current ${found}`);
    } else if (earlier?.state === "OPEN") {
      console.log(
        `tlc-upgrade: pull request #${earlier.number} already pins ${found}`,
      );
    } else if (earlier?.state === "CLOSED") {
      console.log(
        `tlc-upgrade: pull request #${earlier.number} for ${found} was closed. The job waits for a newer build.`,
      );
    } else {
      const copy = await keepCopy(repository, build, old.version);
      await openPull(
        repository,
        models,
        {
          version: old.version,
          commit: build.commit,
          url: copy.url,
          sha256: build.sha256,
        },
        old,
        pulls,
      );
    }
    const pinned = old.commit ? releaseTag(old.version, old.commit) : null;
    for (const abandoned of abandonedTags(pulls, pinned)) {
      const deleted = await run([
        "gh",
        "release",
        "delete",
        abandoned,
        "--repo",
        repository,
        "--cleanup-tag",
        "--yes",
      ])
        .then(() => true)
        .catch(() => false);
      if (deleted)
        console.log(
          `tlc-upgrade: deleted release ${abandoned}, whose pull request was closed`,
        );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(
      `tlc-upgrade: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
