import type { Command } from "commander";
import { GUIDE_TOPICS, guideIndex } from "../agent-guide";
import { CLI_VERSION } from "../bundled";
import { NotFoundError } from "../errors";

interface AgentGuideOptions {
  json?: boolean;
}

export function registerAgentGuide(program: Command): void {
  program
    .command("agent-guide")
    .description(
      "print the guide for coding agents: the safety rules and a topic list, or one topic",
    )
    .argument("[topic]", "topic from the list that the bare command prints")
    .option("--json", "output JSON")
    .action((topic: string | undefined, opts: AgentGuideOptions) => {
      const markdown =
        topic === undefined
          ? guideIndex()
          : GUIDE_TOPICS.find((t) => t.name === topic)?.markdown;
      if (markdown === undefined) {
        throw new NotFoundError(`unknown guide topic: ${topic}`, {
          hint: `topics: ${GUIDE_TOPICS.map((t) => t.name).join(", ")}`,
        });
      }

      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              cliVersion: CLI_VERSION,
              topic: topic ?? null,
              topics: GUIDE_TOPICS.map(({ name, summary }) => ({
                name,
                summary,
              })),
              markdown,
            },
            null,
            2,
          ),
        );
        return;
      }
      console.log(markdown.trimEnd());
    });
}
