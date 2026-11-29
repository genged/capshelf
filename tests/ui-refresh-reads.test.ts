import { expect, spyOn, test } from "bun:test";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as gitMeasure from "../src/git-measure";
import * as git from "../src/git";
import { registerProject } from "../src/project-registry";
import { createUiApi } from "../src/ui/api";
import type { UiApi } from "../src/ui/api";
import type { UiProjectStatus } from "../src/ui/shared/api-types";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  addSkill,
  commitAll,
  runInProcess,
  tempDir,
  tempRepo,
} from "./cli-fixtures";

async function machine(projectCount: number): Promise<{
  api: UiApi;
  dataRepo: string;
  projects: string[];
  registryPath: string;
}> {
  const dataRepo = await tempRepo("capshelf-refresh-data-");
  // Each item has its own commit, so a read per commit shows in the count.
  for (const name of ["one", "two", "three"]) {
    await addSkill(dataRepo, name, `# ${name}\n`);
    await commitAll(dataRepo, `add ${name}`);
  }
  const root = await tempDir("capshelf-refresh-projects-");
  const first = join(root, "p0");
  await mkdir(first);
  const run = runInProcess(first);
  expect((await run(["init", "--data", dataRepo, "--no-pick"])).exitCode).toBe(
    0,
  );
  for (const name of ["one", "two", "three"]) {
    expect((await run(["add", `skills/${name}`])).exitCode).toBe(0);
  }
  const projects = [first];
  for (let index = 1; index < projectCount; index += 1) {
    const copy = join(root, `p${index}`);
    await cp(first, copy, { recursive: true, verbatimSymlinks: true });
    projects.push(copy);
  }
  const registryPath = join(root, "registry.json");
  for (const project of projects) await registerProject(project, registryPath);
  return {
    api: createUiApi({ registryPath }),
    dataRepo,
    projects,
    registryPath,
  };
}

async function refreshAll(
  api: UiApi,
  projects: readonly string[],
  refresh: string,
): Promise<{ statuses: UiProjectStatus[]; processes: number }> {
  const reads = spyOn(gitMeasure, "recordGitRead");
  try {
    await api.overview(refresh);
    const statuses = await Promise.all(
      projects.map((project) => api.projectStatus(project, refresh)),
    );
    const processes = reads.mock.calls.filter((call) => call[4]).length;
    return { statuses, processes };
  } finally {
    reads.mockRestore();
  }
}

function stateOf(status: UiProjectStatus, ref: string): string | undefined {
  return status.items.find((item) => item.ref === ref)?.row.state;
}

test(
  "projects with equal pins and clean installs add no Git process to a refresh",
  async () => {
    const one = await machine(1);
    const four = await machine(4);
    for (const refresh of ["cold", "warm"]) {
      const single = await refreshAll(one.api, one.projects, refresh);
      const many = await refreshAll(four.api, four.projects, refresh);
      expect({ refresh, processes: many.processes }).toEqual({
        refresh,
        processes: single.processes,
      });
    }
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS * 2,
);

test(
  "projects of one refresh agree, and the next refresh sees every change",
  async () => {
    const { api, dataRepo, projects } = await machine(2);
    const first = projects[0]!;
    const second = projects[1]!;
    const before = await api.projectStatus(first, "a");
    expect(stateOf(before, "skills/one")).toBe("ok");

    await addSkill(dataRepo, "one", "# one, changed\n");
    await commitAll(dataRepo, "change one");
    await writeFile(
      join(dataRepo, "skills", "two", "SKILL.md"),
      "# not committed\n",
    );
    await writeFile(
      join(first, ".agents", "skills", "three", "SKILL.md"),
      "# edited in the project\n",
    );
    const head = await git.headSha(dataRepo);

    // The second project belongs to the refresh that started before the commit.
    const sameRefresh = await api.projectStatus(second, "a");
    expect(sameRefresh.shelf?.head).toBe(before.shelf?.head);

    for (const refresh of ["b", undefined]) {
      const after = await api.projectStatus(first, refresh);
      expect(after.shelf?.head).toBe(head);
      expect(after.shelf?.clean).toBe(false);
      expect(stateOf(after, "skills/one")).toBe("update_available");
      expect(stateOf(after, "skills/two")).toBe("upstream_dirty");
      expect(stateOf(after, "skills/three")).toBe("drifted_local");
    }
    const shelf = await api.shelf(dataRepo);
    expect(
      shelf.items.find((item) => item.ref === "skills/one")?.lastCommit?.sha,
    ).toBe(head);
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS * 2,
);

test(
  "the warm-up fills the caches and no request gets its answers",
  async () => {
    const cold = await machine(1);
    const warmed = await machine(1);
    await warmed.api.warm(new AbortController().signal);
    const project = warmed.projects[0]!;
    await addSkill(warmed.dataRepo, "one", "# one, changed\n");
    await commitAll(warmed.dataRepo, "change one");
    await writeFile(
      join(project, ".agents", "skills", "three", "SKILL.md"),
      "# edited in the project\n",
    );
    const after = await warmed.api.projectStatus(project, "a");
    expect(after.shelf?.head).toBe(await git.headSha(warmed.dataRepo));
    expect(after.snapshot).toBe("1");
    expect(stateOf(after, "skills/one")).toBe("update_available");
    expect(stateOf(after, "skills/three")).toBe("drifted_local");

    const again = await machine(1);
    await again.api.warm(new AbortController().signal);
    const coldRead = await refreshAll(cold.api, cold.projects, "a");
    const warmRead = await refreshAll(again.api, again.projects, "a");
    expect(warmRead.processes).toBeLessThan(coldRead.processes);
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS * 2,
);

test(
  "the warm-up stops when it is aborted or a page makes a request",
  async () => {
    const { api, projects, registryPath } = await machine(2);
    const reads = spyOn(gitMeasure, "recordGitRead");
    try {
      await api.warm(AbortSignal.abort());
      expect(reads).not.toHaveBeenCalled();
      const other = createUiApi({ registryPath });
      const requests = [
        { api, request: () => api.projectStatus(projects[0]!) },
        { api: other, request: () => other.overview() },
      ];
      for (const { api: asked, request } of requests) {
        await request();
        reads.mockClear();
        await asked.warm(new AbortController().signal);
        expect(reads).not.toHaveBeenCalled();
      }
    } finally {
      reads.mockRestore();
    }
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);
