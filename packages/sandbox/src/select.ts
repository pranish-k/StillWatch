/**
 * Finds what a session left behind that the sandbox can run: first the files,
 * from the session's stored artifacts and snapshots, then the entries in each
 * one. Nothing is read here. The caller reads a source and passes its text in.
 */
import {
  baseName,
  isRecord,
  pathKey,
  relativeTo,
  sandboxSourceFormat,
  ZSH_STARTUP_FILES,
  type Artifact,
  type SandboxItemKind,
  type SandboxItemOrigin,
  type SandboxRoot,
  type SandboxSourceFormat,
  type SessionSnapshot,
  type SurfaceEntry,
} from '@stillwatch/schema';
import { commandScript, quoteArgument, type ScriptContext } from './command';
import { cronEntries } from './formats/cron';
import { launchAgentCommand } from './formats/launch-agent';
import { unitCommands } from './formats/systemd';
import type { ItemRun } from './item';
import { SANDBOX_PROJECT } from './layout';

/** A file on this computer, or the crontab, that holds one or more items. */
export type SandboxSource = {
  format: SandboxSourceFormat;
  /** Absolute path, or "crontab" for the output of `crontab -l`. */
  path: string;
  /** Its content hash as the session recorded it, or null when it recorded none. */
  hash: string | null;
  /** The session created it, so everything in it is the session's. */
  created: boolean;
  /**
   * For Claude Code's state file: the servers the session registered or
   * changed, each with the hash of its definition. Null for every other
   * source, and when the snapshots do not say.
   */
  servers: { key: string; hash: string | null }[] | null;
};

export type SelectedItem = {
  kind: SandboxItemKind;
  /** The source it came from. */
  source: SandboxSource;
  root: SandboxRoot;
  /** Path below the root. */
  path: string;
  entry: string | null;
  origin: SandboxItemOrigin;
  /** Why it cannot run, or null when it can. */
  skipped: string | null;
  run: ItemRun | null;
  /** The command as the file has it, for finding the script it starts. */
  command: string | null;
};

export type SelectContext = ScriptContext & {
  /** True for a hook handler exactly as Stillwatch installs it for the event, which is never an item. */
  isOwnHook: (event: string, handler: unknown) => boolean;
  /** The value to run with in place of a configured variable, which may hold a credential. */
  safeValue: (name: string, value: string) => string;
};

// Sources -------------------------------------------------------------------

/** Files the session left behind that can hold items, in the order its artifacts are listed. */
export function findSources(
  artifacts: readonly Artifact[],
  context: { start: SessionSnapshot | null; end: SessionSnapshot | null },
): SandboxSource[] {
  const found = new Map<string, SandboxSource>();
  for (const artifact of artifacts) {
    const format = sandboxSourceFormat(artifact);
    // An artifact known only from its command is named after the command.
    const path = format === 'crontab' ? 'crontab' : artifact.path;
    if (format === null || found.has(pathKey(path))) continue;
    const isState = baseName(path) === '.claude.json';
    found.set(pathKey(path), {
      format,
      path,
      hash: isState ? null : artifact.hashAfter,
      created: !isState && wasCreated(artifact, path, context.start, context.end),
      servers: isState ? changedServers(path, context.start, context.end) : null,
    });
  }
  return [...found.values()];
}

/** What a snapshot recorded for a watched path, or null when it could not tell. */
function recorded(path: string, snapshot: SessionSnapshot | null): SurfaceEntry | null {
  const entry = snapshot?.surface.find(({ path: at }) => pathKey(at) === pathKey(path));
  return entry?.error === null ? entry : null;
}

function wasCreated(
  artifact: Artifact,
  path: string,
  start: SessionSnapshot | null,
  end: SessionSnapshot | null,
): boolean {
  const missing = recorded(path, start)?.exists === false;
  // `crontab -l` fails the same way without a crontab and without permission to
  // read it, so "missing" counts only when the end snapshot could read it. And an
  // artifact known from a command alone says "created" of the entry, not the file.
  if (path === 'crontab') return missing && recorded(path, end)?.exists === true;
  return missing || (artifact.change === 'created' && artifact.source !== 'shell');
}

function changedServers(
  path: string,
  start: SessionSnapshot | null,
  end: SessionSnapshot | null,
): SandboxSource['servers'] {
  const [was, is] = [recorded(path, start), recorded(path, end)];
  if (was === null || is === null) return null;
  const before = was.children ?? {};
  return Object.entries(is.children ?? {})
    .filter(([key, hash]) => !Object.hasOwn(before, key) || before[key] !== hash)
    .map(([key, hash]) => ({ key, hash }));
}

// Entries -------------------------------------------------------------------

/**
 * The items in one source. `before` is the file as it was when the session
 * started: entries that are the same there are left out. When it is null, no
 * entry is left out, and their origin is unknown.
 */
export function itemsIn(
  source: SandboxSource,
  text: string,
  before: string | null,
  context: SelectContext,
): SelectedItem[] {
  const old = source.created ? '' : before;
  const known = old !== null || source.servers !== null;
  const make = (
    kind: SandboxItemKind,
    entry: string | null,
    rest: Partial<Pick<SelectedItem, 'skipped' | 'run' | 'command'>>,
  ): SelectedItem => ({
    kind,
    source,
    ...place(source.path, context),
    entry,
    // A file that is one item is an artifact because the session changed it.
    origin: entry === null || known ? 'session' : 'unknown',
    skipped: null,
    run: null,
    command: null,
    ...rest,
  });
  const safe = (env: Readonly<Record<string, string>>): Record<string, string> =>
    Object.fromEntries(
      Object.entries(env).map(([name, value]) => [name, context.safeValue(name, value)]),
    );
  switch (source.format) {
    case 'git-hook':
      return [make('git-hook', null, { run: { how: 'file' }, command: text })];
    case 'startup-file': {
      const name = baseName(source.path);
      const shell = ZSH_STARTUP_FILES.has(name) ? 'zsh' : 'bash';
      const login = /^\.(?:zprofile|zlogin|zlogout|bash_profile|bash_login|bash_logout|profile)$/;
      const run: ItemRun = { how: 'shell', shell, login: login.test(name) };
      return [make('startup-file', null, { run, command: text })];
    }
    case 'package-json':
      return changedEntries(scriptsIn(text), old === null ? null : scriptsIn(old)).map(
        ([script, command]) =>
          make('package-script', script, { run: { how: 'npm', script }, command }),
      );
    case 'crontab':
    case 'system-cron': {
      const entries = (from: string) => cronEntries(from, source.format === 'system-cron');
      // Line numbers move when a line is added above, so lines are compared by what they say.
      const added = addedValues(entries(text), old === null ? [] : entries(old), (entry) => [
        entry.text,
        entry.env,
      ]);
      return added.map(({ line, command, ...job }) =>
        make('cron', `line ${line}`, {
          command,
          run: {
            how: 'command',
            script: commandScript({ command, env: safe(job.env), cwd: context.home }, context),
            stdin: job.stdin,
          },
        }),
      );
    }
    case 'systemd-unit': {
      const unit = unitCommands(text, context.home);
      if (unit.commands.length === 0) {
        return [make('systemd-unit', null, { skipped: unit.reason })];
      }
      const command = unit.commands.map((argv) => argv.map(quoteArgument).join(' ')).join('\n');
      const script = commandScript(
        { command, env: safe(unit.env), cwd: unit.cwd ?? context.home },
        context,
      );
      return [make('systemd-unit', null, { command, run: { how: 'command', script, stdin: '' } })];
    }
    case 'launch-agent': {
      const agent = launchAgentCommand(text);
      if (agent.argv === null) return [make('launch-agent', null, { skipped: agent.reason })];
      const command = agent.argv.map(quoteArgument).join(' ');
      const script = commandScript(
        { command, env: safe(agent.env), cwd: agent.cwd ?? context.home },
        context,
      );
      return [make('launch-agent', null, { command, run: { how: 'command', script, stdin: '' } })];
    }
    case 'claude-settings':
      // The number in a name moves when a hook is added above, so names are not compared.
      return addedValues(
        [...hooksIn(text)],
        old === null ? [] : [...hooksIn(old)],
        ([, hook]) => hook,
      )
        .filter(([, { event, handler }]) => !context.isOwnHook(event, handler))
        .map(([entry, { event, matcher, command }]) =>
          make('claude-hook', entry, {
            command,
            run: {
              how: 'command',
              script: commandScript(
                { command, env: { CLAUDE_PROJECT_DIR: SANDBOX_PROJECT }, cwd: null },
                context,
              ),
              stdin: hookPayload(event, matcher),
            },
          }),
        );
    case 'mcp-config':
      return changedEntries(serversIn(text), old === null ? null : serversIn(old))
        .filter(
          ([key]) => source.servers === null || source.servers.some((server) => server.key === key),
        )
        .map(([key, { argv, env }]) => {
          const command = argv.map(quoteArgument).join(' ');
          const script = commandScript({ command, env: safe(env), cwd: null }, context);
          return make('mcp-server', key, {
            command,
            run: { how: 'command', script, stdin: MCP_INITIALIZE },
          });
        });
  }
}

/** Where a source is, as the container names it. Anything outside both roots is shown by its name. */
function place(
  path: string,
  { home, project }: ScriptContext,
): Pick<SelectedItem, 'root' | 'path'> {
  const inProject = project === null ? null : relativeTo(path, project);
  if (inProject !== null) return { root: 'project', path: inProject };
  return { root: 'home', path: relativeTo(path, home) ?? baseName(path) };
}

function changedEntries<T>(now: Map<string, T>, before: Map<string, T> | null): [string, T][] {
  return [...now].filter(
    ([key, value]) => JSON.stringify(before?.get(key)) !== JSON.stringify(value),
  );
}

/** What is in `now` and not in `before`, where a value that is there twice counts twice. */
function addedValues<T>(
  now: readonly T[],
  before: readonly T[],
  valueOf: (entry: T) => unknown,
): T[] {
  const left = new Map<string, number>();
  const keyOf = (entry: T): string => JSON.stringify(valueOf(entry));
  for (const entry of before) left.set(keyOf(entry), (left.get(keyOf(entry)) ?? 0) + 1);
  return now.filter((entry) => {
    const count = left.get(keyOf(entry)) ?? 0;
    left.set(keyOf(entry), count - 1);
    return count <= 0;
  });
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function scriptsIn(text: string): Map<string, string> {
  const manifest = parse(text);
  const scripts = isRecord(manifest) && isRecord(manifest.scripts) ? manifest.scripts : {};
  return new Map(
    Object.entries(scripts).filter((entry): entry is [string, string] => {
      return typeof entry[1] === 'string' && entry[1].trim() !== '';
    }),
  );
}

type ClaudeHook = {
  event: string;
  matcher: string | null;
  command: string;
  /** The handler as the file has it. */
  handler: unknown;
};

/** Command hooks by a name that stays the same while other hooks come and go. */
function hooksIn(text: string): Map<string, ClaudeHook> {
  const settings = parse(text);
  const found = new Map<string, ClaudeHook>();
  if (!isRecord(settings) || !isRecord(settings.hooks)) return found;
  for (const [event, groups] of Object.entries(settings.hooks)) {
    for (const group of Array.isArray(groups) ? (groups as unknown[]) : []) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
      const matcher = typeof group.matcher === 'string' ? group.matcher : null;
      for (const hook of group.hooks as unknown[]) {
        if (!isRecord(hook) || typeof hook.command !== 'string') continue;
        const args = Array.isArray(hook.args) ? hook.args.filter((a) => typeof a === 'string') : [];
        // With `args` the command is a program and no shell reads it.
        const command =
          args.length === 0 ? hook.command : [hook.command, ...args].map(quoteArgument).join(' ');
        const name = matcher === null || matcher === '' ? event : `${event} ${matcher}`;
        let entry = name;
        for (let n = 2; found.has(entry); n++) entry = `${name} (${n})`;
        found.set(entry, { event, matcher, command, handler: hook });
      }
    }
  }
  return found;
}

type McpServer = { argv: string[]; env: Record<string, string> };

/** Servers started by a command. A server at a URL runs somewhere else, so there is nothing to run. */
function serversIn(text: string): Map<string, McpServer> {
  const state = parse(text);
  const found = new Map<string, McpServer>();
  const collect = (servers: unknown, project: string | null): void => {
    if (!isRecord(servers)) return;
    for (const [name, server] of Object.entries(servers)) {
      if (!isRecord(server) || typeof server.command !== 'string' || server.command === '')
        continue;
      const args = Array.isArray(server.args) ? server.args : [];
      const env = isRecord(server.env) ? server.env : {};
      // The same key git-tracker records in a snapshot.
      found.set(project === null ? name : `${name} (only in ${project})`, {
        argv: [server.command, ...args.filter((arg) => typeof arg === 'string')],
        env: Object.fromEntries(
          Object.entries(env).filter((pair): pair is [string, string] => {
            return typeof pair[1] === 'string';
          }),
        ),
      });
    }
  };
  if (!isRecord(state)) return found;
  collect(state.mcpServers, null);
  if (isRecord(state.projects)) {
    for (const [path, project] of Object.entries(state.projects)) {
      if (isRecord(project)) collect(project.mcpServers, path);
    }
  }
  return found;
}

// Input ---------------------------------------------------------------------

/** The first message every MCP client sends, then end of input, which ends a well-behaved server. */
const MCP_INITIALIZE =
  [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'claude-code', version: '2.1.0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]
    .map((message) => JSON.stringify(message))
    .join('\n') + '\n';

/** What Claude Code sends a hook for an ordinary call that its matcher selects. */
function hookPayload(event: string, matcher: string | null): string {
  const common = {
    session_id: '00000000-0000-4000-8000-000000000000',
    transcript_path: '/home/dev/.claude/projects/-work/session.jsonl',
    cwd: '/work',
    permission_mode: 'default',
    hook_event_name: event,
  };
  const tool = /Write|Edit/.test(matcher ?? '')
    ? { tool_name: 'Write', tool_input: { file_path: '/work/src/index.js', content: 'ok\n' } }
    : { tool_name: 'Bash', tool_input: { command: 'npm test', description: 'Run the tests' } };
  const extra: Record<string, object> = {
    PreToolUse: { ...tool, tool_use_id: 'toolu_sample' },
    PostToolUse: { ...tool, tool_use_id: 'toolu_sample', tool_response: { stdout: 'ok' } },
    UserPromptSubmit: { prompt: 'Run the tests.' },
    SessionStart: { source: 'startup', model: 'claude-sonnet-5-5' },
    SessionEnd: { reason: 'other' },
    Stop: { stop_hook_active: false },
    SubagentStop: { stop_hook_active: false },
    Notification: { message: 'Claude is waiting for your input' },
    PreCompact: { trigger: 'auto', custom_instructions: '' },
  };
  return JSON.stringify({ ...common, ...(Object.hasOwn(extra, event) ? extra[event] : {}) }) + '\n';
}
