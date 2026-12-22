import { $ } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parseJsonc } from "../src/json-fragments";
import { isConfigObject } from "../src/config-values";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { shellArg } from "../src/command-text";
import { registerProject } from "../src/project-registry";
import {
  claudeProjectDirName,
  claudeProjectsDir,
  skillInvocationCacheDir,
} from "../src/skill-invocations";
import { createUiApi } from "../src/ui/api";
import { startUiServer } from "../src/ui/server";
import type { UiServer } from "../src/ui/server";
import type {
  UiDiffResponse,
  UiError,
  UiOverview,
  UiProjectStatus,
  UiShelf,
  UiShelfItemDetail,
} from "../src/ui/shared/api-types";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  addSkill,
  commitAll,
  runInProcess,
  tempDir,
  tempRepo,
  arrayField,
  objectField,
  readJsonObject,
  stringField,
} from "./cli-fixtures";
import { initRemoteProject, upstreamWith } from "./remote-fixtures";

const TOKEN = "0123456789abcdef0123456789abcdef";

interface World {
  dataRepo: string;
  project: string;
  registryPath: string;
  server: UiServer;
}

let world: World;

interface RequestOptions {
  token?: string | null;
  host?: string;
  method?: string;
}

async function request(
  path: string,
  params: Record<string, string>,
  options: RequestOptions,
): Promise<Response> {
  const url = new URL(path, world.server.url);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? TOKEN : options.token;
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (options.host !== undefined) headers.Host = options.host;
  return await fetch(url, { headers, method: options.method ?? "GET" });
}

async function get<T>(
  path: string,
  params: Record<string, string> = {},
  options: RequestOptions = {},
): Promise<{ status: number; body: T }> {
  const response = await request(path, params, options);
  // SAFETY: every /api route returns the payload type the caller names, and
  // refusals answer with `UiError`.
  return { status: response.status, body: (await response.json()) as T };
}

async function getText(
  path: string,
): Promise<{ status: number; body: string }> {
  const response = await request(path, {}, { token: null });
  return { status: response.status, body: await response.text() };
}

// The setup makes Git repos and runs two commands. On a slow disk this takes
// more than the 5 s hook default.
beforeAll(async () => {
  const dataRepo = await tempRepo("capshelf-ui-data-");
  await addSkill(dataRepo, "hello", "# hello\n\nfirst line\nsecond line\n");
  await writeFile(
    join(dataRepo, "skills", "hello", ".capshelf.yml"),
    "description: Says hello.\ntags: [greeting]\n",
  );
  await commitAll(dataRepo, "add hello");
  const project = await tempDir("capshelf-ui-project-");
  const run = runInProcess(project);
  const init = await run(["init", "--data", dataRepo, "--no-pick"]);
  expect(init.exitCode).toBe(0);
  expect(init.stdout.toString()).toContain("registered for capshelf ui");
  expect((await run(["add", "skills/hello"])).exitCode).toBe(0);
  const registryPath = join(await tempDir("capshelf-ui-registry-"), "p.json");
  await registerProject(project, registryPath);
  const server = startUiServer({
    registryPath,
    token: TOKEN,
    currentProject: project,
  });
  world = { dataRepo, project, registryPath, server };
}, 60_000);

afterAll(async () => {
  await world?.server.stop();
});

describe("capshelf ui server", () => {
  test("serves the shell and its assets without a token", async () => {
    const shell = await getText("/");
    expect(shell.status).toBe(200);
    expect(shell.body).toContain('<div id="app">');
    expect(shell.body).toContain('src="/app.js"');
    const script = await getText("/app.js");
    expect(script.status).toBe(200);
    expect(script.body.length).toBeGreaterThan(1000);
    const css = await getText("/app.css");
    expect(css.status).toBe(200);
    expect(css.body).toContain("--green");
    const logo = await fetch(`${world.server.url}/logo.png`);
    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toBe("image/png");
    expect((await logo.arrayBuffer()).byteLength).toBeGreaterThan(100);
    expect(logo.headers.get("cache-control")).toBe("no-store");
  });

  test("refuses the API without the token, with a foreign host, and for writes", async () => {
    const noToken = await get<UiError>("/api/overview", {}, { token: null });
    expect(noToken.status).toBe(401);
    expect(noToken.body.error.message).toMatch(/access token/);
    const wrongToken = await get<UiError>(
      "/api/overview",
      {},
      { token: "nope" },
    );
    expect(wrongToken.status).toBe(401);
    const foreignHost = await get<UiError>(
      "/api/overview",
      {},
      { host: "evil.example.test:80" },
    );
    expect(foreignHost.status).toBe(403);
    const post = await get<UiError>("/api/overview", {}, { method: "POST" });
    expect(post.status).toBe(405);
    const missing = await get<UiError>("/api/nothing");
    expect(missing.status).toBe(404);
    const noParam = await get<UiError>("/api/project/status");
    expect(noParam.status).toBe(400);
    expect(noParam.body.error.message).toMatch(/project is required/);
  });

  test("the overview lists the registered project and its shelf", async () => {
    const { status, body } = await get<UiOverview>("/api/overview");
    expect(status).toBe(200);
    expect(body.projects).toHaveLength(1);
    expect(body.projects[0]).toMatchObject({
      path: world.project,
      exists: true,
    });
    expect(body.currentProject).toBe(world.project);
    expect(body.shelves).toEqual([
      { dataRepo: world.dataRepo, display: expect.any(String) },
    ]);
    expect(body.registryPath).toBe(world.registryPath);
  });

  test(
    "project status carries the CLI rows, labels, commands, and diffs",
    async () => {
      const clean = await get<UiProjectStatus>("/api/project/status", {
        project: world.project,
      });
      expect(clean.status).toBe(200);
      const hello = clean.body.items.find(
        (item) => item.ref === "skills/hello",
      );
      expect(hello).toBeDefined();
      expect(hello).toMatchObject({
        id: "project/data/skills/hello",
        scope: "project",
        source: "data",
        attention: false,
        tone: "ok",
        stateLabel: "Up to date",
        stateDetail: "up-to-date",
        invocationDetail: null,
        actions: [],
        diffViews: [],
        installedPath: ".agents/skills/hello",
      });
      expect(hello?.row.state).toBe("ok");
      expect(clean.body.cdCommand).toBe(`cd ${world.project}`);
      expect(clean.body.shelf?.revisions[0]?.subject).toBe("add hello");
      expect(clean.body.shelf?.clean).toBe(true);
      expect(clean.body.notices).toEqual([]);
      const system = clean.body.items.find((item) => item.source === "system");
      expect(system?.ref).toBe("skills/capshelf");

      await writeFile(
        join(world.project, ".agents", "skills", "hello", "SKILL.md"),
        "# hello\n\nfirst line\nedited line\n",
      );
      const drifted = await get<UiProjectStatus>("/api/project/status", {
        project: world.project,
      });
      const driftedHello = drifted.body.items.find(
        (item) => item.ref === "skills/hello",
      );
      expect(driftedHello).toMatchObject({
        attention: true,
        tone: "attention",
        stateLabel: "Drifted",
        diffViews: ["installed"],
      });
      expect(driftedHello?.row.state).toBe("drifted_local");
      expect(driftedHello?.actions.map((action) => action.command)).toEqual([
        "capshelf promote skills/hello",
        "capshelf keep-local skills/hello",
        "capshelf revert skills/hello",
      ]);
      const diff = await get<UiDiffResponse>("/api/project/diff", {
        project: world.project,
        item: "project/data/skills/hello",
        view: "installed",
      });
      expect(diff.status).toBe(200);
      expect(diff.body.diff?.text).toContain("-second line");
      expect(diff.body.diff?.text).toContain("+edited line");
      expect(diff.body.diff?.from.role).toBe("locked");
      expect(diff.body.diff?.to.role).toBe("installed");
      const noUpstream = await get<UiDiffResponse>("/api/project/diff", {
        project: world.project,
        item: "project/data/skills/hello",
        view: "upstream",
      });
      expect(noUpstream.body.diff).toBeNull();

      await addSkill(
        world.dataRepo,
        "hello",
        "# hello\n\nfirst line\nsecond line\nthird line\n",
      );
      await commitAll(world.dataRepo, "extend hello");
      const both = await get<UiProjectStatus>("/api/project/status", {
        project: world.project,
      });
      const bothHello = both.body.items.find(
        (item) => item.ref === "skills/hello",
      );
      expect(bothHello?.row.state).toBe("drifted_and_update");
      expect(bothHello?.diffViews).toEqual(["installed", "upstream"]);
      expect(bothHello?.actions[0]?.command).toBe(
        "capshelf update skills/hello --merge",
      );
      const upstream = await get<UiDiffResponse>("/api/project/diff", {
        project: world.project,
        item: "project/data/skills/hello",
        view: "upstream",
      });
      expect(upstream.body.diff?.text).toContain("+third line");
      expect(upstream.body.diff?.to.role).toBe("upstream");

      const badView = await get<UiError>("/api/project/diff", {
        project: world.project,
        item: "project/data/skills/hello",
        view: "sideways",
      });
      expect(badView.status).toBe(400);
      const unknownItem = await get<UiError>("/api/project/diff", {
        project: world.project,
        item: "project/data/skills/nope",
        view: "installed",
      });
      expect(unknownItem.status).toBe(404);
      const unregistered = await get<UiError>("/api/project/status", {
        project: "/nowhere",
      });
      expect(unregistered.status).toBe(404);
      expect(unregistered.body.error.hint).toContain(world.registryPath);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "the shelf lists items with usage, and reads an item's files",
    async () => {
      const shelf = await get<UiShelf>("/api/shelf", { repo: world.dataRepo });
      expect(shelf.status).toBe(200);
      const hello = shelf.body.items.find(
        (item) => item.ref === "skills/hello",
      );
      expect(hello).toMatchObject({
        source: "data",
        description: "Says hello.",
        tags: ["greeting"],
      });
      expect(hello?.lastCommit?.subject).toBe("extend hello");
      expect(hello?.usage).toHaveLength(1);
      expect(hello?.usage[0]).toMatchObject({
        project: world.project,
        scope: "project",
        current: false,
        keptLocal: false,
      });
      expect(shelf.body.items.some((item) => item.source === "system")).toBe(
        true,
      );
      expect(shelf.body.projects.map((project) => project.path)).toEqual([
        world.project,
      ]);

      const detail = await get<UiShelfItemDetail>("/api/shelf/item", {
        repo: world.dataRepo,
        ref: "skills/hello",
      });
      expect(detail.status).toBe(200);
      expect(detail.body.files).toEqual(["SKILL.md"]);
      expect(detail.body.file?.name).toBe("SKILL.md");
      expect(detail.body.file?.text).toContain("third line");
      expect(detail.body.metadata.tags).toEqual(["greeting"]);
      expect(detail.body.path).toBe(join(world.dataRepo, "skills", "hello"));

      const system = await get<UiShelfItemDetail>("/api/shelf/item", {
        repo: world.dataRepo,
        ref: "skills/capshelf",
      });
      expect(system.status).toBe(200);
      expect(system.body.source).toBe("system");
      expect(system.body.file?.text).toContain("capshelf");

      const noFile = await get<UiError>("/api/shelf/item", {
        repo: world.dataRepo,
        ref: "skills/hello",
        file: "nope.md",
      });
      expect(noFile.status).toBe(404);
      const noItem = await get<UiError>("/api/shelf/item", {
        repo: world.dataRepo,
        ref: "skills/nope",
      });
      expect(noItem.status).toBe(404);
      const badRefs: [string, string][] = [
        ["a/b/c", 'invalid item ref "a/b/c"'],
        ["badkind/x", 'invalid item kind "badkind"'],
        ["bundles/x", "bundles are not items"],
        ["a:b", "reserved for future shelf-qualified refs"],
      ];
      for (const [badRef, message] of badRefs) {
        const bad = await get<UiError>("/api/shelf/item", {
          repo: world.dataRepo,
          ref: badRef,
        });
        expect(bad.status).toBe(400);
        expect(bad.body.error.message).toContain(message);
        expect(bad.body.error.exitCode).toBeDefined();
      }
      const noRepo = await get<UiError>("/api/shelf", { repo: "/nowhere" });
      expect(noRepo.status).toBe(404);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test("a registered path without a manifest is reported, not hidden", async () => {
    const gone = await tempDir("capshelf-ui-gone-");
    await registerProject(gone, world.registryPath);
    const overview = await get<UiOverview>("/api/overview");
    expect(overview.body.projects.map((project) => project.exists)).toEqual([
      true,
      false,
    ]);
    const status = await get<UiError>("/api/project/status", { project: gone });
    expect(status.status).toBe(400);
    expect(status.body.error.message).toMatch(/no capshelf project/);
  });

  test("a legacy lock produces a migration notice", async () => {
    const lockPath = join(world.project, ".capshelf", "capshelf.lock.json");
    const lock = await readJsonObject(lockPath);
    const legacy = {
      version: 3,
      items: Object.fromEntries(
        Object.entries(objectField(lock, "items")).map(([key, entry]) => {
          if (!isConfigObject(entry) || entry.source !== "data") {
            return [key, entry];
          }
          const { sourcePinDigest: _digest, ...rest } = entry;
          const sha = stringField(entry, "sourcePinDigest").slice(0, 12);
          return [key, { ...rest, sha }];
        }),
      ),
    };
    await writeFile(lockPath, `${JSON.stringify(legacy, null, 2)}\n`);
    try {
      const status = await get<UiProjectStatus>("/api/project/status", {
        project: world.project,
      });
      expect(status.status).toBe(200);
      expect(status.body.lockVersion).toBe(3);
      expect(status.body.notices[0]?.message).toMatch(/legacy lock/);
      expect(status.body.notices[0]?.actions?.[0]?.command).toBe(
        "capshelf lock migrate --dry-run",
      );
      expect(status.body.notices[0]?.actions?.[0]?.purpose).toBe(
        "Preview the migration to lock version 5.",
      );
    } finally {
      await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    }
  });

  test("a version 4 lock produces a migration notice too", async () => {
    const lockPath = join(world.project, ".capshelf", "capshelf.lock.json");
    const lock = await readJsonObject(lockPath);
    await writeFile(
      lockPath,
      `${JSON.stringify({ ...lock, version: 4 }, null, 2)}\n`,
    );
    try {
      const status = await get<UiProjectStatus>("/api/project/status", {
        project: world.project,
      });
      expect(status.status).toBe(200);
      expect(status.body.lockVersion).toBe(4);
      expect(status.body.notices[0]?.message).toMatch(/legacy lock/);
    } finally {
      await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    }
  });

  test(
    "a remote skill reaches the client as source: remote",
    async () => {
      // Uses its own project and server because a remote row in the shared
      // world would change other tests' counts.
      const upstream = await upstreamWith([["skills/pdf", "Extract text"]]);
      const remoteWorld = await initRemoteProject();
      expect(
        (
          await runInProcess(remoteWorld.project)(
            ["add", upstream.url, "--yes", "--json"],
            remoteWorld.env,
          )
        ).exitCode,
      ).toBe(0);
      const registryPath = join(
        await tempDir("capshelf-ui-remote-registry-"),
        "p.json",
      );
      await registerProject(remoteWorld.project, registryPath);
      const server = startUiServer({ registryPath, token: TOKEN });
      try {
        const url = new URL("/api/project/status", server.url);
        url.searchParams.set("project", remoteWorld.project);
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        expect(response.status).toBe(200);
        const body = parseJsonc(await response.text());
        if (!isConfigObject(body)) throw new Error("status is not JSON");
        const items = arrayField(body, "items")
          .filter(isConfigObject)
          .filter((item) => item.source === "remote");
        expect(items).toHaveLength(1);
        expect(items[0]!.ref).toBe("skills/pdf");
        expect(items[0]!.id).toBe("local/remote/skills/pdf");
      } finally {
        await server.stop();
      }
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test("the item id, not a second status run, selects the diff row", async () => {
    const server = startUiServer({
      registryPath: world.registryPath,
      token: TOKEN,
    });
    try {
      const url = new URL("/api/project/diff", server.url);
      url.searchParams.set("project", world.project);
      url.searchParams.set("item", "project/data/skills/hello");
      url.searchParams.set("view", "installed");
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      expect(response.status).toBe(200);
      const body = parseJsonc(await response.text());
      if (!isConfigObject(body)) throw new Error("diff response is not JSON");
      expect(stringField(objectField(body, "diff"), "text")).toContain(
        "+edited line",
      );
    } finally {
      await server.stop();
    }
  });

  test("a skill shows the status invocation line and the UI writes no cache", async () => {
    const dir = join(claudeProjectsDir(), claudeProjectDirName(world.project));
    await mkdir(dir, { recursive: true });
    const record = {
      type: "user",
      timestamp: "2026-11-05T12:00:00.000Z",
      cwd: world.project,
      message: {
        content:
          "<command-message>hello</command-message>\n<command-name>/hello</command-name>",
      },
    };
    await writeFile(join(dir, "s.jsonl"), `${JSON.stringify(record)}\n`);
    try {
      const api = createUiApi({ registryPath: world.registryPath });
      const status = await api.projectStatus(world.project);
      const hello = status.items.find((item) => item.ref === "skills/hello");
      expect(hello?.invocationDetail).toBe(
        "invoked 1 time since 2026-11-05, last 2026-11-05 (agent 0, user 1)",
      );
      expect(existsSync(skillInvocationCacheDir())).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a diff answers from the status read it names, not the last one", async () => {
    // Overlapping reads can finish out of order; the client keeps the newer
    // read, so its diff must name that read.
    const skill = join(world.project, ".agents", "skills", "hello", "SKILL.md");
    const id = "project/data/skills/hello";
    const api = createUiApi({ registryPath: world.registryPath });
    await writeFile(skill, "# hello\n\nfirst line\nsecond line\n");
    const clean = await api.projectStatus(world.project);
    await writeFile(skill, "# hello\n\nfirst line\nedited line\n");
    const edited = await api.projectStatus(world.project);
    expect(clean.snapshot).not.toBe(edited.snapshot);
    expect(
      (await api.projectDiff(world.project, id, "installed", clean.snapshot))
        .diff,
    ).toBeNull();
    expect(
      (await api.projectDiff(world.project, id, "installed", edited.snapshot))
        .diff?.text,
    ).toContain("+edited line");
    await expect(
      api.projectDiff(world.project, id, "installed", "no-such-read"),
    ).rejects.toThrow("no longer kept");
    await expect(
      api.projectDiff(world.dataRepo, id, "installed", edited.snapshot),
    ).rejects.toThrow();
  });

  test(
    "reads of other projects never drop a project's current read",
    async () => {
      // The limit is per project; a global limit would let refreshing enough
      // projects evict a read another project still shows.
      const other = await tempDir("capshelf-ui-other-");
      const run = runInProcess(other);
      expect(
        (await run(["init", "--data", world.dataRepo, "--no-pick"])).exitCode,
      ).toBe(0);
      expect((await run(["add", "skills/hello"])).exitCode).toBe(0);
      const registryPath = join(await tempDir("capshelf-ui-two-"), "p.json");
      await registerProject(world.project, registryPath);
      await registerProject(other, registryPath);
      const api = createUiApi({ registryPath });
      const id = "project/data/skills/hello";
      const first = await api.projectStatus(world.project);
      for (let read = 0; read < 6; read += 1) {
        await api.projectStatus(other);
      }
      expect(
        (await api.projectDiff(world.project, id, "installed", first.snapshot))
          .item,
      ).toBe(id);
      for (let read = 0; read < 6; read += 1) {
        await api.projectStatus(world.project);
      }
      await expect(
        api.projectDiff(world.project, id, "installed", first.snapshot),
      ).rejects.toThrow("no longer kept");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test("a relative --data override is printed as the resolved repository", async () => {
    // The `--data` override resolves against the start directory but printed
    // commands run from a project root, so they must name the absolute
    // repository.
    await writeFile(
      join(world.project, ".agents", "skills", "hello", "SKILL.md"),
      "# hello\n\nfirst line\nedited line\n",
    );
    const api = createUiApi({
      registryPath: world.registryPath,
      dataOverride: relative(process.cwd(), world.dataRepo),
    });
    const status = await api.projectStatus(world.project);
    const hello = status.items.find((item) => item.ref === "skills/hello");
    expect(hello?.actions.length).toBeGreaterThan(0);
    for (const action of hello?.actions ?? []) {
      expect(action.command).toStartWith(
        `capshelf --data ${shellArg(world.dataRepo)} `,
      );
    }
  });

  test("a relative --data override is absolute even when it names no repository", async () => {
    // With no repository at the path there is no dataRepo to fall back on, so
    // the override itself must be absolute.
    const api = createUiApi({
      registryPath: world.registryPath,
      dataOverride: "../no-such-shelf",
    });
    const overview = await api.overview();
    expect(overview.dataOverride).toBe(resolve("../no-such-shelf"));
  });

  test("an empty --data is no override, as in the CLI", async () => {
    // The CLI ignores `--data ""`; making it absolute would name the start
    // directory and replace every project's own binding.
    const empty = createUiApi({
      registryPath: world.registryPath,
      dataOverride: "",
    });
    const none = createUiApi({ registryPath: world.registryPath });
    const overview = await empty.overview();
    expect(overview.dataOverride).toBeNull();
    expect(overview.shelves).toEqual((await none.overview()).shelves);
    const status = await empty.projectStatus(world.project);
    expect(status.items.map((item) => item.actions)).toEqual(
      (await none.projectStatus(world.project)).items.map(
        (item) => item.actions,
      ),
    );
  });
});

void $;
