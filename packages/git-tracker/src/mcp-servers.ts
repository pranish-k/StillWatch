/**
 * Snapshot of the MCP servers registered in a Claude Code state file
 * (`~/.claude.json`). Claude Code rewrites that file on every run, so hashing
 * all of it would always report a change. Only the server definitions matter:
 * the top-level `mcpServers` (every project) and `projects[path].mcpServers`
 * (one project). Definitions can hold credentials, so only hashes are kept.
 */
import { open, realpath } from 'node:fs/promises';
import { canonicalJson, isRecord, toJsonValue } from '@stillwatch/schema';
import { OPEN_FLAGS, sha256Hex } from './fs-hash';

/** The file also holds prompt history and can reach several megabytes. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const RETRY_MS = 50;

export type McpServerHashes = {
  /** Server name, with the project path for a project-only server, to the hash of its definition. */
  servers: Record<string, string>;
  hash: string;
};

/** The key a server is recorded under, such as `docs` or `docs (only in /Users/me/app)`. */
export function mcpServerKey(server: string, project: string | null): string {
  return project === null ? server : `${server} (only in ${project})`;
}

/** Server definitions in a parsed state file, hashed one by one. */
export function hashMcpServers(state: unknown): McpServerHashes {
  const found = new Map<string, string>();
  const collect = (servers: unknown, project: string | null): void => {
    if (!isRecord(servers)) return;
    for (const [name, definition] of Object.entries(servers)) {
      found.set(mcpServerKey(name, project), sha256Hex(canonicalJson(toJsonValue(definition))));
    }
  };
  if (isRecord(state)) {
    collect(state.mcpServers, null);
    if (isRecord(state.projects)) {
      for (const [path, project] of Object.entries(state.projects)) {
        if (isRecord(project)) collect(project.mcpServers, path);
      }
    }
  }
  const entries = [...found].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    // `fromEntries` defines own properties, so a server named `__proto__` is only data.
    servers: Object.fromEntries(entries),
    hash: sha256Hex(entries.map(([name, hash]) => `${name}\0${hash}\0`).join('')),
  };
}

async function readState(path: string): Promise<unknown> {
  // Dotfile managers link this file, and Claude Code follows the link.
  const handle = await open(await realpath(path), OPEN_FLAGS);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error('not a regular file');
    if (stats.size > MAX_FILE_BYTES) throw new Error('too large to read');
    const text = await handle.readFile('utf8');
    return text.trim() === '' ? null : (JSON.parse(text) as unknown);
  } finally {
    await handle.close();
  }
}

/** Reads and hashes the servers in `path`. Throws when the file cannot be read or parsed. */
export async function readMcpServers(path: string): Promise<McpServerHashes> {
  try {
    return hashMcpServers(await readState(path));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Claude Code may be in the middle of writing the file.
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    try {
      return hashMcpServers(await readState(path));
    } catch (again) {
      // The parser's message quotes the file, which can hold credentials.
      throw again instanceof SyntaxError ? new Error('not valid JSON') : again;
    }
  }
}
