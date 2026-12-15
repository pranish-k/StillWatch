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
import { runScenarios } from './runner';
import { PLANTED_FIXTURES } from './sandbox/planted';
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
