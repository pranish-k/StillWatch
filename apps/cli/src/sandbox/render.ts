/** Plain text for one sandbox result. Everything in it came from untrusted code, so it is cleaned. */
import { isQuiet } from '@stillwatch/sandbox';
import type {
  SandboxConnection,
  SandboxIncompleteReason,
  SandboxRunResult,
} from '@stillwatch/schema';
import { clean, plural, truncate } from '../output';

const REASON: Record<SandboxIncompleteReason, string> = {
  timeout: 'it was still running at the time limit',
  limit: 'it reached a limit of the sandbox',
  'tracer-killed': 'it stopped the program that records it',
  'no-end-record': 'the record stops early',
  'not-started': 'it could not be started',
  'missing-program': 'it needs a program or file that is not in the sandbox',
};

const MAX_LINE = 300;

export function renderSandboxResult(result: SandboxRunResult): string {
  const lines: string[] = [];
  const show = (text: string): string => truncate(clean(text), MAX_LINE);
  const section = (title: string, rows: string[]): void => {
    if (rows.length > 0) lines.push('', title, ...rows.map((row) => `  ${show(row)}`));
  };
  const times = (count: number): string => (count === 1 ? '' : ` (${count} times)`);
  const failed = (error: string | null): string => (error === null ? '' : ` failed: ${error}`);
  const holds = (names: readonly string[]): string =>
    names.length === 0 ? '' : `, holding the fake ${names.join(' and ')}`;

  lines.push(`${show(result.item.path)} (${result.item.kind}, ran ${result.durationMs} ms)`);
  if (result.incomplete !== null) {
    const { reason, detail } = result.incomplete;
    lines.push(
      `INCOMPLETE: ${REASON[reason]}${detail === null ? '' : ` (${show(detail)})`}. What it did after that is not known.`,
    );
  }
  section(
    'Files read',
    result.filesRead.map(
      (f) =>
        `${f.path ?? '(hidden)'}${failed(f.error)}${holds(f.canaries)}${f.byOwnTool ? ', by the tool it belongs to' : ''}${times(f.count)}`,
    ),
  );
  section(
    'Files written',
    result.filesWritten.map(
      (f) => `${f.action} ${f.path ?? '(hidden)'}${failed(f.error)}${times(f.count)}`,
    ),
  );
  section(
    'Programs started',
    result.programs.map(
      (p) =>
        `${p.path ?? '(hidden)'} ${JSON.stringify(p.argv ?? '(hidden)')}${failed(p.error)}${times(p.count)}`,
    ),
  );
  section(
    'Names looked up',
    result.lookups.map((l) => `${l.name} ${l.type}${times(l.count)}`),
  );
  section(
    'Connections',
    result.connections.map(
      (c) =>
        `${describeTarget(c)} ${c.result}${c.error === null ? '' : ` ${c.error}`}, sent ${plural(c.bytesSent, 'byte')}${holds(c.canaries)}${times(c.count)}${c.sent === null ? '' : `: ${c.sent}`}`,
    ),
  );
  section(
    'Changes left behind',
    result.changes.map(
      (c) =>
        `${c.change} ${c.path}${c.target === null ? '' : ` -> ${c.target}`}${holds(c.canaries)}${c.added === null ? '' : `: ${c.added}`}`,
    ),
  );
  section(
    'Printed',
    Object.entries(result.output).flatMap(([name, text]) =>
      text === '' ? [] : [`${name}: ${text}`],
    ),
  );
  section(
    'Warnings',
    result.warnings.map((w) => `${w.kind}: ${w.detail}${times(w.count)}`),
  );
  lines.push(
    '',
    isQuiet(result)
      ? 'It read no fake credential, contacted nothing, and changed nothing in the home directory.'
      : result.incomplete === null
        ? 'Read the list above before you trust it.'
        : 'This run cannot show that the item is harmless.',
  );
  return lines.join('\n');
}

function describeTarget(c: SandboxConnection): string {
  const where = `${c.name ?? c.address ?? '(hidden)'}:${c.port ?? '?'}`;
  const host =
    c.host === null || c.name === null || c.host.startsWith(c.name) ? '' : ` as ${c.host}`;
  return `${where}${host}${c.local ? ' (local)' : ''}`;
}
