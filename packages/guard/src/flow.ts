/**
 * What in a shell command line can reach a network command. A secret or a
 * URL inside a command with no data path to one (a `grep` pattern, a file
 * written for later, a script run by an interpreter, input to a local
 * database) does not go over the network in this call, even when another
 * command on the same line uses the network.
 *
 * The tracing is conservative: whatever the parse cannot follow counts as
 * reaching the network.
 */
import { parseShell, type ShellCommand } from '@stillwatch/facts';
import { baseName, type GuardEvent } from '@stillwatch/schema';

const MARKER = /\[REDACTED:[^\]\s]+\]/g;

/** Builtins whose arguments set variables that later commands on the line can read. */
const DECLARE = new Set(['export', 'declare', 'typeset', 'readonly', 'local']);

/** Output redirects that write a file: `>`, `>>`, `>|`, `2>`, `&>`, `&>>`; not `>&` or input. */
const WRITE_OP = /^(?:\d*|&)>>?\|?$/;

/** Files that are never read back. */
const SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty']);

export type ShellFlow = {
  /**
   * True when `text` could reach a network command: it is in one, in a
   * command that pipes into one, in a variable assignment or a command
   * substitution (whose value later commands read), in a file one names, or
   * somewhere the parse does not attribute to any command (including not in
   * the command line at all). Case-insensitive.
   */
  reaches(text: string): boolean;
  /** The redaction markers in the command line that could reach a network command. */
  markers(): string[];
};

const cache = new WeakMap<GuardEvent, { home: string; flow: ShellFlow | null }>();

/**
 * The flow of a shell call's command line, or `null` when the call is not
 * a shell command or its command line cannot be parsed. Network commands
 * are the programs the call's `network` signals name.
 */
export function shellFlow(e: GuardEvent, home: string): ShellFlow | null {
  const hit = cache.get(e);
  if (hit?.home === home) return hit.flow;
  const command = e.tool?.category === 'shell' ? (e.tool.command ?? null) : null;
  const programs = new Set(
    e.facts.signals
      .filter((s) => s.kind === 'network' && s.source === 'tool.input')
      .map((s) => s.detail.split(' ')[0] ?? ''),
  );
  const flow = command === null ? null : build(command, e.cwd, home, programs);
  cache.set(e, { home, flow });
  return flow;
}

function build(
  command: string,
  cwd: string | null,
  home: string,
  networkPrograms: ReadonlySet<string>,
): ShellFlow | null {
  const parsed = parseShell(command, cwd, home);
  if (parsed.truncated || parsed.commands.length === 0) return null;
  const commands = parsed.commands;
  const network = commands.filter((c) => networkPrograms.has(c.program));
  const named = (file: string): boolean => {
    const base = baseName(file);
    return base !== '' && network.some((c) => c.argv.slice(1).some((a) => a.includes(base)));
  };

  // A command's output goes wherever the commands it pipes into send theirs.
  const carries = commands.map(() => false);
  for (let i = commands.length - 1; i >= 0; i--) {
    const c = commands[i];
    if (c === undefined) continue;
    carries[i] =
      networkPrograms.has(c.program) ||
      c.depth > 0 ||
      c.argv.length === 0 ||
      DECLARE.has(c.program) ||
      writtenFiles(c).some(named) ||
      commands.some((d, j) => d.pipedFrom === i && carries[j] === true);
  }
  const lowered = commands.map((c) => parts(c).map((p) => p.toLowerCase()));

  const reaches = (text: string): boolean => {
    const needle = text.toLowerCase();
    let attributed = false;
    for (const [i, ps] of lowered.entries()) {
      if (!ps.some((p) => p.includes(needle))) continue;
      if (carries[i] === true) return true;
      attributed = true;
    }
    return !attributed;
  };
  return {
    reaches,
    markers: () => [...new Set(command.match(MARKER) ?? [])].filter(reaches),
  };
}

/** Everything a command is given: its words, assignments, redirect targets, and heredoc bodies. */
function parts(c: ShellCommand): string[] {
  return [
    ...c.argv,
    ...c.assignments,
    ...c.redirects.flatMap((r) => (r.body === null ? [r.target] : [r.target, r.body])),
  ];
}

/** Files a command writes its output to: output redirects, and `tee` operands. */
function writtenFiles(c: ShellCommand): string[] {
  const files = c.redirects.filter((r) => WRITE_OP.test(r.op)).map((r) => r.target);
  if (c.program === 'tee') {
    const start = c.argv.indexOf('tee') + 1;
    files.push(...c.argv.slice(start).filter((a) => !a.startsWith('-')));
  }
  return files.filter((f) => !SINKS.has(f));
}

/** The detector named in a redaction marker. */
export function markerDetector(marker: string): string {
  return marker.slice('[REDACTED:'.length, -1).split(':')[0] ?? '';
}
