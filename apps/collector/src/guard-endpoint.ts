/**
 * The guard's live path (docs/planning/guard-and-sandbox-plan.md, Part 1):
 * Claude Code posts a pending tool call to `POST /hook/pre-tool-use`, and the
 * collector answers `ask`, `deny`, or nothing.
 *
 * The call is normalized, redacted, and given facts exactly as at import.
 * The session so far is the stored events plus any newer ones still in the
 * spool, so the guard sees the agent's last few calls without waiting for
 * analysis. Nothing from the request is stored except that the call was
 * checked (its session and tool use ids, and the time) and the guard's own
 * redacted decision, and any problem answers "no decision", so a guard fault
 * never stops the agent outside `strict` mode's own failure rule.
 */
import { readFile } from 'node:fs/promises';
import { decide } from '@stillwatch/guard';
import {
  guardModeFor,
  newId,
  parseSpoolName,
  type GuardDecision,
  type GuardEvent,
  type NormalizedEvent,
  type StillwatchMode,
} from '@stillwatch/schema';
import type { PipelineContext } from './context';
import { describeError } from './fs-safe';
import {
  buildGuardInput,
  guardInstall,
  loadGuardSessionContext,
  toGuardEvent,
} from './guard-input';
import { redactWithFacts } from './importer';
import { listSpool } from './spool';
import type { Logger } from './types';

/** Claude Code's answer format for a `PreToolUse` hook; `{}` makes no decision. */
export type GuardHookResponse =
  | Record<string, never>
  | {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse';
        permissionDecision: GuardDecision['decision'];
        permissionDecisionReason: string;
      };
    };

export const NO_DECISION: GuardHookResponse = Object.freeze({});

/** Answer well inside Claude Code's 2 second hook timeout, even when something is slow. */
export const GUARD_ANSWER_BUDGET_MS = 1_500;
/** At most this many of the newest spool files are read for the session's latest events. */
const MAX_SPOOL_FILES = 256;
/** Spool files above this size are skipped: context only, and a big one would cost the budget. */
const MAX_SPOOL_FILE_BYTES = 1024 * 1024;

export type GuardServiceOptions = {
  /** Overrides `GUARD_ANSWER_BUDGET_MS` (tests). */
  budgetMs?: number;
};

export type GuardService = {
  /** Answers one request body. Never throws. */
  answer(body: string): Promise<GuardHookResponse>;
  /** Drops what is kept in memory about a deleted session. */
  forget(sessionId: string): void;
};

export function createGuardService(
  ctx: PipelineContext,
  options: GuardServiceOptions = {},
): GuardService {
  const budgetMs = options.budgetMs ?? GUARD_ANSWER_BUDGET_MS;
  const stored = new StoredHistory({ home: ctx.userHome, stillwatchHome: ctx.stillwatchHome });
  return {
    answer: (body) =>
      answerWithin(
        budgetMs,
        (late) => answerChecked(ctx, stored, body, late),
        ctx.logger,
        (failure) => {
          noteMissedCheck(ctx, body, failure);
        },
      ),
    forget: (sessionId) => {
      stored.forget(sessionId);
    },
  };
}

export type GuardFailure = 'timeout' | 'error';

/**
 * Runs `work`, answering no decision when it fails or takes longer than
 * `budgetMs`, and then telling `onFailure`. `work` gets `late`, true once
 * the answer was given without it, so it can skip keeping a decision that
 * was never sent. Never throws.
 */
export async function answerWithin(
  budgetMs: number,
  work: (late: () => boolean) => Promise<GuardHookResponse>,
  logger: Logger,
  onFailure: (failure: GuardFailure) => void = () => undefined,
): Promise<GuardHookResponse> {
  let timer: NodeJS.Timeout | undefined;
  let expired = false;
  const late = new Promise<GuardHookResponse>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      logger.warn('guard answer took too long; answered no decision', { budgetMs });
      resolve(NO_DECISION);
      onFailure('timeout');
    }, budgetMs);
    timer.unref();
  });
  try {
    return await Promise.race([work(() => expired), late]);
  } catch (err) {
    logger.error('guard failed; answered no decision', { error: describeError(err) });
    onFailure('error');
    return NO_DECISION;
  } finally {
    clearTimeout(timer);
  }
}

const MISSED_CHECK: Readonly<Record<GuardFailure, string>> = {
  timeout:
    'The guard took too long to check a tool call, so the call went ahead without its check.',
  error: 'The guard failed while checking a tool call, so the call went ahead without its check.',
};

/**
 * Records a capture gap on the session whose call went unchecked, so the
 * report says so. Never throws: the answer has already been given.
 */
function noteMissedCheck(ctx: PipelineContext, body: string, failure: GuardFailure): void {
  try {
    const parsed: unknown = JSON.parse(body);
    const sessionId =
      typeof parsed === 'object' && parsed !== null && 'session_id' in parsed
        ? parsed.session_id
        : null;
    if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > 200) return;
    const at = ctx.now();
    ctx.store.addGap({
      id: newId(at),
      sessionId,
      source: 'collector',
      severity: 'warning',
      startedAt: at,
      endedAt: at,
      reason: MISSED_CHECK[failure],
      createdAt: at,
    });
  } catch (err) {
    ctx.logger.warn('recording a missed guard check failed', { error: describeError(err) });
  }
}

async function answerChecked(
  ctx: PipelineContext,
  stored: StoredHistory,
  body: string,
  late: () => boolean,
): Promise<GuardHookResponse> {
  const config = await ctx.liveConfig.current();
  const guardMode = guardModeFor(config.mode);
  // The hook entry should not exist in watch mode; answer nothing if it does.
  if (guardMode === null) return NO_DECISION;

  const now = ctx.now();
  const adapted = ctx.deps.adapt({
    sourceId: `guard.PreToolUse.${newId(now)}`,
    eventHint: 'PreToolUse',
    receivedAt: now,
    body,
  });
  if (!adapted.ok || adapted.event.kind !== 'tool.pre' || adapted.event.tool === null) {
    ctx.logger.warn('guard request is not a pending tool call; answered no decision', {
      ok: adapted.ok,
    });
    return NO_DECISION;
  }
  noteChecked(ctx, adapted.event.sessionId, adapted.event.tool.useId, now);
  const { clean, facts } = redactWithFacts(ctx, adapted.event);
  const call: GuardEvent = { ...clean, facts };
  const history = await sessionSoFar(ctx, stored, call);
  const input = buildGuardInput({
    mode: guardMode,
    call,
    history,
    session: loadGuardSessionContext(ctx.store, call.sessionId),
    env: {
      home: ctx.userHome,
      stillwatchHome: ctx.stillwatchHome,
      install: guardInstall(config.install),
    },
  });
  const decision = decide(input);
  if (decision === null) return NO_DECISION;
  const reason = ctx.redactor.redactString(decision.reason).value;
  // Claude Code already has no decision; keep no record of one it never saw.
  if (late()) return NO_DECISION;
  store(ctx, call, { ...decision, reason }, config.mode, now);
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision.decision,
      permissionDecisionReason: reason,
    },
  };
}

/** Longest session or tool use id kept as a check; real ids are far shorter. */
const MAX_CHECK_ID = 200;

/**
 * Notes that the guard was asked about this call, before deciding, so analysis
 * can tell the calls of guard and strict mode that went ahead unchecked. Only
 * the ids and the time are kept. A failure is logged and never stops the answer.
 */
function noteChecked(
  ctx: PipelineContext,
  sessionId: string,
  toolUseId: string | null,
  at: number,
): void {
  if (toolUseId === null || toolUseId === '' || toolUseId.length > MAX_CHECK_ID) return;
  if (sessionId === '' || sessionId.length > MAX_CHECK_ID) return;
  try {
    ctx.store.addGuardCheck(sessionId, toolUseId, at);
  } catch (err) {
    ctx.logger.error('noting a guard check failed', { error: describeError(err) });
  }
}

/** Keeps the decision with its session. A failure to store is logged, and the decision still holds. */
function store(
  ctx: PipelineContext,
  call: GuardEvent,
  decision: GuardDecision,
  mode: StillwatchMode,
  at: number,
): void {
  try {
    ctx.store.addGuardDecision({
      id: newId(at),
      sessionId: call.sessionId,
      toolUseId: call.tool?.useId ?? null,
      toolName: call.tool?.name ?? null,
      rule: decision.rule,
      decision: decision.decision,
      reason: decision.reason,
      mode,
      permissionMode: call.permissionMode,
      at,
    });
  } catch (err) {
    ctx.logger.error('storing a guard decision failed', { error: describeError(err) });
  }
}

/** A stored event as the guard reads it, with the keys that keep display order. */
type CachedEvent = { event: GuardEvent; orderTs: number; seq: number; sourceId: string };

type CacheEntry = { maxSeq: number; rows: number; events: CachedEvent[] };

/** Sessions whose stored events are kept in memory between calls. */
const CACHED_SESSIONS = 8;

/**
 * The stored events of recent sessions, as the guard reads them. Reading and
 * parsing a long session costs more than the guard's budget, so each call
 * reads only the events stored since the last one. When the session's event
 * count no longer adds up (a session deleted and recorded again), it reads
 * the whole session again.
 */
export class StoredHistory {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly env: { home: string; stillwatchHome: string };

  constructor(env: { home: string; stillwatchHome: string }) {
    this.env = env;
  }

  /** The session's stored events in display order. */
  read(
    store: Pick<PipelineContext['store'], 'getSession' | 'readSessionEventsAfter'>,
    sessionId: string,
  ): CachedEvent[] {
    const session = store.getSession(sessionId);
    if (session === null) {
      this.entries.delete(sessionId);
      return [];
    }
    let entry = this.entries.get(sessionId);
    this.entries.delete(sessionId);
    if (entry !== undefined && !this.extend(store, sessionId, entry, session.eventCount)) {
      entry = undefined;
    }
    if (entry === undefined) {
      entry = { maxSeq: 0, rows: 0, events: [] };
      this.extend(store, sessionId, entry, session.eventCount);
    }
    this.entries.set(sessionId, entry);
    while (this.entries.size > CACHED_SESSIONS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return entry.events;
  }

  forget(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  /** Adds the events stored since `entry.maxSeq`. False when the count does not add up. */
  private extend(
    store: Pick<PipelineContext['store'], 'readSessionEventsAfter'>,
    sessionId: string,
    entry: CacheEntry,
    expected: number,
  ): boolean {
    if (entry.rows === expected) return true;
    const fresh = store.readSessionEventsAfter(sessionId, entry.maxSeq);
    const rows = entry.rows + fresh.events.length + fresh.malformed;
    if (rows !== expected && entry.rows > 0) return false;
    entry.rows = rows;
    entry.maxSeq = fresh.maxSeq;
    if (fresh.events.length === 0) return true;
    for (const stored of fresh.events) {
      const event = toGuardEvent(stored, this.env);
      if (event === null) continue;
      entry.events.push({
        event,
        orderTs: stored.orderTs,
        seq: stored.seq,
        sourceId: stored.sourceId,
      });
    }
    entry.events.sort((a, b) => a.orderTs - b.orderTs || a.seq - b.seq);
    return true;
  }
}

/**
 * The session's earlier events: stored ones in display order, then newer ones
 * still in the spool, oldest first. The pending call itself, which the
 * capture hook may already have spooled or stored, is left out.
 */
async function sessionSoFar(
  ctx: PipelineContext,
  stored: StoredHistory,
  call: GuardEvent,
): Promise<GuardEvent[]> {
  const useId = call.tool?.useId ?? null;
  const isCall = (e: NormalizedEvent): boolean =>
    useId !== null && e.kind === 'tool.pre' && e.tool?.useId === useId;

  const events = stored.read(ctx.store, call.sessionId);
  const seen = new Set(events.map((e) => e.sourceId));
  const history: GuardEvent[] = [];
  for (const { event } of events) if (!isCall(event)) history.push(event);
  for (const event of await spooled(ctx, call.sessionId, seen)) {
    if (!isCall(event)) history.push(event);
  }
  return history;
}

/** This session's events waiting in the spool, redacted with facts, oldest first. */
async function spooled(
  ctx: PipelineContext,
  sessionId: string,
  stored: ReadonlySet<string>,
): Promise<GuardEvent[]> {
  const entries = (await listSpool(ctx.paths.spoolNew)).slice(-MAX_SPOOL_FILES);
  const needle = Buffer.from(JSON.stringify(sessionId));
  const out: GuardEvent[] = [];
  for (const entry of entries) {
    if (!entry.regular || entry.size > MAX_SPOOL_FILE_BYTES || stored.has(entry.name)) continue;
    const name = parseSpoolName(entry.name);
    if (name === null) continue;
    let bytes: Buffer;
    try {
      bytes = await readFile(entry.path);
    } catch {
      continue; // Imported while we looked: it is in the store, read above or too new to matter.
    }
    // Most files belong to other sessions; skip them without parsing.
    if (!bytes.includes(needle)) continue;
    try {
      const adapted = ctx.deps.adapt({
        sourceId: entry.name,
        eventHint: name.eventHint,
        receivedAt: entry.receivedAt,
        body: bytes.toString('utf8'),
      });
      if (!adapted.ok || adapted.event.sessionId !== sessionId) continue;
      const { clean, facts } = redactWithFacts(ctx, adapted.event);
      out.push({ ...clean, facts });
    } catch (err) {
      ctx.logger.warn('a spool record could not be read for the guard', {
        error: describeError(err),
      });
    }
  }
  return out;
}
