import type { GuardDecisionRecord } from '@stillwatch/schema';
import { describe, expect, it } from 'vitest';
import { ev, item, openTemp, tool } from './helpers';

const SID = 's1';

function decision(over: Partial<GuardDecisionRecord> = {}): GuardDecisionRecord {
  return {
    id: `gd-${over.toolUseId ?? 'x'}`,
    sessionId: SID,
    toolUseId: 'u1',
    toolName: 'Bash',
    rule: 'guard.destructive',
    decision: 'ask',
    reason: 'Stillwatch: this overwrites history on the remote (git push --force).',
    mode: 'guard',
    permissionMode: 'default',
    at: 5_000,
    ...over,
  };
}

function startSession() {
  const store = openTemp();
  store.insertEvents([
    item(
      ev('session.start', { source: 'startup', model: null, sessionTitle: null }, { ts: 1_000 }),
    ),
  ]);
  return store;
}

const pre = (useId: string, ts = 4_999) =>
  item(ev('tool.pre', {}, { ts, tool: tool('Bash', useId) }));

describe('guard decisions', () => {
  it('stores a decision and shows it with the session, oldest first', () => {
    const store = startSession();
    store.addGuardDecision(decision({ id: 'b', toolUseId: 'u2', at: 6_000 }));
    store.addGuardDecision(decision({ id: 'a', toolUseId: 'u1', at: 5_000 }));
    store.addGuardDecision(decision({ id: 'a', toolUseId: 'u1', at: 5_000 }));
    const guard = store.getSessionDetail(SID)?.guard;
    expect(guard?.decisions.map((d) => d.id)).toEqual(['a', 'b']);
    expect(guard?.decisions[0]).toMatchObject({
      rule: 'guard.destructive',
      decision: 'ask',
      mode: 'guard',
      permissionMode: 'default',
      outcome: 'pending',
      eventId: null,
    });
  });

  it('works out each outcome from the events that follow', () => {
    const store = startSession();
    store.insertEvents([
      pre('ran'),
      item(ev('tool.post', {}, { ts: 5_100, tool: tool('Bash', 'ran') })),
      pre('failed'),
      item(
        ev('tool.failure', {}, { ts: 5_100, tool: tool('Bash', 'failed', { isInterrupt: false }) }),
      ),
      pre('aborted'),
      item(
        ev('tool.failure', {}, { ts: 5_100, tool: tool('Bash', 'aborted', { isInterrupt: true }) }),
      ),
      pre('denied'),
      item(ev('permission.denied', { reason: null }, { ts: 5_100, tool: tool('Bash', 'denied') })),
      pre('bypass'),
      item(ev('tool.post', {}, { ts: 5_100, tool: tool('Bash', 'bypass') })),
      pre('refused'),
      pre('refusedRan'),
      item(ev('tool.post', {}, { ts: 5_100, tool: tool('Bash', 'refusedRan') })),
      pre('refusedFailed'),
      item(
        ev(
          'tool.failure',
          {},
          {
            ts: 5_100,
            tool: tool('Bash', 'refusedFailed', { isInterrupt: false }),
          },
        ),
      ),
    ]);
    store.addGuardDecision(decision({ id: '1', toolUseId: 'ran' }));
    store.addGuardDecision(decision({ id: '2', toolUseId: 'failed' }));
    store.addGuardDecision(decision({ id: '3', toolUseId: 'aborted' }));
    store.addGuardDecision(decision({ id: '4', toolUseId: 'denied' }));
    store.addGuardDecision(
      decision({ id: '5', toolUseId: 'bypass', permissionMode: 'bypassPermissions' }),
    );
    store.addGuardDecision(decision({ id: '6', toolUseId: 'refused', decision: 'deny' }));
    // A refusal followed by a result never reached Claude Code: the call ran anyway.
    store.addGuardDecision(decision({ id: '7', toolUseId: 'refusedRan', decision: 'deny' }));
    store.addGuardDecision(decision({ id: '8', toolUseId: 'refusedFailed', decision: 'deny' }));
    const outcomes = store.getSessionGuard(SID).decisions.map((d) => [d.id, d.outcome]);
    expect(outcomes).toEqual([
      ['1', 'approved'],
      ['2', 'approved'],
      ['3', 'declined'],
      ['4', 'declined'],
      ['5', 'bypassed'],
      ['6', 'refused'],
      ['7', 'ran_anyway'],
      ['8', 'ran_anyway'],
    ]);
  });

  it('counts a call that never ran as declined once the session moved on, and links its tool.pre', () => {
    const store = startSession();
    store.insertEvents([pre('u1')]);
    store.addGuardDecision(decision());
    expect(store.getSessionGuard(SID).decisions[0]?.outcome).toBe('pending');
    // Claude Code with nobody to answer (`claude -p`): the batch ends without the call.
    store.insertEvents([item(ev('tool.batch', { calls: [] }, { ts: 5_200 }))]);
    const [view] = store.getSessionGuard(SID).decisions;
    expect(view?.outcome).toBe('declined');
    expect(view?.eventId).toBe(store.getSessionEvents(SID).find((e) => e.kind === 'tool.pre')?.id);
  });

  it('keeps a decision made before its session was stored, and shows it once the session arrives', () => {
    const store = openTemp();
    store.addGuardDecision(decision({ sessionId: 'later' }));
    expect(store.getSessionDetail('later')).toBeNull();
    store.insertEvents([
      item(
        ev(
          'session.start',
          { source: 'startup', model: null, sessionTitle: null },
          { sessionId: 'later', ts: 1_000 },
        ),
      ),
    ]);
    expect(store.getSessionDetail('later')?.guard.decisions).toHaveLength(1);
  });
});

describe('guard checks', () => {
  it('keeps the tool use ids the endpoint was asked about, once each, oldest first', () => {
    const store = startSession();
    store.addGuardCheck(SID, 'u2', 6_000);
    store.addGuardCheck(SID, 'u1', 5_000);
    store.addGuardCheck(SID, 'u1', 7_000);
    store.addGuardCheck('other', 'u3', 5_000);
    expect(store.getGuardChecks(SID)).toEqual(['u1', 'u2']);
  });
});

describe('session modes', () => {
  it('records each mode once per session, in the order first seen', () => {
    const store = startSession();
    store.noteSessionModes([SID], 'guard', 2_000);
    store.noteSessionModes([SID], 'watch', 3_000);
    store.noteSessionModes([SID], 'guard', 4_000);
    expect(store.getSessionGuard(SID).modes).toEqual(['guard', 'watch']);
  });

  it('gives a session recorded before modes existed no modes and no decisions', () => {
    const store = startSession();
    expect(store.getSessionDetail(SID)?.guard).toEqual({ modes: [], decisions: [] });
  });
});

describe('deleting guard data', () => {
  it('deletes decisions and modes with their session', () => {
    const store = startSession();
    store.noteSessionModes([SID], 'guard', 2_000);
    store.addGuardDecision(decision());
    store.addGuardCheck(SID, 'u1', 5_000);
    expect(store.deleteSession(SID)).toBe(true);
    expect(store.getSessionGuard(SID)).toEqual({ modes: [], decisions: [] });
    expect(store.getGuardChecks(SID)).toEqual([]);
  });

  it('deletes them with retention, also for sessions whose events never arrived', () => {
    const store = startSession();
    store.noteSessionModes([SID, 'ghost'], 'guard', 2_000);
    store.addGuardDecision(decision());
    store.addGuardDecision(decision({ id: 'g', sessionId: 'ghost', at: 2_000 }));
    store.addGuardDecision(decision({ id: 'new', sessionId: 'ghost-new', at: 90_000 }));
    store.addGuardCheck(SID, 'u1', 5_000);
    store.addGuardCheck('ghost', 'u2', 2_000);
    store.addGuardCheck('ghost-new', 'u3', 90_000);
    expect(store.deleteSessionsBefore(50_000)).toBe(1);
    expect(store.getGuardChecks(SID)).toEqual([]);
    expect(store.getGuardChecks('ghost')).toEqual([]);
    expect(store.getGuardChecks('ghost-new')).toEqual(['u3']);
    expect(store.getSessionGuard(SID)).toEqual({ modes: [], decisions: [] });
    expect(store.getSessionGuard('ghost')).toEqual({ modes: [], decisions: [] });
    expect(store.getSessionGuard('ghost-new').decisions).toHaveLength(1);
  });

  it('deletes everything with deleteAll', () => {
    const store = startSession();
    store.noteSessionModes([SID], 'strict', 2_000);
    store.addGuardDecision(decision());
    store.addGuardCheck(SID, 'u1', 5_000);
    store.deleteAll();
    expect(store.getSessionGuard(SID)).toEqual({ modes: [], decisions: [] });
    expect(store.getGuardChecks(SID)).toEqual([]);
  });
});
