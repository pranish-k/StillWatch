/**
 * Test builders. Every event's facts come from the real extractor, as the
 * collector computes them, so each test exercises the facts the guard reuses.
 * Paths are fake and nothing here touches the filesystem.
 */
import { extractFacts } from '@stillwatch/facts';
import type {
  EventKind,
  GuardDecision,
  GuardEvent,
  GuardInput,
  GuardMode,
  JsonObject,
  ToolCall,
  ToolCategory,
} from '@stillwatch/schema';
import { decide } from '../src/index';

export const HOME = '/home/u';
export const REPO = '/home/u/proj';
export const SW_HOME = '/home/u/.stillwatch';
export const SETTINGS = '/home/u/.claude/settings.json';
export const HOOK_SCRIPT = '/home/u/.stillwatch/bin/hook.sh';
const T0 = 1_700_000_000_000;

/** A redaction marker built at runtime, never a literal secret. */
export function marker(detector: string, fingerprint = 'ab12cd34'): string {
  return '[REDACTED:' + detector + ':' + fingerprint + ']';
}

let counter = 0;

type ToolSpec = {
  input?: JsonObject;
  filePath?: string | null;
  url?: string | null;
  command?: string | null;
  sandboxDisabled?: boolean;
};

function event(kind: EventKind, data: unknown, tool: ToolCall | null): GuardEvent {
  counter += 1;
  const e = {
    id: `ev-${counter}`,
    sourceId: `src-${counter}`,
    agent: 'claude-code',
    sessionId: 'session-1',
    agentId: null,
    agentType: null,
    promptId: null,
    sourceEvent: kind,
    ts: T0 + counter * 1000,
    cwd: REPO,
    permissionMode: 'default',
    transcriptPath: null,
    tool,
    kind,
    data,
    facts: {
      v: 0,
      files: [],
      commands: [],
      urls: [],
      domains: [],
      packages: [],
      signals: [],
      secrets: [],
    },
  } as GuardEvent;
  e.facts = extractFacts(e, { home: HOME, stillwatchHome: SW_HOME });
  return e;
}

/** A pending call: the `tool.pre` event of one tool use. */
export function tool(name: string, category: ToolCategory, spec: ToolSpec = {}): GuardEvent {
  const call: ToolCall = {
    name,
    useId: `toolu-${counter + 1}`,
    category,
    input: spec.input ?? {},
    response: null,
    error: null,
    isInterrupt: null,
    durationMs: null,
    mcpServer: name.startsWith('mcp__') ? { name: name.split('__')[1] ?? '', source: null } : null,
    filePath: spec.filePath ?? null,
    url: spec.url ?? null,
    command: spec.command ?? null,
    sandboxDisabled: spec.sandboxDisabled ?? false,
    runInBackground: false,
    changedFiles: [],
  };
  return event('tool.pre', {}, call);
}

export const bash = (command: string, extra: ToolSpec = {}): GuardEvent =>
  tool('Bash', 'shell', { ...extra, command, input: { command } });

export const read = (path: string): GuardEvent =>
  tool('Read', 'file.read', { filePath: path, input: { file_path: path } });

export const write = (path: string, content: string): GuardEvent =>
  tool('Write', 'file.write', { filePath: path, input: { file_path: path, content } });

export const edit = (path: string, oldString: string, newString: string): GuardEvent =>
  tool('Edit', 'file.edit', {
    filePath: path,
    input: { file_path: path, old_string: oldString, new_string: newString },
  });

export const fetch = (url: string): GuardEvent =>
  tool('WebFetch', 'web.fetch', { url, input: { url, prompt: 'Summarize the page.' } });

/** The session so far: prompts and calls that ran, or were denied. */
export class Session {
  readonly history: GuardEvent[] = [];

  prompt(text: string, origin: 'user' | 'task_notification' = 'user'): this {
    this.history.push(event('prompt.submit', { prompt: text, origin, sessionTitle: null }, null));
    return this;
  }

  /** A call that ran: its tool.pre and tool.post. */
  ran(call: GuardEvent): this {
    this.history.push(call);
    if (call.tool !== null)
      this.history.push(event('tool.post', {}, { ...call.tool, response: 'ok' }));
    return this;
  }

  /** A call the user declined: its tool.pre and permission.denied. */
  denied(call: GuardEvent): this {
    this.history.push(call);
    if (call.tool !== null)
      this.history.push(event('permission.denied', { reason: 'declined' }, call.tool));
    return this;
  }

  /** A file tool call that failed, for example a missing file. */
  failed(call: GuardEvent): this {
    this.history.push(call);
    if (call.tool !== null)
      this.history.push(event('tool.failure', {}, { ...call.tool, error: 'File does not exist.' }));
    return this;
  }
}

export type Options = {
  mode?: GuardMode;
  session?: Session;
  knownDomains?: string[];
  installed?: boolean;
};

export function inputFor(call: GuardEvent, o: Options = {}): GuardInput {
  return {
    mode: o.mode ?? 'ask',
    call,
    history: o.session?.history ?? new Session().prompt('Please fix the failing test.').history,
    knownDomains: o.knownDomains ?? [],
    home: HOME,
    stillwatchHome: SW_HOME,
    repoRoots: [REPO],
    install: o.installed === false ? null : { settingsPath: SETTINGS, hookScript: HOOK_SCRIPT },
  };
}

export function decideFor(call: GuardEvent, o: Options = {}): GuardDecision | null {
  return decide(inputFor(call, o));
}
