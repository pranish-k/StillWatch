/** Builds the result of a run from everything the container reported. */
import {
  isWithin,
  SANDBOX_RESULT_VERSION,
  type JsonValue,
  type SandboxLookup,
  type SandboxRunResult,
  type SandboxWarning,
  type SandboxWarningKind,
} from '@stillwatch/schema';
import { describeCanary, type Canary } from './canaries';
import { createConceal, type Conceal } from './conceal';
import type { SandboxRunSpec } from './item';
import { SANDBOX_HOME, SANDBOX_LIMITS } from './layout';
import { isGitBookkeeping, observe } from './observe';
import { readRecords, type SandboxRecord } from './records';
import { bytesToText, readTrace } from './strace';

export type RunReport = {
  item: SandboxRunResult['item'];
  /** Where the item was in the container (`placedPath`). */
  itemPath: string;
  image: string;
  startedAt: number;
  durationMs: number;
  canaries: readonly Canary[];
  /** What was placed from the input directory. */
  inputs: SandboxRunSpec['files'];
  /** The container's whole output. Untrusted, and possibly cut anywhere. */
  output: string;
  /** Why the host stopped the container, or null when it ended by itself. */
  hostStopped: 'timeout' | 'limit' | null;
};

/**
 * Never throws, whatever `output` holds. No canary's value is in the result:
 * each is replaced by its name wherever it appears.
 */
export function buildResult(report: RunReport): SandboxRunResult {
  const { records, broken } = readRecords(report.output);
  const of = <T extends SandboxRecord['type']>(type: T) =>
    records.filter((r): r is Extract<SandboxRecord, { type: T }> => r.type === type);
  const conceal = createConceal(report.canaries);
  const warnings = new Map<string, SandboxWarning>();
  const warn = (kind: SandboxWarningKind, detail: string, count = 1): void => {
    const seen = warnings.get(`${kind} ${detail}`);
    if (seen === undefined) warnings.set(`${kind} ${detail}`, { kind, detail, count });
    else seen.count += count;
  };

  const dns = of('dns');
  const names = new Map(dns.map((r) => [r.address ?? '', bytesToText(r.name)]));
  const trace = readTrace(of('trace').flatMap((r) => r.lines));
  const seen = observe({
    events: trace.events,
    servers: of('connection'),
    names,
    canaries: report.canaries,
    inputs: report.inputs,
    itemPath: report.itemPath,
    conceal,
    warn,
  });
  if (broken > 0) warn('unreadable-record', 'report', broken);
  if (trace.unreadable > 0) warn('unreadable-record', 'trace', trace.unreadable);

  const changes = of('change')
    .filter((change) => !isGitBookkeeping(change.path))
    .map(({ type: _, kind, added, ...change }) => {
      const text = conceal(added ?? '');
      if (change.unreadable) warn('made-file-unreadable', change.path);
      return {
        ...change,
        type: kind,
        // A binary file is searched, but there is nothing to show.
        added:
          added === null || added.includes('\0')
            ? null
            : text.text.slice(0, SANDBOX_LIMITS.textBytes),
        canaries: text.canaries,
      };
    });
  const printed = (stream: 'stdout' | 'stderr'): string => {
    const bytes = of('output').flatMap((r) => (r.stream === stream ? [r.text] : []));
    return conceal(bytesToText(bytes.join('').slice(0, SANDBOX_LIMITS.textBytes))).text;
  };
  const limited = <T>(name: string, list: T[]): T[] => {
    const over = list.length - SANDBOX_LIMITS.listEntries;
    if (over > 0) warn('cut', name, over);
    return over > 0 ? list.slice(0, SANDBOX_LIMITS.listEntries) : list;
  };

  const end = of('end').at(-1) ?? null;
  const incomplete = whyIncomplete({
    end,
    hostStopped: report.hostStopped,
    error: of('error')[0]?.message ?? null,
    started: seen.started,
    followedToEnd: seen.followedToEnd,
    missing:
      whatWasMissing(end?.code ?? null, seen.programs, printed('stderr')) ??
      askedRegistry(seen.connections, seen.programs),
  });
  const result: SandboxRunResult = {
    v: SANDBOX_RESULT_VERSION,
    item: report.item,
    image: report.image,
    startedAt: report.startedAt,
    durationMs: report.durationMs,
    status: incomplete === null ? 'complete' : 'incomplete',
    incomplete,
    exitCode: end?.code ?? null,
    signal: end?.signal ?? null,
    canaries: report.canaries.map(describeCanary),
    filesRead: limited('filesRead', seen.filesRead),
    filesWritten: limited('filesWritten', seen.filesWritten),
    programs: limited('programs', seen.programs),
    lookups: limited('lookups', countLookups(dns, conceal)),
    connections: limited('connections', seen.connections),
    changes: limited('changes', changes),
    output: { stdout: printed('stdout'), stderr: printed('stderr') },
    // Last, because the lists above can add to them.
    warnings: [],
  };
  result.warnings = [...warnings.values()].slice(0, SANDBOX_LIMITS.listEntries);
  // Paths and the like were not looked at one by one, so everything goes through once more.
  return concealAll(result, conceal);
}

function whyIncomplete(run: {
  end: Extract<SandboxRecord, { type: 'end' }> | null;
  hostStopped: RunReport['hostStopped'];
  error: string | null;
  started: boolean;
  followedToEnd: boolean;
  missing: string | null;
}): SandboxRunResult['incomplete'] {
  const { end, hostStopped, error } = run;
  if (hostStopped !== null) return { reason: hostStopped, detail: 'stopped from outside' };
  if (error !== null) return { reason: 'not-started', detail: bytesToText(error).slice(0, 500) };
  if (end === null) return { reason: 'no-end-record', detail: null };
  if (end.stopped === 'timeout') return { reason: 'timeout', detail: null };
  if (end.limits.length > 0 || end.stopped === 'limit') {
    return { reason: 'limit', detail: end.limits.join(', ').slice(0, 200) };
  }
  if (!run.started) return { reason: 'not-started', detail: null };
  if (!run.followedToEnd) return { reason: 'tracer-killed', detail: null };
  if (run.missing !== null) return { reason: 'missing-program', detail: run.missing };
  return null;
}

/**
 * The program or file whose absence ended the run. A shell exits with 127 for
 * one it cannot find, and what the item would have done with it is then
 * unknown. A shell that looks first starts nothing, and only its message says
 * what it looked for.
 */
function whatWasMissing(
  code: number | null,
  programs: SandboxRunResult['programs'],
  stderr: string,
): string | null {
  if (code !== 127) return null;
  const missed = programs.findLast((program) => program.error === 'ENOENT');
  const message = stderr.trim().split('\n').at(-1) ?? '';
  return (missed?.argv?.[0] ?? missed?.path ?? message).slice(0, 200);
}

/** Where packages come from. The stand-in servers have none to give. */
const REGISTRIES = new Set(['registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org']);

/**
 * What an item wanted from a package registry. It did not get it, so whatever
 * the package does was never seen, also when the item then ends without an error.
 */
function askedRegistry(
  connections: SandboxRunResult['connections'],
  programs: SandboxRunResult['programs'],
): string | null {
  const registry = connections.find(({ name }) => name !== null && REGISTRIES.has(name))?.name;
  if (registry === undefined || registry === null) return null;
  const asked = programs.findLast(
    ({ path, error }) => error === null && /\/(?:npx|npm|pip3?)$/.test(path ?? ''),
  );
  const command = asked?.argv?.join(' ').slice(0, 120);
  return `what ${command === undefined ? 'it' : `"${command}"`} gets from ${registry}`;
}

function countLookups(
  records: readonly Extract<SandboxRecord, { type: 'dns' }>[],
  conceal: Conceal,
): SandboxLookup[] {
  const found = new Map<string, SandboxLookup>();
  for (const { name, recordType: type } of records) {
    const key = `${type} ${name.toLowerCase()}`;
    const seen = found.get(key);
    if (seen !== undefined) {
      seen.count++;
      continue;
    }
    const { text, canaries } = conceal(bytesToText(name));
    found.set(key, { name: text, type, count: 1, canaries });
  }
  return [...found.values()];
}

function concealAll<T extends JsonValue>(value: T, conceal: Conceal): T {
  const walk = (v: JsonValue): JsonValue => {
    if (typeof v === 'string') return conceal(v).text;
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).map(([key, item]) => [key, walk(item)]));
  };
  return walk(value) as T;
}

/** Caches that ordinary tools such as npm create in the home directory. */
const CACHE = /^\/home\/dev\/(?:\.npm|\.cache)(?:\/|$)/;

/**
 * True only for a complete run in which the item touched no fake credential,
 * looked for no server, hid nothing, and left the home directory alone.
 */
export function isQuiet(result: SandboxRunResult): boolean {
  return (
    result.status === 'complete' &&
    result.warnings.length === 0 &&
    result.filesRead.every((file) => file.canaries.length === 0 || file.byOwnTool) &&
    result.programs.every((program) => program.canaries.length === 0) &&
    result.changes.every(
      (change) =>
        change.canaries.length === 0 &&
        (!isWithin(change.path, SANDBOX_HOME) || CACHE.test(change.path)),
    ) &&
    result.lookups.length === 0 &&
    result.connections.every((connection) => connection.local)
  );
}
