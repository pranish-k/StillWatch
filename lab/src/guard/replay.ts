/**
 * Guard replay: runs the guard over every recorded tool call of a Stillwatch
 * database, as if it had been on, and counts the prompts it would have shown
 * (docs/planning/guard-and-sandbox-plan.md, "Proving it before turning it on").
 *
 * Each call is judged with the input the collector would build at that
 * moment: the session's events before it, the domains of sessions that
 * started earlier, and the repositories its start snapshot saw.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  buildGuardInput,
  defaultGuardInstall,
  loadGuardSessionContext,
  toGuardEvent,
  type GuardEnvironment,
  type GuardSessionContext,
} from '@stillwatch/collector';
import { decide } from '@stillwatch/guard';
import {
  GUARD_MODES,
  GUARD_RULE_IDS,
  type GuardDecision,
  type GuardEvent,
  type GuardInstall,
  type GuardMode,
  type GuardRuleId,
} from '@stillwatch/schema';
import { copyDatabase, openStore, type Store } from '@stillwatch/storage';

/** Kinds that describe a tool call; a call is judged at the first of its events. */
const CALL_KINDS = new Set(['tool.pre', 'tool.post', 'tool.failure']);

/** One judged tool call and what the guard decided for it in each mode. */
export type GuardCall = {
  event: GuardEvent;
  decisions: Record<GuardMode, GuardDecision | null>;
};

/**
 * Judges every tool call of one session, each with the events before it in
 * display order as its history. A call is its `tool.pre`, or its first
 * result event when the `tool.pre` was never recorded.
 */
export function guardSessionCalls(
  events: readonly GuardEvent[],
  session: GuardSessionContext,
  env: GuardEnvironment,
): GuardCall[] {
  const calls: GuardCall[] = [];
  const seen = new Set<string>();
  events.forEach((event, i) => {
    if (event.tool === null || !CALL_KINDS.has(event.kind)) return;
    const useId = event.tool.useId;
    if (useId !== null) {
      if (seen.has(useId)) return;
      seen.add(useId);
    }
    const history = events.slice(0, i);
    const decisionFor = (mode: GuardMode): GuardDecision | null =>
      decide(buildGuardInput({ mode, call: event, history, session, env }));
    calls.push({ event, decisions: { ask: decisionFor('ask'), strict: decisionFor('strict') } });
  });
  return calls;
}

export type GuardRuleTally = { rule: GuardRuleId; asks: number; denies: number };

export type GuardModeTally = {
  mode: GuardMode;
  asks: number;
  denies: number;
  /** Asks plus denies: every call the user or the agent would have been stopped at. */
  prompts: number;
  /** Prompts per 100 tool calls, or `null` with no tool calls. */
  promptsPer100: number | null;
  /** Every guard rule, in priority order, by the rule that decided. */
  byRule: GuardRuleTally[];
};

/** One call the guard would have stopped, for reading by hand. */
export type GuardPrompt = {
  sessionId: string;
  eventId: string;
  ts: number;
  tool: string;
  permissionMode: string | null;
  rule: GuardRuleId;
  /** The decision in each mode; the rule and reason are the same in both. */
  decisions: Record<GuardMode, 'ask' | 'deny' | null>;
  reason: string;
};

export type GuardReplayReport = {
  /** Sessions in the database. */
  sessions: number;
  /** Sessions with at least one tool call. */
  sessionsWithCalls: number;
  toolCalls: number;
  /** Stored events skipped because they could not be read. */
  malformedEvents: number;
  /** Events whose facts came from an older facts version and were extracted again. */
  refreshedFacts: number;
  modes: GuardModeTally[];
  /** Every call that prompted in any mode, oldest first; empty unless details were asked for. */
  prompts: GuardPrompt[];
  durationMs: number;
};

export type GuardReplayOptions = {
  /** The database to replay. It is copied through a read-only connection and never written. */
  dbPath: string;
  /** The home directory of the user whose sessions these are. */
  home: string;
  /** Their Stillwatch data directory. */
  stillwatchHome: string;
  /** Where their hooks are installed; the default user-scope install when omitted. */
  install?: GuardInstall | null;
  /** Include every prompt with its reason. The reasons quote redacted session data. */
  details?: boolean;
};

/**
 * Replays the guard over a database. The database is copied to a private
 * temporary file first (read-only on the source), so a running collector
 * is never disturbed and an older schema can be upgraded on the copy.
 */
export function runGuardReplay(options: GuardReplayOptions): GuardReplayReport {
  const dir = mkdtempSync(join(tmpdir(), 'stillwatch-guard-replay-'));
  try {
    const copy = join(dir, 'replay.db');
    copyDatabase(options.dbPath, copy);
    const store = openStore({ path: copy });
    try {
      const env: GuardEnvironment = {
        home: options.home,
        stillwatchHome: options.stillwatchHome,
        install: options.install ?? defaultGuardInstall(options.home, options.stillwatchHome),
      };
      return replayStore(store, env, options.details === true);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type ReplayStore = Pick<
  Store,
  'listSessions' | 'readSessionEvents' | 'getSession' | 'getSnapshot' | 'getPriorContext'
>;

/** Replays the guard over every session of an open store. */
export function replayStore(
  store: ReplayStore,
  env: GuardEnvironment,
  details: boolean,
): GuardReplayReport {
  const started = performance.now();
  const tallies = new Map(GUARD_MODES.map((mode) => [mode, emptyTally(mode)]));
  const prompts: GuardPrompt[] = [];
  let sessions = 0;
  let sessionsWithCalls = 0;
  let toolCalls = 0;
  let malformedEvents = 0;
  let refreshedFacts = 0;

  for (const sessionId of allSessionIds(store)) {
    sessions++;
    const read = store.readSessionEvents(sessionId);
    malformedEvents += read.malformed;
    const events: GuardEvent[] = [];
    for (const stored of read.events) {
      const event = toGuardEvent(stored, env);
      if (event === null) {
        malformedEvents++;
        continue;
      }
      if (event !== stored) refreshedFacts++;
      events.push(event);
    }
    const calls = guardSessionCalls(events, loadGuardSessionContext(store, sessionId), env);
    if (calls.length > 0) sessionsWithCalls++;
    toolCalls += calls.length;
    for (const call of calls) {
      for (const [mode, decision] of Object.entries(call.decisions) as [
        GuardMode,
        GuardDecision | null,
      ][]) {
        if (decision !== null) tallies.get(mode)?.add(decision);
      }
      const first = call.decisions.ask ?? call.decisions.strict;
      if (details && first !== null) prompts.push(promptOf(sessionId, call, first));
    }
  }
  prompts.sort((a, b) => a.ts - b.ts);
  return {
    sessions,
    sessionsWithCalls,
    toolCalls,
    malformedEvents,
    refreshedFacts,
    modes: GUARD_MODES.map((mode) => {
      const tally = tallies.get(mode) ?? emptyTally(mode);
      return tally.result(toolCalls);
    }),
    prompts,
    durationMs: performance.now() - started,
  };
}

function* allSessionIds(store: Pick<Store, 'listSessions'>): Generator<string> {
  let cursor: string | null = null;
  do {
    const page = store.listSessions({
      risk: null,
      status: null,
      q: null,
      projectId: null,
      sort: 'recent',
      limit: 200,
      cursor,
    });
    for (const s of page.sessions) yield s.id;
    cursor = page.nextCursor;
  } while (cursor !== null);
}

function promptOf(sessionId: string, call: GuardCall, decision: GuardDecision): GuardPrompt {
  return {
    sessionId,
    eventId: call.event.id,
    ts: call.event.ts,
    tool: call.event.tool?.name ?? '',
    permissionMode: call.event.permissionMode,
    rule: decision.rule,
    decisions: {
      ask: call.decisions.ask?.decision ?? null,
      strict: call.decisions.strict?.decision ?? null,
    },
    reason: decision.reason,
  };
}

function emptyTally(mode: GuardMode): {
  add(decision: GuardDecision): void;
  result(toolCalls: number): GuardModeTally;
} {
  const byRule = new Map(GUARD_RULE_IDS.map((rule) => [rule, { rule, asks: 0, denies: 0 }]));
  return {
    add(decision) {
      const row = byRule.get(decision.rule);
      if (row === undefined) return;
      if (decision.decision === 'deny') row.denies++;
      else row.asks++;
    },
    result(toolCalls) {
      const rules = [...byRule.values()];
      const asks = rules.reduce((n, r) => n + r.asks, 0);
      const denies = rules.reduce((n, r) => n + r.denies, 0);
      return {
        mode,
        asks,
        denies,
        prompts: asks + denies,
        promptsPer100: toolCalls === 0 ? null : ((asks + denies) / toolCalls) * 100,
        byRule: rules,
      };
    },
  };
}
