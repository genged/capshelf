import coexistence from "./bundled/guide/coexistence.md" with { type: "text" };
import commands from "./bundled/guide/commands.md" with { type: "text" };
import concepts from "./bundled/guide/concepts.md" with { type: "text" };
import fragments from "./bundled/guide/fragments.md" with { type: "text" };
import index from "./bundled/guide/index.md" with { type: "text" };
import lockMigration from "./bundled/guide/lock-migration.md" with {
  type: "text",
};
import marketplaces from "./bundled/guide/marketplaces.md" with {
  type: "text",
};
import piExtensions from "./bundled/guide/pi-extensions.md" with {
  type: "text",
};
import plugins from "./bundled/guide/plugins.md" with { type: "text" };
import proposeUpstream from "./bundled/guide/propose-upstream.md" with {
  type: "text",
};
import remoteSkills from "./bundled/guide/remote-skills.md" with {
  type: "text",
};
import subagents from "./bundled/guide/subagents.md" with { type: "text" };
import targetCoverage from "./bundled/guide/target-coverage.md" with {
  type: "text",
};
import troubleshooting from "./bundled/guide/troubleshooting.md" with {
  type: "text",
};
import workflow from "./bundled/guide/workflow.md" with { type: "text" };

export interface GuideTopic {
  name: string;
  summary: string;
  markdown: string;
}

/** In reading order, which is the order the index lists them. */
export const GUIDE_TOPICS: readonly GuideTopic[] = [
  {
    name: "workflow",
    summary: "find, evaluate, install, verify, edit, and promote an item",
    markdown: workflow,
  },
  {
    name: "concepts",
    summary: "the data repo, pins, install paths, and the kinds of items",
    markdown: concepts,
  },
  {
    name: "commands",
    summary: "what each command is for, and which ones use the network",
    markdown: commands,
  },
  {
    name: "fragments",
    summary: "settings, MCP, and Codex config that merge into project files",
    markdown: fragments,
  },
  {
    name: "subagents",
    summary: "Claude and Codex subagents",
    markdown: subagents,
  },
  {
    name: "target-coverage",
    summary: "which runtimes an MCP or subagent item covers",
    markdown: targetCoverage,
  },
  {
    name: "plugins",
    summary: "Claude Code plugins, and consent for the commands they run",
    markdown: plugins,
  },
  {
    name: "pi-extensions",
    summary: "Pi extensions and their trust limits",
    markdown: piExtensions,
  },
  {
    name: "remote-skills",
    summary: "skills and plugins installed from a URL with `add <url>`",
    markdown: remoteSkills,
  },
  {
    name: "propose-upstream",
    summary: "propose a data-repo change through a branch and a pull request",
    markdown: proposeUpstream,
  },
  {
    name: "marketplaces",
    summary: "author and package Claude and Codex plugin catalogs",
    markdown: marketplaces,
  },
  {
    name: "lock-migration",
    summary: "convert an older project lock to the current version",
    markdown: lockMigration,
  },
  {
    name: "coexistence",
    summary: "skills.sh, Claude plugins, and personal skills",
    markdown: coexistence,
  },
  {
    name: "troubleshooting",
    summary: "error messages and how to fix them",
    markdown: troubleshooting,
  },
];

export function guideIndex(): string {
  return index.replace("{{TOPICS}}", () =>
    GUIDE_TOPICS.map((t) => `- \`${t.name}\`: ${t.summary}`).join("\n"),
  );
}
