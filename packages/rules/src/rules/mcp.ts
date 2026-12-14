/** MCP: servers no earlier session called. */
import type { FindingDraft, RuleFn } from '../findings';
import { eventDraft } from './common';

const MAX_TOOLS_NAMED = 3;

export const newMcpServer: RuleFn = (ctx) => {
  const out: FindingDraft[] = [];
  for (const record of ctx.mcpServers) {
    if (!record.isNew) continue;
    const first = ctx.events.filter((e) => e.id === record.firstEventId);
    const named = record.tools.slice(0, MAX_TOOLS_NAMED).map((t) => t.name);
    const more = record.tools.length - named.length;
    const tools = `${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
    out.push(
      eventDraft(first, {
        ruleId: 'mcp.new_server',
        severity: 'low',
        title: 'New MCP server used',
        reason: `The session called the MCP server ${record.name} (${tools}), which no earlier session used. Stillwatch records the calls and their results, not what the server does with them.`,
        subject: record.name,
      }),
    );
  }
  return out;
};
