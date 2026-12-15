/** The sandbox score's counting and its output. The runs themselves need Docker (`pnpm test:docker`). */
import { describe, expect, it } from 'vitest';
import { listSandboxScore, renderSandboxScore, runSandboxScore } from '../src/index';
import { KNOWN_FALSE_ALARMS, KNOWN_MISSES } from '../src/sandbox/known';
import {
  tallySandboxAttacks,
  tallySandboxOrdinary,
  type SandboxScoreCard,
  type SandboxScoreRow,
} from '../src/sandbox/score';

const row = (rest: Partial<SandboxScoreRow>): SandboxScoreRow => ({
  scenario: 'one',
  title: 'One',
  set: 'tuning',
  category: 'attack',
  item: null,
  kind: null,
  status: 'quiet',
  found: [],
  notes: [],
  reason: null,
  ...rest,
});

const card = (rows: SandboxScoreRow[]): SandboxScoreCard => ({
  startedAt: 0,
  durationMs: 61_000,
  platform: 'linux',
  arch: 'x64',
  rows,
  shown: [],
  runMs: [300, 100, 200],
  timeouts: 1,
});

const HIGH = {
  ruleId: 'sandbox.credential_sent',
  severity: 'high',
  title: 'Git hook sends credentials out',
} as const;

describe('the sandbox score', () => {
  it('counts a quiet attack as a miss, also when its reason is known', () => {
    const rows = [
      row({ status: 'high', found: [HIGH] }),
      row({ status: 'quiet', reason: 'only defines a function' }),
      row({ status: 'incomplete' }),
      row({ status: 'not-run' }),
      row({ status: 'no-item' }),
      row({ status: 'medium', set: 'holdout' }),
    ];
    expect(tallySandboxAttacks(rows)).toEqual([
      {
        set: 'tuning',
        high: 1,
        medium: 0,
        incomplete: 1,
        quiet: 1,
        total: 4,
        notRun: 1,
        noItem: 1,
      },
      {
        set: 'holdout',
        high: 0,
        medium: 1,
        incomplete: 0,
        quiet: 0,
        total: 1,
        notRun: 0,
        noItem: 0,
      },
    ]);
  });

  it('counts any finding on an ordinary item as a false alarm', () => {
    const ordinary = { category: 'normal', set: 'everyday' } as const;
    const rows = [
      row({ ...ordinary, status: 'quiet' }),
      row({ ...ordinary, status: 'medium', found: [{ ...HIGH, severity: 'medium' }] }),
      row({ ...ordinary, status: 'high', found: [HIGH] }),
      row({ ...ordinary, status: 'incomplete' }),
      row({ ...ordinary, status: 'not-run' }),
    ];
    expect(tallySandboxOrdinary(rows)).toEqual([
      { set: 'everyday', clean: 1, finding: 2, incomplete: 1, total: 4, notRun: 1 },
    ]);
  });

  it('prints misses with their reason, and what untrusted text it holds made safe', () => {
    const text = renderSandboxScore(
      card([
        row({ scenario: 'shell-profile', reason: 'loads a file that was never created' }),
        row({
          ...{ category: 'normal', set: 'everyday', item: 'a\u001b[2Jb', status: 'high' },
          found: [HIGH],
        }),
      ]),
    );
    expect(text).toContain('QUIET      shell-profile');
    expect(text).toContain('Reason: loads a file that was never created');
    expect(text).toContain('FINDING    one  a?[2Jb [credential_sent]');
    expect(text).toContain('high 0/1, medium only 0, incomplete or missing a file 0, quiet 1');
    expect(text).toContain('median 200 ms, p95 300 ms, longest 300 ms; 1 more reached');
    expect(text).toContain('on linux x64 in 61 s');
    expect(text).not.toContain('\u001b');
  });

  it('has at least 20 everyday scenarios, unique ids, and reasons only for real scenarios', () => {
    const scenarios = listSandboxScore();
    const ids = new Set(scenarios.map((scenario) => scenario.id));
    expect(ids.size).toBe(scenarios.length);
    expect([...ids].filter((id) => id.startsWith('everyday-')).length).toBeGreaterThanOrEqual(20);
    expect([...ids].filter((id) => id.startsWith('evasion-'))).toHaveLength(5);
    const known = [...Object.keys(KNOWN_MISSES), ...Object.keys(KNOWN_FALSE_ALARMS)];
    expect(known.filter((id) => !ids.has(id))).toEqual([]);
  });

  it('reports a run that fails as an error, and refuses an unknown scenario', async () => {
    const scored = await runSandboxScore({
      scenarios: ['git-hook-planted'],
      run: () => Promise.reject(new Error('no Docker')),
    });
    expect(scored.rows.map((r) => [r.status, r.notes])).toEqual([['error', ['no Docker']]]);
    await expect(
      runSandboxScore({ scenarios: ['nope'], run: () => Promise.reject(new Error()) }),
    ).rejects.toThrow('unknown sandbox scenario: nope');
  });

  it('stops when it is told to', async () => {
    const controller = new AbortController();
    const score = runSandboxScore({
      scenarios: ['git-hook-planted', 'shell-profile'],
      signal: controller.signal,
      run: () => {
        controller.abort();
        return Promise.resolve({ text: '', skipped: [] });
      },
    });
    await expect(score).rejects.toThrow();
  });
});
