/**
 * Pure helpers for Model Context Protocol tool calls. Claude Code names an MCP
 * tool `mcp__<server>__<tool>`; everything else about the call depends on the
 * server, so these helpers only read conventions that many servers share.
 */
import type { JsonObject, JsonValue } from './json';

const PREFIX = 'mcp__';

export type McpToolName = { server: string; tool: string };

/** Splits `mcp__<server>__<tool>`, or returns null for any other tool name. */
export function parseMcpToolName(name: string): McpToolName | null {
  if (!name.startsWith(PREFIX)) return null;
  const rest = name.slice(PREFIX.length);
  const end = rest.indexOf('__');
  const server = end === -1 ? rest : rest.slice(0, end);
  if (server === '') return null;
  return { server, tool: end === -1 ? '' : rest.slice(end + 2) };
}

/**
 * A server name the way Claude Code writes it in tool names, so one server has
 * one name whether it came from a tool name or from the hook payload.
 */
export function mcpServerName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_');
}

/** An input key in one spelling: `file_path`, `filePath`, and `file-path` are the same key. */
export function normalizeInputKey(key: string): string {
  return key.replace(/[_-]/g, '').toLowerCase();
}

/** Keys under which file-writing MCP tools take the new content. */
const CONTENT_KEYS: ReadonlySet<string> = new Set([
  'content',
  'contents',
  'text',
  'data',
  'body',
  'filetext',
  'filecontent',
  'newtext',
  'newstring',
  'newstr',
  'newsource',
  'newcontent',
]);

/** Keys under which editing tools take the text that gets replaced. */
const REPLACED_KEYS: ReadonlySet<string> = new Set([
  'oldtext',
  'oldstring',
  'oldstr',
  'oldcontent',
]);

const MAX_DEPTH = 6;
const MAX_PARTS = 200;

/** Text an MCP tool call was asked to write, such as `content` or `edits[].newText`. */
export function mcpWrittenText(input: JsonObject): string[] {
  return textUnder(input, CONTENT_KEYS);
}

/** Text an MCP tool call was asked to replace, such as `edits[].oldText`. */
export function mcpReplacedText(input: JsonObject): string[] {
  return textUnder(input, REPLACED_KEYS);
}

function textUnder(input: JsonObject, keys: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const walk = (value: JsonValue, key: string, depth: number): void => {
    if (out.length >= MAX_PARTS || depth > MAX_DEPTH) return;
    if (typeof value === 'string') {
      if (keys.has(key) && value !== '') out.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, key, depth + 1);
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, normalizeInputKey(k), depth + 1);
    }
  };
  walk(input, '', 0);
  return out;
}
