import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { displayPath } from '@stillwatch/schema';
import { CliError, UsageError, parse } from '../args';
import { openStoreIfExists, stillwatchHome } from '../common';
import { clean, type Ctx } from '../output';
import { VERSION } from '../version';

/**
 * Runs the MCP server until the client closes standard input. Standard output
 * belongs to the protocol, so everything meant for people goes to standard error.
 */
export async function mcpCommand(ctx: Ctx, args: string[]): Promise<number> {
  const { values } = parse('mcp', args, {
    project: { type: 'string' },
    'all-projects': { type: 'boolean' },
  });
  const all = values['all-projects'] === true;
  if (all && values.project !== undefined) {
    throw new UsageError('choose one of --project and --all-projects', 'mcp');
  }
  const { deps } = ctx;
  const home = stillwatchHome(ctx);
  const root = all ? null : await projectRoot(ctx, values.project);
  const label = root === null ? null : `project ${displayPath(root, null, deps.home)}`;

  if (deps.stdinIsTTY) {
    ctx.err('This is an MCP server: an MCP client starts it and talks to it over standard input.');
    ctx.err('Add it to Claude Code with:');
    ctx.err('  claude mcp add --scope user stillwatch -- stillwatch mcp');
    ctx.err('Press Ctrl-C to stop.');
  }
  const server = deps.mcpServer.createMcpServer({
    version: VERSION,
    scope:
      root === null || label === null
        ? { kind: 'all' }
        : { kind: 'project', projectId: deps.storage.projectIdFor(root), label },
    home: deps.home,
    now: () => deps.now(),
    openStore: () => openStoreIfExists(ctx, home, true),
    onError: (message) => {
      ctx.err(`stillwatch mcp: ${clean(message)}`);
    },
  });
  await deps.mcpServer.serveStdio({ ...deps.stdio, server });
  return 0;
}

/**
 * The project whose sessions are served. Claude Code names it in
 * `CLAUDE_PROJECT_DIR`; other clients start the server in it. Resolved the way
 * the collector files sessions: the repository root, else the directory.
 */
async function projectRoot(ctx: Ctx, option: string | undefined): Promise<string> {
  const { deps } = ctx;
  const fromClient = deps.env.CLAUDE_PROJECT_DIR ?? '';
  const dir = resolve(deps.cwd, option ?? (fromClient === '' ? '.' : fromClient));
  if (option !== undefined && !(await isDirectory(dir))) {
    throw new CliError(`${ctx.path(dir)} is not a directory.`);
  }
  return (await deps.findRepoRoot(dir)) ?? dir;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
