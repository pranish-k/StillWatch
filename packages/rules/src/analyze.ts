/** The analysis orchestrator: context, rules, findings, and every derived output. */
import {
  RULE_IDS,
  type AnalysisInput,
  type AnalysisResult,
  type EventKind,
  type GapSource,
  type SensitiveAccess,
} from '@stillwatch/schema';
import { buildContext, type Classify, type RuleContext } from './context';
import { finalizeFindings, type FindingDraft } from './findings';
import { buildGaps } from './gaps';
import { buildLinks, noteLoads } from './links';
import { riskOf } from './risk';
import { RULE_FUNCTIONS } from './rules';
import { buildStats } from './stats';
import { buildUnfinished } from './unfinished';

function sensitiveAccess(ctx: RuleContext): SensitiveAccess[] {
  const out: SensitiveAccess[] = [];
  for (const a of ctx.accesses) {
    if (!a.effective || !a.classification.classes.includes('secret')) continue;
    const op = a.access.op;
    out.push({
      path: a.access.path,
      op: op === 'delete' ? 'delete' : op === 'write' || op === 'chmod' ? 'write' : 'read',
      eventId: a.event.id,
      ts: a.event.ts,
      classes: a.classification.classes,
    });
  }
  return out;
}

const ACTIVITY: ReadonlySet<EventKind> = new Set<EventKind>([
  'prompt.submit',
  'prompt.expand',
  'tool.pre',
  'tool.post',
  'tool.failure',
  'tool.batch',
  'permission.request',
  'permission.denied',
  'subagent.start',
  'subagent.stop',
]);

/** Gaps that mean events of the session itself may be missing. */
const CAPTURE_GAPS: ReadonlySet<GapSource> = new Set<GapSource>([
  'hooks',
  'spool',
  'transcript',
  'collector',
]);

/**
 * True for a session that recorded no prompt, tool call, or subagent, with no
 * sign that capture was incomplete. Such a session cannot have caused what the
 * snapshots saw.
 */
function isIdle(ctx: RuleContext): boolean {
  if (ctx.events.some((e) => ACTIVITY.has(e.kind))) return false;
  return !ctx.input.gaps.some((g) => CAPTURE_GAPS.has(g.source) && g.severity !== 'info');
}

/** In an idle session a finding with no event of its own behind it is kept, at low. */
function idleDraft(draft: FindingDraft): FindingDraft {
  if (draft.eventIds.length > 0 || draft.severity === 'low') return draft;
  // What an item does when it runs is the same, whoever left it there.
  if (draft.sandboxRunIds !== undefined) return draft;
  return {
    ...draft,
    severity: 'low',
    reason: `${draft.reason} This session recorded no prompt and no tool call, so it is unlikely to have made the change; severity lowered to low.`,
  };
}

/** Runs every rule over a context built with `classify`. */
export function analyzeWith(input: AnalysisInput, classify: Classify): AnalysisResult {
  const ctx = buildContext(input, classify);
  const all = RULE_IDS.flatMap((id) => RULE_FUNCTIONS[id](ctx));
  const drafts = isIdle(ctx) ? all.map(idleDraft) : all;
  const findings = finalizeFindings(ctx, drafts);
  const gaps = buildGaps(ctx);
  const { risk, reasons } = riskOf(findings, [...input.gaps, ...gaps]);
  return {
    findings,
    fileChanges: ctx.fileChanges,
    artifacts: ctx.artifacts,
    links: buildLinks(ctx, noteLoads(ctx)),
    domains: ctx.domains,
    mcpServers: ctx.mcpServers,
    gaps,
    unfinished: buildUnfinished(ctx),
    sensitiveAccess: sensitiveAccess(ctx),
    stats: buildStats(ctx),
    risk,
    riskReasons: reasons,
    lastAssistantMessage: ctx.lastTurnStop?.data.lastMessage ?? null,
  };
}
