import { SANDBOX_RESULT_VERSION, type SandboxRunRecord } from '@stillwatch/schema';
import { describe, expect, it } from 'vitest';
import type { Store } from '../src/index';
import { emptyResult, ev, finding, item, openTemp } from './helpers';

function run(sessionId: string, id: string, itemKey: string, startedAt: number): SandboxRunRecord {
  return {
    id,
    sessionId,
    itemKey,
    path: '/home/me/app/.git/hooks/pre-push',
    state: 'same',
    origin: 'session',
    missing: [],
    result: {
      v: SANDBOX_RESULT_VERSION,
      item: { kind: 'git-hook', root: 'project', path: itemKey, entry: null, sha256: 'a' },
      image: 'stillwatch-sandbox:test',
      startedAt,
      durationMs: 1,
      status: 'complete',
      incomplete: null,
      exitCode: 0,
      signal: null,
      canaries: [],
      filesRead: [],
      filesWritten: [],
      programs: [],
      lookups: [],
      connections: [],
      changes: [],
      warnings: [],
      output: { stdout: '', stderr: '' },
    },
  };
}

function sessions(...ids: string[]): Store {
  const store = openTemp();
  for (const [index, sessionId] of ids.entries()) {
    const data = { source: 'startup', model: null, sessionTitle: null };
    store.insertEvents([item(ev('session.start', data, { sessionId, ts: 1_000 * (index + 1) }))]);
  }
  return store;
}
const ids = (store: Store, session: string): string[] =>
  store.getSandboxRuns(session).map((record) => record.id);

describe('sandbox runs', () => {
  it('keeps the newest run of each item and shows them with the session', () => {
    const store = sessions('s1');
    store.saveSandboxRuns([run('s1', 'a', 'pre-push', 10), run('s1', 'b', '.zshrc', 20)]);
    store.saveSandboxRuns([run('s1', 'c', 'pre-push', 30)]);
    expect(ids(store, 's1')).toEqual(['b', 'c']);
    expect(store.getSessionDetail('s1')?.sandboxRuns.map((record) => record.id)).toEqual([
      'b',
      'c',
    ]);
  });

  it('marks the session for analysis', () => {
    const store = sessions('s1');
    const [pending] = store.pendingAnalysis();
    store.saveAnalysis('s1', emptyResult(), {
      summary: '',
      analyzedThroughSeq: pending?.maxSeq ?? 0,
      analysisVersion: 1_000,
      status: 'finished',
      endReason: null,
    });
    expect(store.pendingAnalysis()).toEqual([]);
    store.saveSandboxRuns([run('s1', 'a', 'pre-push', 10)]);
    expect(store.pendingAnalysis().map((p) => p.sessionId)).toEqual(['s1']);
  });

  it('refuses a run for a session it does not have, and then stores none of them', () => {
    const store = sessions('s1');
    const records = [run('s1', 'a', 'pre-push', 10), run('gone', 'b', 'pre-push', 10)];
    expect(() => store.saveSandboxRuns(records)).toThrow(/unknown session/);
    expect(ids(store, 's1')).toEqual([]);
  });

  it('deletes runs with their session, by retention, and with everything', () => {
    const store = sessions('s1', 's2', 's3');
    for (const id of ['s1', 's2', 's3']) store.saveSandboxRuns([run(id, `r-${id}`, 'x', 10)]);
    store.deleteSession('s1');
    expect(ids(store, 's1')).toEqual([]);
    store.deleteSessionsBefore(2_500);
    expect(ids(store, 's2')).toEqual([]);
    expect(ids(store, 's3')).toEqual(['r-s3']);
    store.deleteAll();
    expect(ids(store, 's3')).toEqual([]);
  });

  it('reads findings stored before sandbox runs existed', () => {
    const store = sessions('s1');
    const old = finding('s1', 'f1', 'high');
    const { sandboxRunIds: _, ...evidence } = old.evidence;
    store.saveAnalysis('s1', emptyResult({ findings: [{ ...old, evidence } as typeof old] }), {
      summary: '',
      analyzedThroughSeq: 1,
      analysisVersion: 6,
      status: 'finished',
      endReason: null,
    });
    expect(store.getSessionDetail('s1')?.findings[0]?.evidence.sandboxRunIds).toEqual([]);
  });
});
