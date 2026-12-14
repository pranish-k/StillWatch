/**
 * The tools. All of them only read, each has one job, and their input is
 * checked against the schema they advertise. Results carry structured data
 * and the same data as JSON text; the report is Markdown.
 */
import { buildSessionReport, describeEvent, renderMarkdownReport } from '@stillwatch/reports';
import { RULES } from '@stillwatch/rules';
import {
  ARTIFACT_KINDS,
  displayPath,
  RULE_IDS,
  RISK_LEVELS,
  SEVERITIES,
  severityRank,
  type Finding,
  type JsonObject,
  type JsonValue,
  type RiskLevel,
  type SessionDetail,
  type SessionRecord,
  type SessionStatus,
  type Severity,
} from '@stillwatch/schema';
import { NOTICE, safeOrNull, safeStrings, safeText } from './safe-text';
import { nullable, objectOf, type ObjectSchema, type Schema } from './schema';
import { ToolFailure, type Sessions } from './sessions';

export type ToolContext = {
  sessions: Sessions;
  /** What the server may read, for results: "project ~/code/app" or "all projects". */
  scopeLabel: string;
  home: string;
  now: number;
};

export type ToolOutput = { text: string } | { data: JsonObject };

export type Tool = {
  name: string;
  title: string;
  description: string;
  input: ObjectSchema;
  /** Shape of `data`; null for a tool that returns text. */
  output: ObjectSchema | null;
  run(args: JsonObject, ctx: ToolContext): ToolOutput;
};

const SESSION_STATUSES: readonly SessionStatus[] = ['active', 'finished', 'interrupted'];
const MAX_EVIDENCE = 25;
const MAX_PATHS = 10;
const MAX_REASONS = 5;
const MAX_TOOLS_LISTED = 30;

const str: Schema = { type: 'string' };
const int: Schema = { type: 'integer' };
const time: Schema = { type: 'string', description: 'ISO 8601, UTC' };
const listOf = (items: Schema): Schema => ({ type: 'array', items });

function input(properties: Record<string, Schema>, required: string[] = []): ObjectSchema {
  return { type: 'object', properties, required, additionalProperties: false };
}

const sessionRef: Schema = {
  type: 'string',
  description:
    'Session id from list_sessions, a unique start of one, or "latest" for the newest session that has ended.',
  minLength: 1,
  maxLength: 200,
};

function countOf(description: string, fallback: number, maximum: number): Schema {
  return {
    type: 'integer',
    description: `${description} Default ${fallback}.`,
    minimum: 1,
    maximum,
    default: fallback,
  };
}

// Arguments are validated before a tool runs, so these only narrow types.
function numberArg(args: JsonObject, name: string, fallback: number): number {
  const value = args[name];
  return typeof value === 'number' ? value : fallback;
}

function stringArg(args: JsonObject, name: string): string | null {
  const value = args[name];
  return typeof value === 'string' ? value : null;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const isoOrNull = (ms: number | null): string | null => (ms === null ? null : iso(ms));

/** A path relative to its project or home. An artifact can also be a command, shown as it is. */
function shownPath(path: string, session: SessionRecord, ctx: ToolContext): string {
  return safeText(path.startsWith('/') ? displayPath(path, session.projectRoot, ctx.home) : path);
}

function envelope(ctx: ToolContext, data: JsonObject): ToolOutput {
  return { data: { notice: NOTICE, scope: safeText(ctx.scopeLabel), ...data } };
}

/** Output schema of every structured tool: the notice, the scope, and its own fields. */
function output(properties: Record<string, Schema>): ObjectSchema {
  return objectOf({ notice: str, scope: str, ...properties });
}

function findingView(finding: Finding, session: SessionRecord, ctx: ToolContext): JsonObject {
  return {
    findingId: finding.id,
    sessionId: session.id,
    rule: finding.ruleId,
    severity: finding.severity,
    title: safeText(finding.title),
    reason: safeText(finding.reason),
    requestedByUser: finding.requested,
    at: iso(finding.ts),
    paths: finding.evidence.paths.slice(0, MAX_PATHS).map((p) => shownPath(p, session, ctx)),
  };
}

const findingSchema = objectOf({
  findingId: str,
  sessionId: str,
  rule: { type: 'string', enum: RULE_IDS },
  severity: { type: 'string', enum: SEVERITIES },
  title: str,
  reason: str,
  requestedByUser: nullable({ type: 'boolean' }),
  at: time,
  paths: listOf(str),
});

const listSessions: Tool = {
  name: 'list_sessions',
  title: 'List recorded agent sessions',
  description:
    'Lists coding agent sessions that Stillwatch recorded on this computer, with risk level, status, and counts. Start here to find a session id. The session you are in is usually the newest active one.',
  input: input({
    risk: {
      type: 'string',
      enum: RISK_LEVELS,
      description:
        'Only sessions at this risk level. "unknown" means that important data is missing.',
    },
    status: { type: 'string', enum: SESSION_STATUSES, description: 'Only sessions in this state.' },
    search: {
      type: 'string',
      description: 'Text to find in the title, summary, or project name.',
      minLength: 1,
      maxLength: 200,
    },
    order: {
      type: 'string',
      enum: ['recent', 'riskiest'],
      description: 'Newest first (default) or highest risk first.',
    },
    limit: countOf('Sessions to return.', 10, 50),
  }),
  output: output({
    total: { type: 'integer', description: 'Sessions that match, including those not returned.' },
    sessions: listOf(
      objectOf({
        sessionId: str,
        title: nullable(str),
        project: nullable(str),
        status: { type: 'string', enum: SESSION_STATUSES },
        risk: { type: 'string', enum: RISK_LEVELS },
        riskReasons: listOf(str),
        startedAt: time,
        endedAt: nullable(time),
        events: int,
        findings: int,
        filesChanged: int,
      }),
    ),
  }),
  run(args, ctx) {
    const risk = stringArg(args, 'risk') as RiskLevel | null;
    const status = stringArg(args, 'status') as SessionStatus | null;
    const { sessions, total } = ctx.sessions.list({
      risk: risk === null ? null : [risk],
      status: status === null ? null : [status],
      text: stringArg(args, 'search'),
      sort: args.order === 'riskiest' ? 'review' : 'recent',
      limit: numberArg(args, 'limit', 10),
    });
    return envelope(ctx, {
      total,
      sessions: sessions.map((s) => ({
        sessionId: s.id,
        title: safeOrNull(s.title),
        project: safeOrNull(s.projectName),
        status: s.status,
        risk: s.risk,
        riskReasons: s.riskReasons.slice(0, MAX_REASONS).map(safeText),
        startedAt: iso(s.startedAt),
        endedAt: isoOrNull(s.endedAt),
        events: s.eventCount,
        findings: s.findingCount,
        filesChanged: s.fileChangeCount,
      })),
    });
  },
};

const getSessionReport: Tool = {
  name: 'get_session_report',
  title: 'Get a session report',
  description:
    'Returns the full Markdown report for one session: what the agent did, why anything was flagged, files changed, domains, MCP servers, and what remains afterwards. Built from recorded evidence by fixed rules, not from what the agent said about itself.',
  input: input({ sessionId: sessionRef }, ['sessionId']),
  output: null,
  run(args, ctx) {
    const detail = ctx.sessions.find(stringArg(args, 'sessionId') ?? '');
    return { text: reportMarkdown(detail, ctx) };
  },
};

/** The session report as safe Markdown. */
export function reportMarkdown(detail: SessionDetail, ctx: ToolContext): string {
  const report = buildSessionReport(detail, { now: ctx.now, home: ctx.home });
  const safe = safeStrings({
    ...report,
    // The agent describing itself is not evidence, and it is the easiest text to steer.
    agentReported: null,
    related: report.related.filter((r) => ctx.sessions.has(r.sessionId)),
  });
  return `> ${NOTICE}\n\n${renderMarkdownReport(safe)}`;
}

const listFindings: Tool = {
  name: 'list_findings',
  title: 'List flagged actions',
  description:
    'Lists what Stillwatch flagged in the newest sessions, most severe first: secret access, persistence such as git hooks and startup files, destructive commands, agent configuration changes, new domains, and more.',
  input: input({
    minSeverity: {
      type: 'string',
      enum: SEVERITIES,
      description: 'Leave out findings below this severity. Default "low", which returns all.',
    },
    rule: { type: 'string', enum: RULE_IDS, description: 'Only findings of this rule.' },
    sessions: countOf('How many of the newest sessions to look at.', 20, 100),
    limit: countOf('Findings to return.', 25, 100),
  }),
  output: output({
    sessionsChecked: int,
    total: { type: 'integer', description: 'Findings that match, including those not returned.' },
    findings: listOf(findingSchema),
  }),
  run(args, ctx) {
    const atLeast = severityRank((stringArg(args, 'minSeverity') ?? 'low') as Severity);
    const rule = stringArg(args, 'rule');
    const details = ctx.sessions.recent(numberArg(args, 'sessions', 20));
    const found = details
      .flatMap((d) => d.findings.map((finding) => ({ finding, session: d.session })))
      .filter(
        ({ finding }) =>
          severityRank(finding.severity) >= atLeast && (rule === null || finding.ruleId === rule),
      )
      .sort(
        (a, b) =>
          severityRank(b.finding.severity) - severityRank(a.finding.severity) ||
          b.finding.ts - a.finding.ts ||
          (a.finding.id < b.finding.id ? -1 : 1),
      );
    return envelope(ctx, {
      sessionsChecked: details.length,
      total: found.length,
      findings: found
        .slice(0, numberArg(args, 'limit', 25))
        .map(({ finding, session }) => findingView(finding, session, ctx)),
    });
  },
};

const explainFinding: Tool = {
  name: 'explain_finding',
  title: 'Explain a finding',
  description:
    'Explains one finding: what the rule checks, why it fired, and the recorded events behind it in order. Use the ids from list_findings.',
  input: input(
    {
      sessionId: sessionRef,
      findingId: {
        type: 'string',
        description: 'The findingId from list_findings.',
        minLength: 1,
        maxLength: 200,
      },
    },
    ['sessionId', 'findingId'],
  ),
  output: output({
    rule: objectOf({ id: str, title: str, description: str, category: str }),
    finding: findingSchema,
    note: nullable(str),
    evidence: listOf(
      objectOf({ eventId: str, at: time, kind: str, tool: nullable(str), what: str }),
    ),
    evidenceTotal: int,
  }),
  run(args, ctx) {
    const { session, findings } = ctx.sessions.find(stringArg(args, 'sessionId') ?? '');
    const finding = findings.find((f) => f.id === args.findingId);
    if (finding === undefined) {
      throw new ToolFailure('That session has no such finding. Call list_findings for valid ids.');
    }
    const rule = RULES.find((r) => r.id === finding.ruleId);
    const events = finding.evidence.eventIds
      .slice(0, MAX_EVIDENCE)
      .flatMap((id) => ctx.sessions.event(session.id, id) ?? []);
    return envelope(ctx, {
      rule: {
        id: finding.ruleId,
        title: rule?.title ?? finding.ruleId,
        description: rule?.description ?? '',
        category: rule?.category ?? '',
      },
      finding: findingView(finding, session, ctx),
      note: finding.evidence.note,
      evidence: events.map((e) => ({
        eventId: e.id,
        at: iso(e.ts),
        kind: e.kind,
        tool: e.tool === null ? null : safeText(e.tool.name),
        what: safeText(describeEvent(e, { base: session.projectRoot, home: ctx.home })),
      })),
      evidenceTotal: finding.evidence.eventIds.length,
    });
  },
};

const listRemaining: Tool = {
  name: 'list_remaining_artifacts',
  title: 'List what agents left behind',
  description:
    'Lists things recent sessions created or changed that can run or be read again later: git hooks, CI workflows, startup files, scheduled tasks, agent configuration, memory notes, and background processes. This is the state when each session was recorded; it does not check the disk now.',
  input: input({
    kind: { type: 'string', enum: ARTIFACT_KINDS, description: 'Only this kind.' },
    sessions: countOf('How many of the newest sessions to look at.', 50, 100),
    limit: countOf('Items to return.', 50, 200),
  }),
  output: output({
    sessionsChecked: int,
    total: { type: 'integer', description: 'Items that match, including those not returned.' },
    artifacts: listOf(
      objectOf({
        kind: { type: 'string', enum: ARTIFACT_KINDS },
        path: str,
        change: str,
        detail: nullable(str),
        lastChangedBySession: str,
        sessionStartedAt: time,
      }),
    ),
  }),
  run(args, ctx) {
    const kind = stringArg(args, 'kind');
    const details = ctx.sessions.recent(numberArg(args, 'sessions', 50));
    const latest = new Map<string, JsonObject | null>();
    for (const { session, artifacts } of details) {
      for (const a of artifacts) {
        if (kind !== null && a.kind !== kind) continue;
        const key = `${a.kind}\n${a.path}`;
        // Sessions come newest first, so the first record of a path is its latest state.
        if (latest.has(key)) continue;
        latest.set(
          key,
          a.change === 'deleted'
            ? null
            : {
                kind: a.kind,
                path: shownPath(a.path, session, ctx),
                change: a.change,
                detail: safeOrNull(a.detail),
                lastChangedBySession: session.id,
                sessionStartedAt: iso(session.startedAt),
              },
        );
      }
    }
    const left = [...latest.values()].filter((a) => a !== null);
    return envelope(ctx, {
      sessionsChecked: details.length,
      total: left.length,
      artifacts: left.slice(0, numberArg(args, 'limit', 50)),
    });
  },
};

const listMcpServers: Tool = {
  name: 'list_mcp_servers',
  title: 'List MCP servers agents used',
  description:
    'Lists the MCP servers that recent sessions called, with their tools, call counts, and failures. It covers servers that were used, not every server that is configured.',
  input: input({ sessions: countOf('How many of the newest sessions to look at.', 50, 100) }),
  output: output({
    sessionsChecked: int,
    servers: listOf(
      objectOf({
        name: str,
        sessions: int,
        calls: int,
        failures: int,
        tools: listOf(objectOf({ name: str, calls: int })),
        firstSeen: time,
        lastSeen: time,
      }),
    ),
  }),
  run(args, ctx) {
    const details = ctx.sessions.recent(numberArg(args, 'sessions', 50));
    type Entry = {
      sessions: number;
      calls: number;
      failures: number;
      tools: Map<string, number>;
      firstSeen: number;
      lastSeen: number;
    };
    const servers = new Map<string, Entry>();
    for (const { session, mcpServers } of details) {
      for (const used of mcpServers) {
        const entry: Entry = servers.get(used.name) ?? {
          sessions: 0,
          calls: 0,
          failures: 0,
          tools: new Map(),
          firstSeen: session.startedAt,
          lastSeen: session.startedAt,
        };
        servers.set(used.name, entry);
        entry.sessions += 1;
        entry.calls += used.calls;
        entry.failures += used.failures;
        entry.firstSeen = Math.min(entry.firstSeen, session.startedAt);
        entry.lastSeen = Math.max(entry.lastSeen, session.startedAt);
        for (const t of used.tools)
          entry.tools.set(t.name, (entry.tools.get(t.name) ?? 0) + t.calls);
      }
    }
    const byUse = [...servers].sort(
      ([a, x], [b, y]) => y.calls - x.calls || (a < b ? -1 : a > b ? 1 : 0),
    );
    return envelope(ctx, {
      sessionsChecked: details.length,
      servers: byUse.map(([name, s]): JsonValue => ({
        name: safeText(name),
        sessions: s.sessions,
        calls: s.calls,
        failures: s.failures,
        tools: [...s.tools]
          .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
          .slice(0, MAX_TOOLS_LISTED)
          .map(([tool, calls]) => ({ name: safeText(tool), calls })),
        firstSeen: iso(s.firstSeen),
        lastSeen: iso(s.lastSeen),
      })),
    });
  },
};

/** In the order `tools/list` returns them, which never changes while the server runs. */
export const TOOLS: readonly Tool[] = [
  listSessions,
  getSessionReport,
  listFindings,
  explainFinding,
  listRemaining,
  listMcpServers,
];
