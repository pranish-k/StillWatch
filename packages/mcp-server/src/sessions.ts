/**
 * Read-only access to recorded sessions, limited to the scope the user chose
 * when starting the server. A session outside the scope looks the same as one
 * that does not exist, and no tool argument can widen the scope.
 */
import type { RiskLevel, SessionDetail, SessionStatus, SessionSummary } from '@stillwatch/schema';
import type { Store } from '@stillwatch/storage';

/** One project, or every recorded session. */
export type Scope = { kind: 'project'; projectId: string; label: string } | { kind: 'all' };

export type SessionFilter = {
  risk: RiskLevel[] | null;
  status: SessionStatus[] | null;
  text: string | null;
  sort: 'review' | 'recent';
  limit: number;
};

/** A problem the caller can fix or tell the user about. Shown to the model as a tool error. */
export class ToolFailure extends Error {
  override name = 'ToolFailure';
}

const PAGE = 200;
/** Shortest session id prefix accepted; `stillwatch sessions` prints eight characters. */
export const MIN_ID_PREFIX = 6;

export class Sessions {
  private readonly store: Store;
  private readonly projectId: string | null;

  constructor(store: Store, scope: Scope) {
    this.store = store;
    this.projectId = scope.kind === 'all' ? null : scope.projectId;
  }

  list(filter: SessionFilter): { sessions: SessionSummary[]; total: number } {
    const { sessions, total } = this.store.listSessions({
      risk: filter.risk,
      status: filter.status,
      q: filter.text,
      projectId: this.projectId,
      sort: filter.sort,
      limit: filter.limit,
      cursor: null,
    });
    return { sessions, total };
  }

  /** The newest `count` sessions with their full records. */
  recent(count: number): SessionDetail[] {
    const { sessions } = this.list({
      risk: null,
      status: null,
      text: null,
      sort: 'recent',
      limit: count,
    });
    return sessions.flatMap((s) => this.store.getSessionDetail(s.id) ?? []);
  }

  /** Finds a session by id, by unique id prefix, or `latest` for the newest one that has ended. */
  find(ref: string): SessionDetail {
    const id = ref === 'latest' ? this.latest() : this.match(ref);
    const detail = id === null ? null : this.store.getSessionDetail(id);
    if (detail === null) {
      throw new ToolFailure(
        ref === 'latest'
          ? 'No session has ended yet in the sessions this server can read.'
          : 'No such session among the sessions this server can read. Call list_sessions for valid ids.',
      );
    }
    return detail;
  }

  /** True when the session exists and this server may read it. */
  has(id: string): boolean {
    const session = this.store.getSession(id);
    return session !== null && this.inScope(session.projectId);
  }

  /** The stored event, when it belongs to `sessionId`. */
  event(sessionId: string, eventId: string): ReturnType<Store['getEvent']> {
    const event = this.store.getEvent(eventId);
    return event?.sessionId === sessionId ? event : null;
  }

  /** The session asking is usually still active, and `latest` should not mean itself. */
  private latest(): string | null {
    const { sessions } = this.list({
      risk: null,
      status: ['finished', 'interrupted'],
      text: null,
      sort: 'recent',
      limit: 1,
    });
    return sessions[0]?.id ?? null;
  }

  private match(ref: string): string | null {
    const exact = this.store.getSession(ref);
    if (exact !== null) return this.inScope(exact.projectId) ? exact.id : null;
    if (ref.length < MIN_ID_PREFIX) return null;
    const matches: string[] = [];
    let cursor: string | null = null;
    do {
      const page = this.store.listSessions({
        risk: null,
        status: null,
        q: null,
        projectId: this.projectId,
        sort: 'recent',
        limit: PAGE,
        cursor,
      });
      for (const s of page.sessions) if (s.id.startsWith(ref)) matches.push(s.id);
      cursor = page.nextCursor;
    } while (cursor !== null && matches.length < 2);
    if (matches.length > 1) {
      throw new ToolFailure('Several sessions start with that id. Use more characters of it.');
    }
    return matches[0] ?? null;
  }

  private inScope(projectId: string | null): boolean {
    return this.projectId === null || projectId === this.projectId;
  }
}
