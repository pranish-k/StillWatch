/**
 * The guard's section of a session report: the modes the session ran in and
 * what the guard asked or refused, with what happened next.
 */
import {
  GUARD_OUTCOME_LABEL,
  guardDecisionLine,
  guardOutcomeNote,
  guardReasonText,
  guardSummary,
  type ReportGuard,
  type SessionGuard,
} from '@stillwatch/schema';
import { clip, cleanLine, multiLine } from './text';

const REASON_MAX = 1_000;
const TOOL_MAX = 200;

/** The report's guard section, or `null` for a session recorded before modes existed. */
export function buildGuardSection(guard: SessionGuard): ReportGuard | null {
  const summary = guardSummary(guard);
  if (summary === null) return null;
  return {
    modes: [...guard.modes],
    summary,
    decisions: guard.decisions.map((d) => {
      const toolName = d.toolName === null ? null : cleanLine(d.toolName, TOOL_MAX) || null;
      return {
        id: d.id,
        eventId: d.eventId,
        toolName,
        rule: d.rule,
        decision: d.decision,
        label: guardDecisionLine(d.decision, toolName),
        reason: clip(multiLine(guardReasonText(d.reason)), REASON_MAX),
        outcome: d.outcome,
        outcomeLabel: GUARD_OUTCOME_LABEL[d.outcome],
        outcomeNote: guardOutcomeNote(d.outcome),
        at: d.at,
      };
    }),
  };
}
