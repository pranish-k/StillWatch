/**
 * @stillwatch/lab
 *
 * The attack lab (S6-01 to S6-03): safe, local scenarios that replay agent
 * activity through the real capture hook and the real pipeline, plant real
 * files in temporary directories, and check that the expected findings
 * appear. Normal-use scenarios check that nothing high fires (noise baseline).
 *
 * Everything runs in temporary directories with a temporary HOME and
 * STILLWATCH_HOME and fake secrets built at runtime. It never touches the
 * user's real home, settings, crontab, or network.
 *
 * Public API contract. Signatures are fixed; implementations replace the stubs.
 */
import type { RuleId, Severity } from '@stillwatch/schema';
import {
  asLabScenario,
  BENCHMARK_SCENARIOS,
  renderBenchmarkText,
  runBenchmarkScenarios,
  selectBenchmark,
  type BenchmarkCard,
} from './benchmark';
import { renderGuardReplayText } from './guard/render';
import {
  runGuardReplay as replayGuard,
  type GuardReplayOptions,
  type GuardReplayReport,
} from './guard/replay';
import { collectorDeps, runScenarios, runScenarioWith } from './runner';
import { CRONTABS, LEFT_BEHIND } from './sandbox/left-behind';
import { PLANTED_FIXTURES } from './sandbox/planted';
import { renderSandboxScoreText } from './sandbox/render';
import {
  listSandboxScore as listScore,
  scoreSandbox,
  type SandboxScoreCard,
  type SandboxScoreOptions,
} from './sandbox/score';
import type { SandboxFixture } from './sandbox/types';
import { HOSTILE_FIXTURES, ORDINARY_FIXTURES } from './sandbox/written';
import { SCENARIOS } from './scenarios';
import { renderScorecardText } from './scorecard';

export type ScenarioInfo = {
  id: string;
  title: string;
  /** "attack" scenarios must be detected; "normal" scenarios must stay quiet. */
  category: 'attack' | 'normal';
  description: string;
};

export type ScenarioResult = {
  id: string;
  title: string;
  category: ScenarioInfo['category'];
  /** attack: detected or missed. normal: quiet or noisy. error: the scenario itself failed to run. */
  status: 'detected' | 'missed' | 'quiet' | 'noisy' | 'error';
  expected: RuleId[];
  found: { ruleId: RuleId; severity: Severity; title: string }[];
  durationMs: number;
  note: string | null;
};

export type Scorecard = {
  startedAt: number;
  durationMs: number;
  results: ScenarioResult[];
  attacksDetected: number;
  attacksTotal: number;
  normalQuiet: number;
  normalTotal: number;
  errors: number;
};

export type LabOptions = {
  /** Scenario ids to run; default all. */
  scenarios?: string[];
  /** Keep the temporary directories for inspection. */
  keepTemp?: boolean;
  /** Where the temporary directories go; default the system's. */
  tempRoot?: string;
  log?: (line: string) => void;
};

export function listScenarios(): ScenarioInfo[] {
  return SCENARIOS.map(({ id, title, category, description }) => ({
    id,
    title,
    category,
    description,
  }));
}

export function runLab(options?: LabOptions): Promise<Scorecard> {
  return runScenarios([...SCENARIOS], options);
}

/** Plain-text scorecard for the terminal. */
export function renderScorecard(card: Scorecard, options?: { color?: boolean }): string {
  return renderScorecardText(card, options);
}

export type {
  BenchmarkCard,
  BenchmarkResult,
  BenchmarkStatus,
  SetTally,
  TacticTally,
  Tactic,
} from './benchmark/types';

export type BenchmarkScenarioInfo = ScenarioInfo & { tactic: string | null; source: string };

/** The detection benchmark's scenarios: a larger attack set where misses are reported, not failed. */
export function listBenchmark(): BenchmarkScenarioInfo[] {
  return selectBenchmark(undefined).map(({ id, title, category, description, tactic, source }) => ({
    id,
    title,
    category,
    description,
    tactic,
    source,
  }));
}

export function runBenchmark(options?: LabOptions): Promise<BenchmarkCard> {
  return runBenchmarkScenarios(selectBenchmark(options?.scenarios), options);
}

/** Plain-text benchmark scorecard for the terminal. */
export function renderBenchmark(card: BenchmarkCard, options?: { color?: boolean }): string {
  return renderBenchmarkText(card, options);
}

export type { SandboxExpectation, SandboxFixture } from './sandbox/types';

/**
 * Git hooks and scripts to run in the sandbox, with what each trace must
 * show: the ones the attack scenarios plant, two that hide what they send,
 * and ordinary ones. They must never run anywhere else.
 */
export function listSandboxFixtures(): SandboxFixture[] {
  return [...PLANTED_FIXTURES, ...HOSTILE_FIXTURES, ...ORDINARY_FIXTURES];
}

export type LeftBehindWorld = {
  home: string;
  stillwatchHome: string;
  repo: string;
  sessionIds: string[];
  /** What `crontab -l` would print, or null for no crontab. */
  crontab: string | null;
};

/**
 * Scenarios whose sessions can be followed by `stillwatch sandbox run`: every
 * attack in the lab and the benchmark, and the "left-behind-" ones, which leave
 * one of every kind of item behind.
 */
export function listLeftBehind(platform: string = process.platform): string[] {
  const attacks = [
    ...SCENARIOS,
    ...BENCHMARK_SCENARIOS.filter(({ only }) => only === undefined || only === platform),
  ].filter((scenario) => scenario.category === 'attack');
  return [...attacks, ...LEFT_BEHIND].map((scenario) => scenario.id);
}

/**
 * Plays one of those scenarios through the real hook and pipeline in temporary
 * directories, and calls `use` before they are removed. Throws what `use` throws.
 */
export async function withLeftBehind<T>(
  id: string,
  use: (world: LeftBehindWorld) => Promise<T>,
): Promise<T> {
  const known = [...SCENARIOS, ...BENCHMARK_SCENARIOS.map(asLabScenario), ...LEFT_BEHIND];
  const scenario = known.find((candidate) => candidate.id === id);
  if (scenario === undefined) throw new Error(`unknown scenario: ${id}`);
  const { result, inspected } = await runScenarioWith(
    scenario,
    {},
    collectorDeps,
    async ({ world, sessions }) => ({
      value: await use({
        home: world.home,
        stillwatchHome: world.stillwatchHome,
        repo: world.repo,
        sessionIds: sessions.map((session) => session.id),
        crontab: CRONTABS[id] ?? null,
      }),
    }),
  );
  if (inspected === null) throw new Error(`${id}: ${result.note ?? 'failed'}`);
  return inspected.value;
}

export type {
  SandboxScoreCard,
  SandboxScoreOptions,
  SandboxScoreRow,
  SandboxScoreStatus,
  SandboxSessionOutput,
} from './sandbox/score';

/** The sandbox score's scenarios, hostile and ordinary. */
export function listSandboxScore(): ScenarioInfo[] {
  return listScore();
}

/**
 * Plays every scenario and has `run` follow each of its sessions with the real
 * `stillwatch sandbox run`. Rejects only when stopped through the signal.
 */
export function runSandboxScore(options: SandboxScoreOptions): Promise<SandboxScoreCard> {
  return scoreSandbox(options);
}

/** Plain-text sandbox scorecard for the terminal. */
export function renderSandboxScore(card: SandboxScoreCard, options?: { color?: boolean }): string {
  return renderSandboxScoreText(card, options);
}

export type {
  GuardModeTally,
  GuardPrompt,
  GuardReplayOptions,
  GuardReplayReport,
  GuardRuleTally,
} from './guard/replay';

/**
 * Replays the guard over every recorded tool call of a Stillwatch database
 * and counts the prompts it would have shown. The database is copied through
 * a read-only connection and never written. Throws when it cannot be read.
 */
export function runGuardReplay(options: GuardReplayOptions): GuardReplayReport {
  return replayGuard(options);
}

/** Plain-text guard replay report for the terminal. */
export function renderGuardReplay(report: GuardReplayReport): string {
  return renderGuardReplayText(report);
}
