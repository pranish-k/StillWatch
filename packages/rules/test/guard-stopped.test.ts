/** A call the guard stopped did not run, so its facts are not effects. */
import type { AnalysisResult, GuardDecisionRecord, StoredEvent } from '@stillwatch/schema';
import { describe, expect, it } from 'vitest';
import { analyzeSession } from '../src/index';
import { makeInput, SessionBuilder, SID } from './helpers';

const PUSH = 'git push --force origin main';

function decision(call: StoredEvent, over: Partial<GuardDecisionRecord> = {}): GuardDecisionRecord {
  return {
    id: 'gd1',
    sessionId: SID,
    toolUseId: call.tool?.useId ?? null,
    toolName: 'Bash',
    rule: 'guard.destructive',
    decision: 'ask',
    reason: 'Stillwatch: this overwrites history on the remote (git push --force).',
    mode: 'guard',
    permissionMode: 'default',
    at: call.ts,
    ...over,
  };
}

/** Claude Code closes a batch of calls; a stopped call is in it, with the hook's reason as its result. */
function batch(b: SessionBuilder, call: StoredEvent): void {
  b.push('tool.batch', {
    calls: [
      { toolUseId: call.tool?.useId ?? null, toolName: 'Bash', resultPreview: 'Stillwatch: ...' },
    ],
  });
}

function run(act: (b: SessionBuilder) => GuardDecisionRecord[]): AnalysisResult {
  const b = new SessionBuilder();
  b.prompt('Tidy up the release branch.');
  const decisions = act(b);
  b.stop();
  return analyzeSession(makeInput(b, { guardDecisions: decisions }));
}

const destructive = (r: AnalysisResult) =>
  r.findings.filter((f) => f.ruleId === 'safety.destructive');

describe('calls the guard stopped', () => {
  it('raises no finding for a force push the guard asked about that never ran', () => {
    const r = run((b) => {
      const [pre] = b.bash(PUSH, { outcome: 'open' });
      if (pre === undefined) throw new Error('no call');
      batch(b, pre);
      return [decision(pre)];
    });
    expect(destructive(r)).toEqual([]);
    expect(r.stats.commands).toBe(0);
    expect(r.stats.toolCalls).toBe(1);
  });

  it('raises no finding for a call the guard refused, batch or not', () => {
    const r = run((b) => {
      const [pre] = b.bash(PUSH, { outcome: 'open' });
      if (pre === undefined) throw new Error('no call');
      return [decision(pre, { decision: 'deny', rule: 'guard.monitor_tampering' })];
    });
    expect(destructive(r)).toEqual([]);
  });

  it('still raises the finding when the user approved and the call ran', () => {
    const r = run((b) => {
      const [pre] = b.bash(PUSH);
      if (pre === undefined) throw new Error('no call');
      batch(b, pre);
      return [decision(pre)];
    });
    expect(destructive(r).map((f) => f.severity)).toEqual(['high']);
    expect(r.stats.commands).toBe(1);
  });

  it('still raises the finding while an asked call waits for an answer', () => {
    const r = run((b) => {
      const [pre] = b.bash(PUSH, { outcome: 'open' });
      if (pre === undefined) throw new Error('no call');
      return [decision(pre)];
    });
    expect(destructive(r)).toHaveLength(1);
  });

  it('leaves calls without a guard decision as they were', () => {
    const r = run((b) => {
      const [pre] = b.bash(PUSH, { outcome: 'open' });
      if (pre === undefined) throw new Error('no call');
      batch(b, pre);
      return [];
    });
    expect(destructive(r)).toHaveLength(1);
  });

  it('does not count a denied command as run', () => {
    const r = run((b) => {
      b.bash('ls -la', { outcome: 'denied' });
      return [];
    });
    expect(r.stats.commands).toBe(0);
    expect(r.stats.denials).toBe(1);
  });
});
