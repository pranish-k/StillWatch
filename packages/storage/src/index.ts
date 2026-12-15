/**
 * @stillwatch/storage
 *
 * The local SQLite event store (ADR-008), using the built-in `node:sqlite`
 * module so there are no native dependencies. Load it lazily with
 * `process.getBuiltinModule('node:sqlite')` after installing the warning filter
 * from `installSqliteWarningFilter()`, because Node still prints an
 * ExperimentalWarning for it.
 *
 * Database rules:
 * - File mode 0600. WAL journal, synchronous=NORMAL, foreign_keys=ON,
 *   busy_timeout=5000, auto_vacuum=INCREMENTAL (set before the first table).
 * - Migrations are append-only, applied in a transaction, tracked by PRAGMA user_version.
 * - Every write that touches several rows runs in one transaction.
 * - Prepared statements are cached and reused.
 *
 * Hash chain (ADR-014), per session, in insertion order:
 *   seed     = sha256("stillwatch:" + sessionId)
 *   hash(e)  = sha256(prevHash + "\n" + canonicalJson(chainPayload(e)))
 * where chainPayload is the stored event: the NormalizedEvent fields plus
 * `facts` and `redactions`. `verifyChain` recomputes it.
 *
 * Display order: `orderTs` equals `ts`, except that a tool result
 * (`tool.post`, `tool.failure`, `permission.denied`) for a `tool.pre` with the
 * same tool use id sorts at least 0.001 ms after it, whichever arrives first.
 *
 * Session upkeep inside `insertEvents` (one transaction):
 * - Create the session on its first event of any kind (InstructionsLoaded can
 *   arrive before SessionStart). startedAt = min(ts), lastEventAt = max(ts).
 * - cwd: from session.start, else the first event with a cwd. transcriptPath: latest non-null.
 * - projectRoot/projectId/projectName: from `InsertEventInput.projectRoot` when the session has none;
 *   projectId = first 16 hex of sha256(projectRoot); projectName = basename.
 * - model: session.start data.model, then model.switch toModel. permissionMode: latest non-null.
 * - title: a non-null sessionTitle wins; otherwise the first line of the first
 *   `prompt.submit` with origin "user", capped at LIMITS.titleMax.
 * - status: session.end sets "finished", endedAt, endReason. Any later event
 *   (for example a resume) sets "active" again and clears endedAt. An event for
 *   an "interrupted" session sets it back to "active".
 * - agents: subagent.start/stop maintain rows; any event with an unknown agentId
 *   creates one. Events with agentId null belong to MAIN_AGENT_ID.
 * - Mark the session for analysis.
 *
 * Public API contract. Signatures are fixed; implementations replace the stubs.
 */
import type {
  AnalysisResult,
  CaptureGap,
  EventFacts,
  GapSource,
  GuardDecisionRecord,
  NormalizedEvent,
  PriorContext,
  Redaction,
  SandboxRunRecord,
  SessionDetail,
  SessionListQuery,
  SessionListResponse,
  SessionRecord,
  SessionSnapshot,
  SessionGuard,
  SessionStatus,
  StillwatchMode,
  StoredEvent,
} from '@stillwatch/schema';
import * as analysis from './analysis';
import { Connection, copyDatabase as copyDb } from './connection';
import * as events from './events';
import * as guard from './guard';
import { insertEvents as ingest } from './ingest';
import * as maintenance from './maintenance';
import * as sandbox from './sandbox';
import * as sessions from './sessions';
import { installSqliteWarningFilter as installFilter } from './sqlite';

export { projectIdFor } from './chain';
export { InvalidCursorError } from './cursor';
export { MAX_EVENT_PAGE } from './events';
export { MAX_SESSION_PAGE } from './sessions';

/** Current database schema version (PRAGMA user_version). */
export const DB_SCHEMA_VERSION = 5;

export type InsertEventInput = {
  /** Already redacted and truncated. */
  event: NormalizedEvent;
  facts: EventFacts;
  redactions: Redaction[];
  /** Repository root for the event's cwd (resolved by the collector), or null. */
  projectRoot: string | null;
};

export type InsertResult = {
  inserted: number;
  /** Records whose sourceId was already stored (re-import after a crash). */
  duplicates: number;
  sessionIds: string[];
};

export type AnalysisMeta = {
  summary: string;
  /** Highest event seq included in this analysis; newer events keep the session pending. */
  analyzedThroughSeq: number;
  analysisVersion: number;
  status: SessionStatus;
  endReason: string | null;
};

export type ChainVerification = {
  sessionId: string;
  events: number;
  ok: boolean;
  firstBadSeq: number | null;
  reason: string | null;
};

export type StoreOptions = {
  /** Database file path. Parent directory must exist. */
  path: string;
  readonly?: boolean;
  now?: () => number;
};

export type Store = {
  readonly path: string;
  close(): void;

  // Ingest
  insertEvents(items: InsertEventInput[]): InsertResult;
  saveSnapshot(snapshot: SessionSnapshot): void;
  getSnapshot(sessionId: string, kind: 'start' | 'end'): SessionSnapshot | null;
  addGap(gap: CaptureGap): void;
  /** Gaps for a session (or global gaps when `sessionId` is null), oldest first. */
  getGaps(sessionId: string | null, options?: { excludeSource?: GapSource }): CaptureGap[];

  // Guard
  /** Stores one guard decision (already redacted). Idempotent by id. */
  addGuardDecision(record: GuardDecisionRecord): void;
  /**
   * Notes that the guard's endpoint was asked about a call: ids and time only,
   * nothing from the request. Idempotent.
   */
  addGuardCheck(sessionId: string, toolUseId: string, at: number): void;
  /** The tool use ids the guard's endpoint was asked about in the session. */
  getGuardChecks(sessionId: string): string[];
  /** Notes that these sessions ran in `mode`; the first time per session and mode is kept. */
  noteSessionModes(sessionIds: readonly string[], mode: StillwatchMode, at: number): void;
  /** The session's modes and guard decisions, each with its outcome worked out from the events. */
  getSessionGuard(sessionId: string): SessionGuard;

  // Sandbox
  /**
   * Stores sandbox runs (already redacted) and marks their sessions for
   * analysis. A run replaces the earlier run of the same item.
   */
  saveSandboxRuns(records: readonly SandboxRunRecord[]): void;
  /** The newest run of each item of the session, oldest first. */
  getSandboxRuns(sessionId: string): SandboxRunRecord[];

  // Analysis
  /** Replaces all derived rows for the session in one transaction (findings, file changes, artifacts, links where target = session, domains, MCP servers, analysis gaps, stats). */
  saveAnalysis(sessionId: string, result: AnalysisResult, meta: AnalysisMeta): void;
  setSessionStatus(
    sessionId: string,
    status: SessionStatus,
    endReason: string | null,
    endedAt: number | null,
  ): void;
  markForAnalysis(sessionId: string): void;
  /** Sessions with events newer than their last analysis, or analyzed by rules older than `ANALYSIS_VERSION`, with their highest seq. */
  pendingAnalysis(): { sessionId: string; maxSeq: number }[];
  getPriorContext(sessionId: string): PriorContext;

  // Queries
  getSession(id: string): SessionRecord | null;
  listSessions(query: SessionListQuery): SessionListResponse;
  getSessionDetail(id: string): SessionDetail | null;
  /** All events in display order (`orderTs`, then `seq`). */
  getSessionEvents(sessionId: string): StoredEvent[];
  /**
   * All events in display order, skipping rows that cannot be read instead of
   * throwing, with the number skipped. For readers that must not let one
   * damaged row hide a whole session.
   */
  readSessionEvents(sessionId: string): { events: StoredEvent[]; malformed: number };
  /**
   * Events stored after `afterSeq`, in insertion order, skipping and counting
   * rows that cannot be read. `maxSeq` is the highest seq read, or `afterSeq`.
   */
  readSessionEventsAfter(
    sessionId: string,
    afterSeq: number,
  ): { events: StoredEvent[]; malformed: number; maxSeq: number };
  /** Page of events in display order. The cursor is opaque. */
  listEvents(
    sessionId: string,
    options: { cursor: string | null; limit: number },
  ): { events: StoredEvent[]; nextCursor: string | null };
  getEvent(id: string): StoredEvent | null;
  /** Event id to the ids of findings that cite it, for one session. */
  findingIdsByEvent(sessionId: string): Record<string, string[]>;
  sessionsWithStatus(status: SessionStatus): SessionRecord[];
  lastEventAt(): number | null;

  // Maintenance
  deleteSession(id: string): boolean;
  /** Deletes sessions whose lastEventAt is before `cutoff`. Returns the count. */
  deleteSessionsBefore(cutoff: number): number;
  deleteAll(): void;
  verifyChain(sessionId?: string): ChainVerification[];
  counts(): { sessions: number; events: number; sizeBytes: number };
};

/**
 * Opens (creating and migrating when needed) the Stillwatch database.
 * With `readonly: true` the database must already exist at the current schema
 * version; no migration runs and every write fails.
 */
export function openStore(options: StoreOptions): Store {
  const now = options.now ?? Date.now;
  const conn = Connection.open({
    path: options.path,
    readonly: options.readonly ?? false,
    schemaVersion: DB_SCHEMA_VERSION,
    now,
  });
  return {
    path: options.path,
    close: () => {
      conn.close();
    },
    insertEvents: (items) => {
      const result = ingest(conn, items, now);
      conn.restrictFiles();
      return result;
    },
    saveSnapshot: (snapshot) => {
      maintenance.saveSnapshot(conn, snapshot);
    },
    getSnapshot: (sessionId, kind) => maintenance.getSnapshot(conn, sessionId, kind),
    addGap: (gap) => {
      maintenance.addGap(conn, gap);
    },
    getGaps: (sessionId, gapOptions) =>
      sessions.getGaps(conn, sessionId, gapOptions?.excludeSource ?? null),
    addGuardDecision: (record) => {
      guard.addGuardDecision(conn, record);
    },
    addGuardCheck: (sessionId, toolUseId, at) => {
      guard.addGuardCheck(conn, sessionId, toolUseId, at);
    },
    getGuardChecks: (sessionId) => guard.getGuardChecks(conn, sessionId),
    noteSessionModes: (sessionIds, mode, at) => {
      guard.noteSessionModes(conn, sessionIds, mode, at);
    },
    getSessionGuard: (sessionId) => guard.getSessionGuard(conn, sessionId),
    saveSandboxRuns: (records) => {
      sandbox.saveSandboxRuns(conn, records);
    },
    getSandboxRuns: (sessionId) => sandbox.getSandboxRuns(conn, sessionId),
    saveAnalysis: (sessionId, result, meta) => {
      analysis.saveAnalysis(conn, sessionId, result, meta, now);
    },
    setSessionStatus: (sessionId, status, endReason, endedAt) => {
      analysis.setSessionStatus(conn, sessionId, status, endReason, endedAt);
    },
    markForAnalysis: (sessionId) => {
      analysis.markForAnalysis(conn, sessionId);
    },
    pendingAnalysis: () => analysis.pendingAnalysis(conn),
    getPriorContext: (sessionId) => analysis.getPriorContext(conn, sessionId),
    getSession: (id) => sessions.getSession(conn, id),
    listSessions: (query) => sessions.listSessions(conn, query),
    getSessionDetail: (id) => sessions.getSessionDetail(conn, id),
    getSessionEvents: (sessionId) => events.getSessionEvents(conn, sessionId),
    readSessionEvents: (sessionId) => events.readSessionEvents(conn, sessionId),
    readSessionEventsAfter: (sessionId, afterSeq) =>
      events.readSessionEventsAfter(conn, sessionId, afterSeq),
    listEvents: (sessionId, listOptions) => events.listEvents(conn, sessionId, listOptions),
    getEvent: (id) => events.getEvent(conn, id),
    findingIdsByEvent: (sessionId) => analysis.findingIdsByEvent(conn, sessionId),
    sessionsWithStatus: (status) => sessions.sessionsWithStatus(conn, status),
    lastEventAt: () => maintenance.lastEventAt(conn),
    deleteSession: (id) => maintenance.deleteSession(conn, id),
    deleteSessionsBefore: (cutoff) => maintenance.deleteSessionsBefore(conn, cutoff),
    deleteAll: () => {
      maintenance.deleteAll(conn);
    },
    verifyChain: (sessionId) => maintenance.verifyChain(conn, sessionId),
    counts: () => maintenance.counts(conn),
  };
}

/**
 * Writes a consistent copy of the database at `source` to `target`, which
 * must not exist; the copy has mode 0600. The source is opened read-only and
 * never written, even when a collector is using it. The copy keeps the
 * source's schema version, so open it with `openStore` (not read-only) to
 * bring an older one up to date.
 */
export function copyDatabase(source: string, target: string): void {
  copyDb(source, target);
}

/**
 * Filters Node's ExperimentalWarning for node:sqlite (and only that warning).
 * Idempotent. Call before the first `openStore`.
 */
export function installSqliteWarningFilter(): void {
  installFilter();
}
