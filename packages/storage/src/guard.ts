/**
 * The guard's stored decisions and the Stillwatch mode of each session.
 * A decision's outcome is not stored: it is worked out from the session's
 * events whenever the session is read, so a late `tool.post` still counts.
 */
import {
  guardOutcome,
  isStillwatchMode,
  type GuardDecisionRecord,
  type GuardDecisionView,
  type GuardRuleId,
  type SessionGuard,
  type StillwatchMode,
} from '@stillwatch/schema';
import type { Connection } from './connection';
import { num, text, textOrNull } from './rows';

/** Events after which a call that never ran counts as declined. */
const MOVED_ON_KINDS = ['tool.batch', 'turn.stop', 'turn.failure', 'session.end', 'prompt.submit'];

/** Stores one decision. Idempotent by id. */
export function addGuardDecision(conn: Connection, record: GuardDecisionRecord): void {
  conn.run(
    `INSERT OR IGNORE INTO guard_decisions
       (id, session_id, tool_use_id, tool_name, rule, decision, reason, mode, permission_mode, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    record.id,
    record.sessionId,
    record.toolUseId,
    record.toolName,
    record.rule,
    record.decision,
    record.reason,
    record.mode,
    record.permissionMode,
    record.at,
  );
}

/** Notes that the guard's endpoint was asked about a call. Idempotent; the first time wins. */
export function addGuardCheck(
  conn: Connection,
  sessionId: string,
  toolUseId: string,
  at: number,
): void {
  conn.run(
    'INSERT OR IGNORE INTO guard_checks (session_id, tool_use_id, at) VALUES (?, ?, ?)',
    sessionId,
    toolUseId,
    at,
  );
}

/** The tool use ids the guard's endpoint was asked about in the session. */
export function getGuardChecks(conn: Connection, sessionId: string): string[] {
  return conn
    .all('SELECT tool_use_id FROM guard_checks WHERE session_id = ? ORDER BY at', sessionId)
    .map((r) => text(r, 'tool_use_id'));
}

/** Notes that these sessions ran in `mode`; the first time per session and mode wins. */
export function noteSessionModes(
  conn: Connection,
  sessionIds: readonly string[],
  mode: StillwatchMode,
  at: number,
): void {
  if (sessionIds.length === 0) return;
  conn.tx(() => {
    for (const id of sessionIds) {
      conn.run(
        'INSERT OR IGNORE INTO session_modes (session_id, mode, first_at) VALUES (?, ?, ?)',
        id,
        mode,
        at,
      );
    }
  });
}

/** The session's modes and decisions, each decision with its outcome. */
export function getSessionGuard(conn: Connection, sessionId: string): SessionGuard {
  const modes = conn
    .all('SELECT mode FROM session_modes WHERE session_id = ? ORDER BY first_at, mode', sessionId)
    .map((r) => text(r, 'mode'))
    .filter(isStillwatchMode);
  const decisions = conn
    .all('SELECT * FROM guard_decisions WHERE session_id = ? ORDER BY at, id', sessionId)
    .map((r): GuardDecisionRecord => ({
      id: text(r, 'id'),
      sessionId,
      toolUseId: textOrNull(r, 'tool_use_id'),
      toolName: textOrNull(r, 'tool_name'),
      rule: text(r, 'rule') as GuardRuleId,
      decision: text(r, 'decision') === 'deny' ? 'deny' : 'ask',
      reason: text(r, 'reason'),
      mode: modeOf(text(r, 'mode')),
      permissionMode: textOrNull(r, 'permission_mode'),
      at: num(r, 'at'),
    }))
    .map((record) => withOutcome(conn, record));
  return { modes, decisions };
}

function modeOf(value: string): StillwatchMode {
  return isStillwatchMode(value) ? value : 'guard';
}

function withOutcome(conn: Connection, record: GuardDecisionRecord): GuardDecisionView {
  let ran = false;
  let denied = false;
  let eventId: string | null = null;
  if (record.toolUseId !== null) {
    const rows = conn.all(
      `SELECT id, kind, event FROM events WHERE session_id = ? AND tool_use_id = ?
       ORDER BY order_ts, seq`,
      record.sessionId,
      record.toolUseId,
    );
    for (const row of rows) {
      const kind = text(row, 'kind');
      if (kind === 'tool.pre') eventId ??= text(row, 'id');
      else if (kind === 'tool.post') ran = true;
      else if (kind === 'permission.denied') denied = true;
      else if (kind === 'tool.failure') {
        if (isInterrupt(text(row, 'event'))) denied = true;
        else ran = true;
      }
    }
  }
  const placeholders = MOVED_ON_KINDS.map(() => '?').join(', ');
  const movedOn =
    conn.get(
      `SELECT 1 AS x FROM events WHERE session_id = ? AND ts > ? AND kind IN (${placeholders}) LIMIT 1`,
      record.sessionId,
      record.at,
      ...MOVED_ON_KINDS,
    ) !== null;
  return { ...record, outcome: guardOutcome(record, { ran, denied, movedOn }), eventId };
}

/** True when a stored `tool.failure` was an abort, such as the user pressing Escape. */
function isInterrupt(eventJson: string): boolean {
  try {
    const event = JSON.parse(eventJson) as { tool?: { isInterrupt?: unknown } | null };
    return event.tool?.isInterrupt === true;
  } catch {
    return false;
  }
}
