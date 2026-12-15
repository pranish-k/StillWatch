/** Sandbox runs, stored with the session that left the item behind (ADR-041). */
import type { SandboxRunRecord } from '@stillwatch/schema';
import type { Connection } from './connection';
import { json } from './rows';

/**
 * Stores runs (already redacted), each in place of an earlier run of the same
 * item, and marks their sessions for analysis. Throws for an unknown session.
 */
export function saveSandboxRuns(conn: Connection, records: readonly SandboxRunRecord[]): void {
  conn.tx(() => {
    for (const record of records) {
      if (conn.get('SELECT 1 AS x FROM sessions WHERE id = ?', record.sessionId) === null) {
        throw new Error(
          `storage: cannot save a sandbox run for unknown session ${record.sessionId}`,
        );
      }
      conn.run(
        'DELETE FROM sandbox_runs WHERE session_id = ? AND item_key = ?',
        record.sessionId,
        record.itemKey,
      );
      conn.run(
        'INSERT INTO sandbox_runs (id, session_id, item_key, at, record) VALUES (?, ?, ?, ?, ?)',
        record.id,
        record.sessionId,
        record.itemKey,
        record.result.startedAt,
        JSON.stringify(record),
      );
      conn.run('UPDATE sessions SET analyzed_through_seq = 0 WHERE id = ?', record.sessionId);
    }
  });
}

/** The newest run of each item of the session, oldest first. */
export function getSandboxRuns(conn: Connection, sessionId: string): SandboxRunRecord[] {
  return conn
    .all('SELECT record FROM sandbox_runs WHERE session_id = ? ORDER BY at, id', sessionId)
    .map((row) => json<SandboxRunRecord>(row, 'record'));
}
