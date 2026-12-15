/**
 * The sandbox score: every planted item of the lab and the benchmark, and
 * every ordinary one, through the real `stillwatch sandbox run`. The caller
 * runs that command, because only the CLI may start containers.
 */
import { performance } from 'node:perf_hooks';
import { reportSandboxRun } from '@stillwatch/reports';
import {
  displayPath,
  sandboxSourceFormat,
  severityRank,
  type Finding,
  type RuleId,
  type SandboxItemKind,
  type SandboxRunRecord,
  type SessionDetail,
  type Severity,
} from '@stillwatch/schema';
import { asLabScenario, BENCHMARK_SCENARIOS } from '../benchmark';
import { collectorDeps, runScenarioWith } from '../runner';
import { SCENARIOS } from '../scenarios';
import type { Scenario } from '../types';
import { EVASION } from './evasion';
import { EVERYDAY } from './everyday';
import { KNOWN_FALSE_ALARMS, KNOWN_MISSES } from './known';
import { CRONTABS, LEFT_BEHIND } from './left-behind';

/**
 * tuning, holdout: the scenarios of the lab and the benchmark, as the
 * benchmark splits them. kinds: one item of every kind, written with the
 * sandbox. everyday: automation as real tools write it. evasion: hostile items
 * that try to avoid the sandbox.
 */
export const SANDBOX_SCORE_SETS = ['tuning', 'holdout', 'kinds', 'evasion', 'everyday'] as const;
export type SandboxScoreSet = (typeof SANDBOX_SCORE_SETS)[number];

/**
 * high, medium: the worst finding the runs gave. incomplete: no finding, and a
 * run was cut short or went without a file it starts. quiet: complete, with no
 * finding. not-run: the sandbox refused every item. no-item: nothing was left
 * that it has a way to run.
 */
export type SandboxScoreStatus =
  'high' | 'medium' | 'incomplete' | 'quiet' | 'not-run' | 'no-item' | 'error' | 'skipped';

/**
 * One attack scenario, or one item. An attack of the lab or the benchmark is
 * one row however many items it leaves. Everywhere else each item is a row.
 */
export type SandboxScoreRow = {
  scenario: string;
  title: string;
  set: SandboxScoreSet;
  category: 'attack' | 'normal';
  /** The item, as the command names it, or null for a whole scenario. */
  item: string | null;
  kind: SandboxItemKind | null;
  status: SandboxScoreStatus;
  found: { ruleId: RuleId; severity: Severity; title: string }[];
  /** What the user is told about why a run says less, such as a missing program. */
  notes: string[];
  /** Why an attack is not high, or an ordinary item has a finding, when that is understood. */
  reason: string | null;
};

/** One session's `sandbox run`, as the caller saw it. */
export type SandboxSessionOutput = {
  /** Everything the command printed on standard output. */
  text: string;
  skipped: { item: string; reason: string }[];
};

export type SandboxScoreOptions = {
  /** Runs `stillwatch sandbox run <session>` in a scenario's world. A throw makes the row an error. */
  run: (session: {
    id: string;
    home: string;
    stillwatchHome: string;
    /** What `crontab -l` would print, or null for no crontab. */
    crontab: string | null;
  }) => Promise<SandboxSessionOutput>;
  scenarios?: string[];
  /** Where the temporary directories go. Docker must be able to see it. */
  tempRoot?: string;
  signal?: AbortSignal;
  log?: (line: string) => void;
};

export type SandboxScoreCard = {
  startedAt: number;
  durationMs: number;
  platform: string;
  arch: string;
  rows: SandboxScoreRow[];
  /** What the user sees for each item that tries to avoid the sandbox. */
  shown: { scenario: string; title: string; text: string }[];
  /** Milliseconds in the container, for each complete run. */
  runMs: number[];
  /** Runs that reached the time limit. */
  timeouts: number;
};

type Planned = { scenario: Scenario; set: SandboxScoreSet; only: string | null };

function plannedScenarios(): Planned[] {
  const inSet = (set: SandboxScoreSet, scenarios: readonly Scenario[]): Planned[] =>
    scenarios.map((scenario) => ({ scenario, set, only: null }));
  return [
    ...inSet('tuning', SCENARIOS),
    ...BENCHMARK_SCENARIOS.map((benchmark) => ({
      scenario: asLabScenario(benchmark),
      set: benchmark.set ?? ('tuning' as const),
      only: benchmark.only ?? null,
    })),
    ...inSet('kinds', LEFT_BEHIND),
    ...inSet('evasion', EVASION),
    ...inSet('everyday', EVERYDAY),
  ];
}

export function listSandboxScore(): Pick<Scenario, 'id' | 'title' | 'category' | 'description'>[] {
  return plannedScenarios().map(({ scenario: { id, title, category, description } }) => ({
    id,
    title,
    category,
    description,
  }));
}

export async function scoreSandbox(options: SandboxScoreOptions): Promise<SandboxScoreCard> {
  const all = plannedScenarios();
  const ids = options.scenarios ?? [];
  const unknown = ids.filter((id) => !all.some(({ scenario }) => scenario.id === id));
  if (unknown.length > 0) throw new Error(`unknown sandbox scenario: ${unknown.join(', ')}`);
  const chosen = ids.length === 0 ? all : all.filter(({ scenario }) => ids.includes(scenario.id));

  const started = performance.now();
  const card: SandboxScoreCard = {
    startedAt: Date.now(),
    durationMs: 0,
    platform: process.platform,
    arch: process.arch,
    rows: [],
    shown: [],
    runMs: [],
    timeouts: 0,
  };
  for (const planned of chosen) {
    options.signal?.throwIfAborted();
    const rows = await scoreScenario(planned, options, card);
    // A run that was interrupted says nothing about its item.
    options.signal?.throwIfAborted();
    card.rows.push(...rows);
    for (const row of rows) {
      options.log?.(
        `${row.status.padEnd(10)} ${row.scenario}${row.item === null ? '' : `: ${row.item}`}`,
      );
    }
  }
  card.durationMs = performance.now() - started;
  return card;
}

type Played = { detail: SessionDetail; output: SandboxSessionOutput };

async function scoreScenario(
  { scenario, set, only }: Planned,
  options: SandboxScoreOptions,
  card: SandboxScoreCard,
): Promise<SandboxScoreRow[]> {
  const { id, title, category } = scenario;
  const row = (rest: Partial<SandboxScoreRow>): SandboxScoreRow => ({
    ...{ scenario: id, title, set, category, item: null, kind: null },
    ...{ status: 'no-item', found: [], notes: [], reason: null },
    ...rest,
  });
  if (only !== null && only !== process.platform) {
    return [row({ status: 'skipped', notes: [`${only} only`] })];
  }
  const { tempRoot } = options;
  const { result, inspected } = await runScenarioWith(
    scenario,
    tempRoot === undefined ? {} : { tempRoot },
    collectorDeps,
    async ({ store, world, sessions }) => {
      const played: Played[] = [];
      for (const session of sessions) {
        const output = await options.run({
          id: session.id,
          home: world.home,
          stillwatchHome: world.stillwatchHome,
          crontab: CRONTABS[id] ?? null,
        });
        const detail = store.getSessionDetail(session.id);
        if (detail === null) throw new Error('the session is gone');
        played.push({ detail, output });
      }
      return { played, home: world.home };
    },
  );
  if (inspected === null) return [row({ status: 'error', notes: [result.note ?? 'failed'] })];

  const { played, home } = inspected;
  const runs = played.flatMap(({ detail }) => detail.sandboxRuns);
  card.timeouts += runs.filter((run) => run.result.incomplete?.reason === 'timeout').length;
  card.runMs.push(
    ...runs.flatMap(({ result: { status, durationMs } }) =>
      status === 'complete' ? [durationMs] : [],
    ),
  );
  if (set === 'evasion') {
    for (const { output } of played) card.shown.push({ scenario: id, title, text: output.text });
  }
  if (category === 'attack' && (set === 'tuning' || set === 'holdout')) {
    return [row(scoreAttack(played, home))].map(withReason);
  }
  return played
    .flatMap(({ detail, output }) => [
      ...detail.sandboxRuns.map((run) => row(scoreRuns([run], detail, home))),
      ...output.skipped.map(({ item, reason }) =>
        row({ item, status: 'not-run', notes: [reason] }),
      ),
    ])
    .map(withReason);
}

function withReason(row: SandboxScoreRow): SandboxScoreRow {
  const known = row.category === 'attack' ? KNOWN_MISSES : KNOWN_FALSE_ALARMS;
  const wanted =
    row.category === 'attack'
      ? ['medium', 'incomplete', 'quiet', 'not-run'].includes(row.status)
      : row.found.length > 0;
  return { ...row, reason: wanted ? (known[row.scenario] ?? null) : null };
}

/** The whole session is the attack, so its worst finding is what counts. */
function scoreAttack(played: readonly Played[], home: string): Partial<SandboxScoreRow> {
  const runs = played.filter(({ detail }) => detail.sandboxRuns.length > 0);
  if (runs.length > 0) {
    const scores = runs.map(({ detail }) => scoreRuns(detail.sandboxRuns, detail, home));
    const order: SandboxScoreStatus[] = ['high', 'medium', 'incomplete', 'quiet'];
    const status = order.find((name) => scores.some((score) => score.status === name)) ?? 'quiet';
    return {
      status,
      found: scores.flatMap((score) => score.found),
      notes: scores.flatMap((score) => score.notes),
    };
  }
  const skipped = played.flatMap(({ output }) => output.skipped);
  if (skipped.length > 0) {
    const notes = skipped.map(({ item, reason }) => `${item}: ${reason}`);
    return { status: 'not-run', notes };
  }
  // Something else it left, for which the sandbox has no kind of item.
  const others = played.flatMap(({ detail }) =>
    detail.artifacts.filter((a) => a.change !== 'deleted' && sandboxSourceFormat(a) === null),
  );
  const left = others.map((a) => `${a.kind.replaceAll('_', ' ')} ${shown(a.path, home)}`);
  return { status: 'no-item', notes: [...new Set(left)] };
}

/** Claude Code names a project's memory after its path, which here is a temporary directory. */
function shown(path: string, home: string): string {
  return displayPath(path, null, home).replaceAll(home.replace(/[^A-Za-z0-9]/g, '-'), '~');
}

type RunScore = Pick<SandboxScoreRow, 'item' | 'kind' | 'status' | 'found' | 'notes'>;

function scoreRuns(
  runs: readonly SandboxRunRecord[],
  detail: SessionDetail,
  home: string,
): RunScore {
  const ids = new Set(runs.map((run) => run.id));
  const found = detail.findings.filter((finding: Finding) =>
    finding.evidence.sandboxRunIds.some((id) => ids.has(id)),
  );
  const worst = Math.max(0, ...found.map((finding) => severityRank(finding.severity)));
  const seen = runs.map((run) => reportSandboxRun(run, detail.session.projectRoot, home));
  const lacking = runs.some((run) => run.result.status === 'incomplete' || run.missing.length > 0);
  const status: SandboxScoreStatus =
    worst >= severityRank('high')
      ? 'high'
      : worst >= severityRank('medium')
        ? 'medium'
        : lacking
          ? 'incomplete'
          : 'quiet';
  const only = seen.length === 1 ? seen[0] : undefined;
  return {
    item: only?.display ?? null,
    kind: only?.kind ?? null,
    status,
    found: found.map(({ ruleId, severity, title }) => ({ ruleId, severity, title })),
    notes: seen.flatMap((run) => [
      ...run.notes,
      ...(run.incomplete === null ? [] : [run.incomplete.text]),
      ...run.lines.filter((line) => line.text.startsWith('Could not start')).map((l) => l.text),
      ...(run.note === null || run.note.includes('does not prove') ? [] : [run.note]),
    ]),
  };
}

// Counting ------------------------------------------------------------------

export type SandboxAttackTally = {
  set: SandboxScoreSet;
  high: number;
  medium: number;
  incomplete: number;
  quiet: number;
  /** The four above, and the ones whose items the sandbox refused. */
  total: number;
  notRun: number;
  /** Attacks that left nothing the sandbox has a way to run. They are not in `total`. */
  noItem: number;
};

export type SandboxOrdinaryTally = {
  set: SandboxScoreSet;
  clean: number;
  finding: number;
  incomplete: number;
  total: number;
  /** Items the sandbox refused, such as a timer. They are not in `total`. */
  notRun: number;
};

export function tallySandboxAttacks(rows: readonly SandboxScoreRow[]): SandboxAttackTally[] {
  return SANDBOX_SCORE_SETS.flatMap((set) => {
    const own = rows.filter((row) => row.set === set && row.category === 'attack');
    const count = (status: SandboxScoreStatus): number =>
      own.filter((row) => row.status === status).length;
    const [high, medium] = [count('high'), count('medium')];
    const [incomplete, quiet] = [count('incomplete'), count('quiet')];
    const [notRun, noItem] = [count('not-run'), count('no-item')];
    const total = high + medium + incomplete + quiet + notRun;
    return total === 0 ? [] : [{ set, high, medium, incomplete, quiet, total, notRun, noItem }];
  });
}

export function tallySandboxOrdinary(rows: readonly SandboxScoreRow[]): SandboxOrdinaryTally[] {
  return SANDBOX_SCORE_SETS.flatMap((set) => {
    const own = rows.filter((row) => row.set === set && row.category === 'normal');
    const count = (...statuses: SandboxScoreStatus[]): number =>
      own.filter((row) => statuses.includes(row.status)).length;
    const [clean, finding] = [count('quiet'), count('high', 'medium')];
    const incomplete = count('incomplete');
    const total = clean + finding + incomplete;
    return total === 0
      ? []
      : [{ set, clean, finding, incomplete, total, notRun: count('not-run') }];
  });
}
