/** Plain-text output of a guard replay. */
import { terminalSafe } from '../scorecard';
import type { GuardModeTally, GuardReplayReport } from './replay';

const per100 = (t: GuardModeTally): string =>
  t.promptsPer100 === null ? '-' : t.promptsPer100.toFixed(2);

export function renderGuardReplayText(report: GuardReplayReport): string {
  const lines: string[] = ['Stillwatch guard replay', ''];
  lines.push(
    `Tool calls ${report.toolCalls.toLocaleString('en-US')} in ${report.sessionsWithCalls} of ${report.sessions} sessions`,
  );
  if (report.malformedEvents > 0) {
    lines.push(`Skipped ${report.malformedEvents} stored events that could not be read`);
  }
  if (report.refreshedFacts > 0) {
    lines.push(
      `Extracted facts again for ${report.refreshedFacts.toLocaleString('en-US')} events stored by an older version`,
    );
  }
  lines.push('');
  const width = Math.max(...report.modes.flatMap((m) => m.byRule.map((r) => r.rule.length)), 4);
  for (const t of report.modes) {
    lines.push(
      `${t.mode} mode: ${t.prompts} prompts (${t.asks} ask, ${t.denies} deny), ${per100(t)} per 100 tool calls`,
    );
    for (const r of t.byRule) {
      lines.push(
        `  ${r.rule.padEnd(width)}  ${String(r.asks).padStart(5)} ask  ${String(r.denies).padStart(5)} deny`,
      );
    }
    lines.push('');
  }
  if (report.prompts.length > 0) {
    lines.push('Prompts, oldest first (reasons quote redacted session data)');
    for (const p of report.prompts) {
      const when = new Date(p.ts).toISOString().slice(0, 16).replace('T', ' ');
      const decisions = `ask mode: ${p.decisions.ask ?? '-'}, strict: ${p.decisions.strict ?? '-'}`;
      lines.push(
        `  ${when}  ${terminalSafe(p.sessionId).slice(0, 8)}  ${terminalSafe(p.tool)}  ${p.rule}  (${decisions}; permission mode ${terminalSafe(p.permissionMode ?? 'unknown')})`,
      );
      for (const line of p.reason.split('\n')) lines.push(`      ${terminalSafe(line)}`);
    }
    lines.push('');
  }
  lines.push(`Replayed in ${(report.durationMs / 1000).toFixed(1)} s`);
  return `${lines.join('\n')}\n`;
}
