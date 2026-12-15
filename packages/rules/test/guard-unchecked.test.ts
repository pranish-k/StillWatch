/**
 * Calls made in guard or strict mode that the guard never checked, because the
 * collector was not answering, become a capture gap.
 */
import type { AnalysisResult, CaptureGap, ModeChange, StoredEvent } from '@stillwatch/schema';
import { describe, expect, it } from 'vitest';
import { analyzeSession } from '../src/index';
import { makeInput, SessionBuilder, SID, T0 } from './helpers';

const GUARD_ON: ModeChange[] = [
  { mode: 'watch', at: 0 },
  { mode: 'guard', at: T0 },
];

function useId(events: StoredEvent[]): string {
  const id = events[0]?.tool?.useId ?? null;
  if (id === null) throw new Error('no tool use id');
  return id;
}

function run(
  act: (b: SessionBuilder) => void,
  over: { modeHistory?: ModeChange[]; guardChecks?: string[] } = {},
): AnalysisResult {
  const b = new SessionBuilder();
  b.prompt('Tidy up the release branch.');
  act(b);
  b.stop();
  return analyzeSession(
    makeInput(b, {
      modeHistory: over.modeHistory ?? GUARD_ON,
      guardChecks: over.guardChecks ?? [],
    }),
  );
}

const unchecked = (r: AnalysisResult): CaptureGap | undefined =>
  r.gaps.find((g) => g.reason.includes("without the guard's check"));

describe('calls the guard never checked', () => {
  it('records a gap for guarded calls that ran while the collector was not answering', () => {
    let first: StoredEvent[] = [];
    const r = run((b) => {
      first = b.bash('git status');
      b.write('/repo/notes.md', 'notes');
      b.mcp('mcp__github__create_issue', { title: 'x' });
    });
    const gap = unchecked(r);
    expect(gap).toMatchObject({
      sessionId: SID,
      source: 'collector',
      severity: 'warning',
      startedAt: first[0]?.ts,
      reason:
        "3 tool calls in guard mode went ahead without the guard's check: the collector was not answering, or this session had not loaded the guard's hook.",
    });
  });

  it('names strict mode, and counts one call in the singular', () => {
    const r = run((b) => b.bash('git status'), {
      modeHistory: [{ mode: 'strict', at: T0 }],
    });
    expect(unchecked(r)?.reason).toMatch(/^1 tool call in strict mode went ahead/);
  });

  it('records no gap in watch mode', () => {
    const r = run((b) => b.bash('git status'), { modeHistory: [{ mode: 'watch', at: 0 }] });
    expect(unchecked(r)).toBeUndefined();
  });

  it('records no gap when the guard checked every call, or decided about it', () => {
    const b = new SessionBuilder();
    b.prompt('Tidy up the release branch.');
    const checked = b.bash('git status');
    const decided = b.bash('git push --force origin main');
    b.stop();
    const r = analyzeSession(
      makeInput(b, {
        modeHistory: GUARD_ON,
        guardChecks: [useId(checked)],
        guardDecisions: [
          {
            id: 'gd1',
            sessionId: SID,
            toolUseId: useId(decided),
            toolName: 'Bash',
            rule: 'guard.destructive',
            decision: 'ask',
            reason: 'Stillwatch: this overwrites history on the remote (git push --force).',
            mode: 'guard',
            permissionMode: 'default',
            at: decided[0]?.ts ?? 0,
          },
        ],
      }),
    );
    expect(unchecked(r)).toBeUndefined();
  });

  it('does not judge calls made before the guard was turned on, or before the history begins', () => {
    const b = new SessionBuilder();
    b.prompt('Tidy up the release branch.');
    const before = b.bash('git status');
    b.advance(60_000);
    const turnedOn = b.ts;
    b.bash('git log');
    b.stop();
    const history: ModeChange[] = [
      { mode: 'watch', at: 0 },
      { mode: 'guard', at: turnedOn },
    ];
    const r = analyzeSession(makeInput(b, { modeHistory: history }));
    expect(unchecked(r)?.reason).toMatch(/^1 tool call in guard mode/);
    expect(unchecked(r)?.startedAt).toBeGreaterThan(before[0]?.ts ?? Infinity);

    // A history that starts after the session (a config upgraded later) judges nothing.
    const late = analyzeSession(makeInput(b, { modeHistory: [{ mode: 'guard', at: b.ts + 1 }] }));
    expect(unchecked(late)).toBeUndefined();
  });

  it('ignores tools the guard is not asked about, and calls that never ran', () => {
    const r = run((b) => {
      b.read('/repo/README.md');
      b.bash('git push --force origin main', { outcome: 'open' });
      b.bash('rm -rf build', { outcome: 'denied' });
    });
    expect(unchecked(r)).toBeUndefined();
  });

  it('counts a guarded call that ran and failed', () => {
    const r = run((b) => b.bash('npm test', { outcome: 'fail' }));
    expect(unchecked(r)?.reason).toMatch(/^1 tool call in guard mode/);
  });
});
