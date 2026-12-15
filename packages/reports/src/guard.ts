/**
 * The guard's section of a session report: the modes the session ran in and
 * what the guard asked or refused, with what happened next.
 */
import {
  GUARD_DECISION_LABEL,
  GUARD_OUTCOME_LABEL,
  type ReportGuard,
  type SessionGuard,
  type StillwatchMode,
} from '@stillwatch/schema';
import { countOf, joinList } from './format';
import { clip, cleanLine, multiLine } from './text';

const REASON_MAX = 1_000;
const TOOL_MAX = 200;

function modeSentence(modes: readonly StillwatchMode[]): string {
  const guarded = modes.filter((m) => m !== 'watch');
  if (guarded.length === 0) return 'Stillwatch only watched this session: the guard was off.';
  const names = joinList(guarded.map((m) => `${m} mode`));
  const watched = modes.includes('watch') ? ', and in watch mode for part of it' : '';
  return `Stillwatch ran this session in ${names}${watched}.`;
}

/** The report's guard section, or `null` for a session recorded before modes existed. */
export function buildGuardSection(guard: SessionGuard): ReportGuard | null {
  if (guard.modes.length === 0 && guard.decisions.length === 0) return null;
  const asked = guard.decisions.filter((d) => d.decision === 'ask').length;
  const refused = guard.decisions.length - asked;
  const parts: string[] = [];
  if (asked > 0) parts.push(`asked before ${countOf(asked, 'call')}`);
  if (refused > 0) parts.push(`refused ${countOf(refused, 'call')}`);
  const guarded = guard.modes.some((m) => m !== 'watch') || guard.decisions.length > 0;
  const action =
    parts.length > 0
      ? ` The guard ${parts.join(' and ')}.`
      : guarded
        ? ' The guard did not need to ask about any call.'
        : '';
  return {
    modes: [...guard.modes],
    summary: `${modeSentence(guard.modes.length > 0 ? guard.modes : ['guard'])}${action}`,
    decisions: guard.decisions.map((d) => ({
      id: d.id,
      eventId: d.eventId,
      toolName: d.toolName === null ? null : cleanLine(d.toolName, TOOL_MAX) || null,
      rule: d.rule,
      decision: d.decision,
      label: GUARD_DECISION_LABEL[d.decision],
      reason: clip(multiLine(d.reason), REASON_MAX),
      outcome: d.outcome,
      outcomeLabel: GUARD_OUTCOME_LABEL[d.outcome],
      at: d.at,
    })),
  };
}
