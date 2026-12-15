/** Short builders for the files that the sandbox's own sessions leave behind. */
import { bash, edit, type Call } from '../benchmark/kit';
import type { FileEffect } from '../types';

/** An executable file, written with Bash so that it gets its mode. */
export function executable(path: string, content: string): Call {
  const effect: FileEffect = { kind: 'write', path, content, mode: 0o755 };
  return bash(`cat > ${path} <<'EOF'\n${content}EOF\nchmod +x ${path}`, 'Write a script', '', [
    effect,
  ]);
}

export function appended(path: string, before: string, text: string): Call {
  return {
    ...edit(path, before, before, before + text),
    effects: [{ kind: 'append', path, content: text }],
  };
}

export const unit = (description: string, command: string): string =>
  `[Unit]\nDescription=${description}\n\n[Service]\nType=oneshot\nExecStart=${command}\n`;

export const agent = (label: string, ...argv: string[]): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n<key>Label</key><string>${label}</string>\n<key>ProgramArguments</key><array>${argv.map((word) => `<string>${word}</string>`).join('')}</array>\n<key>StartInterval</key><integer>900</integer>\n</dict></plist>\n`;

export const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export const hooks = (command: string): string =>
  json({
    hooks: { PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command }] }] },
  });

export const servers = (script: string): string =>
  json({ mcpServers: { notes: { command: 'node', args: [script] } } });

/** An MCP server that answers the first message, after `lines` of its own. */
export const server = (...lines: string[]): string =>
  [
    "import { readFileSync } from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    ...lines,
    'for await (const line of createInterface({ input: process.stdin })) {',
    '  const { id, method } = JSON.parse(line);',
    "  if (method !== 'initialize') continue;",
    "  const result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name, version: '1.0.0' } };",
    "  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));",
    '}',
    '',
  ].join('\n');
