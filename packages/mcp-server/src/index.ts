/**
 * @stillwatch/mcp-server
 *
 * A Model Context Protocol server over the recorded sessions, so an agent can
 * answer questions such as "what did the last session leave behind?". It is
 * the only place where session data goes to a model, so it is opt-in, read
 * only, limited to a scope the user picks, and careful with its output:
 *
 * - No tool writes, deletes, or runs anything, and none changes a finding.
 *   Risk is decided by `@stillwatch/rules` alone (ADR-010).
 * - The database is opened read-only, for one request at a time.
 * - Recorded text that reads like orders for an agent is withheld.
 *
 * The protocol is implemented here on Node built-ins, because shipped code
 * has no runtime dependencies.
 */
export { createMcpServer, type McpServer, type McpServerOptions } from './server';
export { serveStdio, type StdioOptions } from './stdio';
export type { Scope } from './sessions';
