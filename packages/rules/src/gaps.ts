/** Capture gaps found by analysis. They are shown in reports, never hidden. */
import { isGuardedTool, modeAt, type CaptureGap, type StillwatchMode } from '@stillwatch/schema';
import type { RuleContext, ToolCallGroup } from './context';
import { stableId } from './ids';

const WRITE_OPS = new Set(['write', 'delete', 'chmod']);
const MAX_ERRORS_LISTED = 3;

export function buildGaps(ctx: RuleContext): CaptureGap[] {
  const { input, sessionId } = ctx;
  const out: CaptureGap[] = [];
  const gap = (
    key: string,
    fields: Pick<CaptureGap, 'source' | 'severity' | 'reason'> & { startedAt?: number | null },
  ): void => {
    out.push({
      id: stableId(sessionId, 'gap', key),
      sessionId,
      source: fields.source,
      severity: fields.severity,
      startedAt: fields.startedAt ?? null,
      endedAt: null,
      reason: fields.reason,
      createdAt: input.now,
    });
  };
  const writes = ctx.accesses.some((a) => a.effective && WRITE_OPS.has(a.access.op));
  if (input.session.projectRoot !== null && input.start === null && writes) {
    gap('no_start_snapshot', {
      source: 'snapshot',
      severity: 'critical',
      startedAt: input.session.startedAt,
      reason:
        'No start snapshot was taken for this repository session, so changes that no recorded tool call explains cannot be detected.',
    });
  }
  if (input.start?.late === true) {
    gap('late_start_snapshot', {
      source: 'snapshot',
      severity: 'warning',
      startedAt: input.session.startedAt,
      reason:
        'The start snapshot was taken late, so changes made before it are part of the baseline and not shown.',
    });
  }
  if (input.status === 'finished' && input.end?.kind !== 'end') {
    gap('no_end_snapshot', {
      source: 'snapshot',
      severity: 'warning',
      reason:
        'The session finished without an end snapshot, so the final state of files was not compared.',
    });
  }
  const orphans = ctx.calls.filter(
    (g) => g.pre === null && (g.post !== null || g.failure !== null),
  );
  if (orphans.length > 0) {
    gap('tool_results_without_call', {
      source: 'hooks',
      severity: 'warning',
      startedAt: orphans[0]?.first.ts ?? null,
      reason: `${orphans.length} tool result${orphans.length === 1 ? ' has' : 's have'} no recorded tool call, so some hook events were missed.`,
    });
  }
  const unchecked = uncheckedGuardCalls(ctx);
  if (unchecked.calls.length > 0) {
    const n = unchecked.calls.length;
    const modes = unchecked.modes.map((m) => `${m} mode`).join(' or ');
    gap('unchecked_guard_calls', {
      source: 'collector',
      severity: 'warning',
      startedAt: unchecked.calls[0]?.first.ts ?? null,
      reason: `${String(n)} tool call${n === 1 ? '' : 's'} in ${modes} went ahead without the guard's check: the collector was not answering, or this session had not loaded the guard's hook.`,
    });
  }
  const errors = input.diff?.errors ?? [];
  if (errors.length > 0) {
    const listed = errors.slice(0, MAX_ERRORS_LISTED).join('; ');
    gap('diff_errors', {
      source: 'snapshot',
      severity: 'info',
      reason: `Comparing snapshots reported ${errors.length} error${errors.length === 1 ? '' : 's'}: ${listed}${errors.length > MAX_ERRORS_LISTED ? '; ...' : ''}`,
    });
  }
  return out;
}

/**
 * Calls that Claude Code should have sent to the guard and that ran, but that
 * the guard's endpoint never saw: made in `guard` or `strict` mode, by a tool
 * the guard's hook matches, with no check and no decision recorded. The mode
 * is the one in force when the call was made, from the config's history; a
 * call made before the history begins is not judged.
 */
function uncheckedGuardCalls(ctx: RuleContext): {
  calls: ToolCallGroup[];
  modes: StillwatchMode[];
} {
  const { input } = ctx;
  if (!input.modeHistory.some((c) => c.mode !== 'watch')) return { calls: [], modes: [] };
  const checked = new Set(input.guardChecks);
  for (const d of input.guardDecisions) if (d.toolUseId !== null) checked.add(d.toolUseId);
  const calls: ToolCallGroup[] = [];
  const modes: StillwatchMode[] = [];
  for (const call of ctx.calls) {
    const useId = call.pre?.tool?.useId ?? null;
    if (call.pre === null || useId === null || !ran(call)) continue;
    if (!isGuardedTool(call.tool.name) || checked.has(useId)) continue;
    const mode = modeAt(input.modeHistory, call.pre.ts);
    if (mode === null || mode === 'watch') continue;
    calls.push(call);
    if (!modes.includes(mode)) modes.push(mode);
  }
  return { calls, modes };
}

/** The call ran: it has a result, or a failure that was not the user stopping it. */
function ran(call: ToolCallGroup): boolean {
  if (call.post !== null) return true;
  return call.failure !== null && call.failure.tool?.isInterrupt !== true;
}
