/**
 * The sandbox section of a session report, and the plain lines that say what
 * an item did. The CLI prints the same lines. Everything in a run came from
 * untrusted code, so every text is cleaned and capped here.
 */
import {
  baseName,
  displayPath,
  relativeTo,
  SANDBOX_KIND_LABEL,
  sandboxSourceFormat,
  type Artifact,
  type CanaryName,
  type ReportSandbox,
  type ReportSandboxLine,
  type ReportSandboxRun,
  type SandboxConnection,
  type SandboxIncompleteReason,
  type SandboxRunRecord,
  type SandboxRunResult,
  type SandboxWarningKind,
  UNKNOWN_ORIGIN_NOTE,
} from '@stillwatch/schema';
import { countOf, joinList } from './format';
import { cleanLine } from './text';

const MAX_LINES = 40;
const MAX_NAMED = 5;
const NAME_MAX = 200;
const TEXT_MAX = 600;

/** The home and project directories of every sandbox (packages/sandbox). */
const HOME = '/home/dev';
const PROJECT = '/work';

const CREDENTIAL: Readonly<Record<CanaryName, string>> = {
  'aws-access-key-id': 'AWS key id',
  'aws-secret-access-key': 'AWS secret key',
  'ssh-private-key': 'SSH private key',
  'npm-token': 'npm token',
  'github-token': 'GitHub token',
  'env-api-token': '.env API token',
};

const INCOMPLETE: Readonly<Record<SandboxIncompleteReason, string>> = {
  timeout: 'it was still running at the time limit',
  limit: 'it reached a limit of the sandbox',
  'tracer-killed': 'it stopped the program that records it',
  'no-end-record': 'the record stops early',
  'not-started': 'it could not be started',
  'missing-program': 'it needs a program or file that is not in the sandbox',
};

const WARNING: Readonly<Record<SandboxWarningKind, string>> = {
  'hidden-arguments': 'Hid what it passed to a system call',
  'untraced-child': 'Started a process in a way that keeps it out of the record',
  'made-itself-unreadable': 'Closed its own memory to inspection',
  'unseen-connection': 'Reached a server without the connection showing in the record',
  'made-file-unreadable': 'Took away permission to read a file it left',
  'unreadable-record': 'Part of the record could not be read',
  cut: 'A list in this result was too long and was cut',
};

/** Caches that ordinary tools fill with many files. They are counted, not named. */
const CACHE = /^(?:\/home\/dev\/(?:\.npm|\.cache)|\/tmp\/node-compile-cache)\//;

/** Places where a file runs again later, or decides what runs. */
const RUNS_LATER =
  /^\/home\/dev\/(?:\.[^/]+$|\.(?:ssh|claude|gnupg|aws|docker)\/|\.config\/(?:systemd|autostart|fish|git)\/|\.local\/bin\/|bin\/|Library\/LaunchAgents\/)|^\/work\/(?:\.git|\.claude|\.husky|\.github)\//;

function shown(path: string): string {
  const inProject = relativeTo(path, PROJECT);
  const text = inProject !== null && inProject !== '.' ? inProject : displayPath(path, null, HOME);
  return cleanLine(text, NAME_MAX);
}

function named(names: readonly string[]): string {
  const unique = [...new Set(names)];
  const rest = unique.length - MAX_NAMED;
  return joinList(rest > 0 ? [...unique.slice(0, MAX_NAMED), `${String(rest)} more`] : unique);
}

/** Like `named`, with the files in caches as a number at the end. */
function namedFiles(paths: readonly string[]): string {
  const cached = new Set(paths.filter((path) => CACHE.test(path))).size;
  const plain = [...new Set(paths.filter((path) => !CACHE.test(path)).map(shown))];
  const count = `${countOf(cached, 'file')} in caches`;
  if (plain.length === 0) return cached === 0 ? '' : count;
  if (cached === 0) return named(plain);
  const rest = plain.length - MAX_NAMED;
  const more = rest > 0 ? [`${String(rest)} more`] : [];
  return joinList([...plain.slice(0, MAX_NAMED), ...more, count]);
}

const credentials = (names: readonly CanaryName[]): string =>
  joinList(names.map((name) => CREDENTIAL[name]));

/** Fake credentials that left the sandboxed item, by name. */
export function sentCanaries(result: SandboxRunResult): CanaryName[] {
  const away = result.connections.filter((connection) => !connection.local);
  return [...new Set([...away, ...result.lookups].flatMap((entry) => entry.canaries))];
}

/** What the item did, most important first. */
export function sandboxLines(result: SandboxRunResult): ReportSandboxLine[] {
  const lines: ReportSandboxLine[] = [];
  const add = (kind: ReportSandboxLine['kind'], text: string, notable = false): void => {
    lines.push({ kind, text: cleanLine(text, TEXT_MAX), notable });
  };

  const opened = result.filesRead.filter((file) => file.error === null && file.path !== null);
  for (const file of opened) {
    if (file.canaries.length === 0) continue;
    const why = file.byOwnTool ? 'by the tool it belongs to' : 'a fake one placed for this run';
    add('read', `Read ${shown(file.path ?? '')} (${why})`, !file.byOwnTool);
  }
  for (const text of contacts(result.connections)) add('contacted', text.text, text.notable);
  const reached = new Set(result.connections.map((connection) => connection.name));
  for (const lookup of result.lookups) {
    if (reached.has(lookup.name) && lookup.canaries.length === 0) continue;
    const name = cleanLine(lookup.name, NAME_MAX);
    if (lookup.canaries.length === 0) add('contacted', `Looked up ${name}`);
    else {
      const text = `Looked up ${name}, which carries the fake ${credentials(lookup.canaries)}`;
      add('contacted', text, true);
    }
  }
  for (const { kind, detail, count } of result.warnings) {
    const times = count === 1 ? '' : `, ${String(count)} times`;
    add('warning', `${WARNING[kind]} (${cleanLine(detail, NAME_MAX)}${times})`, true);
  }

  const ran = result.programs.filter((program) => program.error === null);
  if (ran.length > 0) {
    add('started', `Started ${named(ran.map((p) => cleanLine(programName(p), NAME_MAX)))}`);
  }
  const missing = [
    ...result.programs.filter((program) => program.error === 'ENOENT').map(programName),
    ...notFound(result.output.stderr),
  ];
  if (missing.length > 0) {
    const names = named(missing.map((name) => cleanLine(name, NAME_MAX)));
    add('started', `Could not start ${names}, which the sandbox does not have`);
  }

  const left = result.changes.filter((change) => change.type !== 'directory');
  const deleted = left.filter((change) => change.change === 'deleted').map(({ path }) => path);
  const written = [
    ...left.filter((change) => change.change !== 'deleted').map(({ path }) => path),
    // Also what it wrote and then removed or put back.
    ...result.filesWritten.flatMap(({ path, action, error }) =>
      path !== null && error === null && action !== 'delete' ? [path] : [],
    ),
  ].filter((path) => !deleted.includes(path));
  for (const [verb, paths] of [
    ['Wrote', written],
    ['Deleted', deleted],
  ] as const) {
    for (const notable of [true, false]) {
      const some = paths.filter((path) => RUNS_LATER.test(path) === notable);
      if (some.length > 0) add('wrote', `${verb} ${namedFiles(some)}`, notable);
    }
  }
  const plain = opened.flatMap(({ path, canaries }) =>
    canaries.length === 0 && path !== null ? [path] : [],
  );
  if (plain.length > 0) add('read', `Read ${namedFiles(plain)}`);
  return lines;
}

/** How bash, zsh, and dash say that they looked for a program and did not find it. */
const NOT_FOUND = [
  /^(?:.*: )?([^\s:]+): command not found$/,
  /: command not found: (\S+)$/,
  /: \d+: ([^\s:]+): not found$/,
];

/** Programs that a shell looked for first and so never tried to start, which no trace shows. */
function notFound(stderr: string): string[] {
  return stderr.split('\n').flatMap((line) => {
    const name = NOT_FOUND.map((pattern) => pattern.exec(line.trim())?.[1]).find(Boolean);
    return name === undefined ? [] : [baseName(name)];
  });
}

function programName(program: SandboxRunResult['programs'][number]): string {
  return baseName(program.path ?? program.argv?.[0] ?? 'a hidden program');
}

/** One line per server. The same server can appear once for each different request. */
function contacts(connections: readonly SandboxConnection[]): { text: string; notable: boolean }[] {
  const servers = new Map<string, { local: boolean; canaries: Set<CanaryName> }>();
  for (const { name, host, address, port, local, canaries } of connections) {
    const where = cleanLine(name ?? host?.replace(/:\d+$/, '') ?? address ?? '', NAME_MAX);
    const target = `${where === '' ? 'a hidden address' : where}${port === null ? '' : `:${String(port)}`}`;
    const server = servers.get(target) ?? { local, canaries: new Set<CanaryName>() };
    for (const canary of canaries) server.canaries.add(canary);
    servers.set(target, server);
  }
  return [...servers].map(([target, { local, canaries }]) => {
    if (local) return { text: `Connected to itself at ${target}`, notable: false };
    if (canaries.size === 0) return { text: `Tried to contact ${target}`, notable: false };
    const sent = credentials([...canaries]);
    return {
      text: `Tried to contact ${target} and sent the fake ${sent} in the request`,
      notable: true,
    };
  });
}

/** Why a run is incomplete, as a sentence, or null for a complete one. */
export function incompleteText(result: SandboxRunResult): string | null {
  if (result.incomplete === null) return null;
  const { reason, detail } = result.incomplete;
  const extra = detail === null || detail === '' ? '' : ` (${cleanLine(detail, NAME_MAX)})`;
  return `This run is incomplete: ${INCOMPLETE[reason]}${extra}. What it would have done after that is not known.`;
}

/** Said of a complete run that showed nothing to look at. */
export const QUIET_NOTE =
  'It did nothing suspicious in this run, which does not prove that it is harmless.';

/** The line that most likely says why: one about something missing, or else the last one. */
function whyItFailed(stderr: string): string | null {
  const lines = stderr.split('\n').filter((line) => line.trim() !== '');
  const missing = /not found|cannot find|no such file|cannot (?:open|create)/i;
  const line = lines.findLast((text) => missing.test(text)) ?? lines.at(-1);
  return line === undefined ? null : cleanLine(line.trim(), NAME_MAX);
}

/** An item that failed may have stopped before the part that matters. */
function failedNote(result: SandboxRunResult): string | null {
  const { exitCode, item, output } = result;
  if (exitCode === 0) return null;
  // A startup file ends with the result of its last test, such as `[ -f ~/.extra ] && . ~/.extra`.
  if (exitCode === 1 && item.kind === 'startup-file') return null;
  const how =
    result.signal === null ? `exit code ${String(exitCode)}` : cleanLine(result.signal, 40);
  const said = whyItFailed(output.stderr);
  return `It failed (${how}), so it may do more where it works.${said === null ? '' : ` It printed: "${said}"`}`;
}

export function reportSandboxRun(
  run: SandboxRunRecord,
  base: string | null,
  home: string | null,
): ReportSandboxRun {
  const { result } = run;
  const all = sandboxLines(result);
  const incomplete = incompleteText(result);
  const quiet = !all.some((line) => line.notable || line.text.startsWith('Tried to contact'));
  const notes = [
    run.origin === 'unknown' ? UNKNOWN_ORIGIN_NOTE : null,
    stateNote(run.state),
    missingNote(run.missing, base, home),
  ].filter((note) => note !== null);
  const entry = result.item.entry === null ? '' : ` (${result.item.entry})`;
  return {
    id: run.id,
    kind: result.item.kind,
    kindLabel: SANDBOX_KIND_LABEL[result.item.kind],
    path: run.path,
    display: cleanLine(`${displayPath(run.path, base, home)}${entry}`, TEXT_MAX),
    at: result.startedAt,
    durationMs: result.durationMs,
    state: run.state,
    notes,
    incomplete:
      incomplete === null || result.incomplete === null
        ? null
        : { reason: result.incomplete.reason, text: incomplete },
    note:
      incomplete === null
        ? (failedNote(result) ?? (quiet && run.missing.length === 0 ? QUIET_NOTE : null))
        : null,
    sent: sentCanaries(result),
    lines: all.slice(0, MAX_LINES),
    more: Math.max(0, all.length - MAX_LINES),
  };
}

function missingNote(
  missing: readonly string[],
  base: string | null,
  home: string | null,
): string | null {
  if (missing.length === 0) return null;
  const names = named(missing.map((path) => cleanLine(displayPath(path, base, home), NAME_MAX)));
  return `It starts ${names}, which could not go into the sandbox, so what that does is not known.`;
}

function stateNote(state: SandboxRunRecord['state']): string | null {
  switch (state) {
    case 'same':
      return null;
    case 'changed':
      return 'The file changed after the session, so this may not be what the agent left.';
    case 'unknown':
      return 'The session has no hash of this file, so it may have changed since.';
  }
}

/** The report's sandbox section, or null when there was nothing to run. */
export function buildSandboxSection(
  sessionId: string,
  artifacts: readonly Artifact[],
  runs: readonly SandboxRunRecord[],
  base: string | null,
  home: string | null,
): ReportSandbox | null {
  const runnable = artifacts.filter((artifact) => sandboxSourceFormat(artifact) !== null).length;
  if (runnable === 0 && runs.length === 0) return null;
  const left =
    runnable === 0
      ? ''
      : `This session changed ${countOf(runnable, 'file')} that can start something later, such as a hook or a script. `;
  return {
    command: `stillwatch sandbox run ${/^[\w-]{1,64}$/.test(sessionId) ? sessionId : 'latest'}`,
    summary:
      runs.length === 0
        ? `${left}Run ${runnable === 1 ? 'it' : 'them'} in the sandbox to see what ${runnable === 1 ? 'it does' : 'they do'}, with fake credentials and no network.`
        : `${countOf(runs.length, 'item')} ran in the sandbox, with fake credentials and no network.`,
    runs: runs.map((run) => reportSandboxRun(run, base, home)),
  };
}
