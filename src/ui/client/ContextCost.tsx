import type { ContextCostLine } from "../shared/view-model";
import { Icon } from "./icons";

const formatTokens = (tokens: number): string => tokens.toLocaleString("en-US");

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function ContextTile({ line }: { line: ContextCostLine }) {
  const { mcpServers } = line;
  const barLabel = line.segments
    .map(
      (segment) =>
        `${segment.label}: ${plural(segment.skills, "skill")}, about ${formatTokens(segment.tokens)} tokens (${Math.round(segment.percent)}%)`,
    )
    .join(". ");
  return (
    <article
      class="context-tile"
      aria-label={`${line.target} always-loaded context`}
    >
      <header class="context-head">
        <h4 class="context-target">{line.target}</h4>
        <div class="context-mcp">
          <span class="context-mcp-value">{mcpServers.count}</span>
          <span class="context-mcp-label">
            MCP {mcpServers.count === 1 ? "server" : "servers"}
            {mcpServers.plugins > 0 ? (
              <span class="muted">
                {mcpServers.project} project · {mcpServers.plugins} plugin
              </span>
            ) : null}
          </span>
        </div>
      </header>

      <div class="context-hero">
        <span class="context-value">~{formatTokens(line.estimatedTokens)}</span>
        <span class="context-unit">
          tokens from {plural(line.skillCount, "skill")}
        </span>
      </div>

      {line.segments.length > 0 ? (
        <>
          <div class="context-bar" role="img" aria-label={barLabel}>
            {line.segments.map((segment) => (
              <span
                key={segment.owner}
                class={`context-seg owner-${segment.owner.replace(".", "")}`}
                style={{ flexGrow: segment.tokens }}
                title={`${segment.label}: ${plural(segment.skills, "skill")}, ~${formatTokens(segment.tokens)} tokens (${Math.round(segment.percent)}%)`}
              />
            ))}
          </div>
          <ul class="context-legend">
            {line.segments.map((segment) => (
              <li key={segment.owner}>
                <span
                  class={`context-swatch owner-${segment.owner.replace(".", "")}`}
                  aria-hidden="true"
                />
                {segment.label}
                <span class="muted">
                  {" "}
                  ~{formatTokens(segment.tokens)} ·{" "}
                  {plural(segment.skills, "skill")}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {line.topSkills.length > 0 ? (
        <div class="context-skills">
          <div class="context-subhead">Largest skills</div>
          <ul>
            {line.topSkills.map((skill) => (
              <li
                key={skill.path}
                class={skill.long ? "is-long" : undefined}
                title={`${skill.path}: about ${formatTokens(skill.tokens)} tokens${skill.long ? ", over the warning level" : ""}`}
              >
                <span class="context-skill-name mono">
                  {skill.long ? <Icon name="alert" label="Long" /> : null}
                  {skill.name}
                </span>
                <span class="context-skill-track" aria-hidden="true">
                  <span
                    class={`context-skill-fill owner-${skill.owner.replace(".", "")}`}
                    style={{ width: `${Math.max(skill.percent, 2)}%` }}
                  />
                </span>
                <span class="context-skill-tokens">
                  {formatTokens(skill.tokens)}
                </span>
              </li>
            ))}
          </ul>
          {line.otherSkills > 0 ? (
            <p class="context-more muted">
              and {plural(line.otherSkills, "other skill")}
            </p>
          ) : null}
        </div>
      ) : null}

      {line.longSkills.length + line.notMeasured.length > 0 ? (
        <ul class="context-notes">
          {line.longSkills.map((skill) => (
            <li key={skill.path}>
              <Icon name="alert" /> <span class="mono">{skill.path}</span>
              <span class="muted">
                {" "}
                · long description, about {formatTokens(
                  skill.estimatedTokens,
                )}{" "}
                tokens
              </span>
            </li>
          ))}
          {line.notMeasured.map((note) => (
            <li key={note} class="muted">
              Not measured: {note}
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

export function ContextCost({ lines }: { lines: ContextCostLine[] }) {
  return (
    <div class="context-grid">
      {lines.map((line) => (
        <ContextTile key={line.target} line={line} />
      ))}
    </div>
  );
}
