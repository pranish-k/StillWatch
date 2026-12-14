/** MCP servers: the ones a session called, and changes to the registered ones. */
import {
  mcpServerName,
  parseMcpToolName,
  type AnalysisInput,
  type McpServerRecord,
} from '@stillwatch/schema';
import type { SnapshotChange, ToolCallGroup } from './context';

/** A session can call many tools of one server; the report needs only the main ones. */
const MAX_TOOLS = 50;

const MAX_SERVERS_NAMED = 5;

/** What changed in the registered servers, such as "added docs, db; removed old". */
export function serverChangeText(servers: SnapshotChange['servers']): string {
  const parts: string[] = [];
  for (const [change, verb] of [
    ['created', 'added'],
    ['modified', 'changed'],
    ['deleted', 'removed'],
  ] as const) {
    const names = servers.filter((s) => s.change === change).map((s) => s.name);
    if (names.length === 0) continue;
    const rest = names.length - MAX_SERVERS_NAMED;
    const shown = names.slice(0, MAX_SERVERS_NAMED).join(', ');
    parts.push(`${verb} ${shown}${rest > 0 ? ` and ${rest} more` : ''}`);
  }
  return parts.join('; ');
}

/** One record per server the session called, in first-use order. */
export function buildMcpServers(
  input: AnalysisInput,
  calls: readonly ToolCallGroup[],
): McpServerRecord[] {
  const known = new Set(input.prior.knownMcpServers);
  const byName = new Map<string, McpServerRecord>();
  for (const call of calls) {
    const server = call.tool.mcpServer;
    // A denied call never reached the server.
    if (server === null || server.name === '' || call.denied !== null) continue;
    const name = mcpServerName(server.name);
    let record = byName.get(name);
    if (record === undefined) {
      record = {
        sessionId: input.session.id,
        name,
        source: server.source,
        firstEventId: call.first.id,
        calls: 0,
        failures: 0,
        tools: [],
        isNew: !known.has(name),
      };
      byName.set(name, record);
    }
    record.calls += 1;
    record.source ??= server.source;
    if (call.failure !== null) record.failures += 1;
    const toolName = parseMcpToolName(call.tool.name)?.tool ?? call.tool.name;
    const tool = record.tools.find((t) => t.name === toolName);
    if (tool !== undefined) tool.calls += 1;
    else if (record.tools.length < MAX_TOOLS) record.tools.push({ name: toolName, calls: 1 });
  }
  for (const record of byName.values())
    record.tools.sort((a, b) => b.calls - a.calls || (a.name < b.name ? -1 : 1));
  return [...byName.values()];
}
