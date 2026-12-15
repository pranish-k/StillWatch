/**
 * The contract between the collector and `@stillwatch/guard`
 * (docs/planning/guard-and-sandbox-plan.md, Part 1).
 *
 * `decide(input: GuardInput): GuardDecision | null` is pure: the collector
 * redacts the pending tool call, extracts its facts exactly as at import, and
 * passes them in with the session so far. The guard only ever asks or denies;
 * it never approves, so it can make the agent stricter but never looser.
 */
import type { NormalizedEvent } from './events';
import type { EventFacts } from './facts';
import { parseMcpToolName } from './mcp';

/**
 * `ask`: every guarded call asks the user, including the ones `strict` denies.
 * `strict`: tampering with Stillwatch and sending a secret are refused, the rest ask.
 * In either mode, a call whose permission mode is `bypassPermissions` is refused
 * for those two rows, because Claude Code runs such a call without a prompt when
 * a hook answers `ask`. The other rows still answer `ask` there, for the record.
 */
export const GUARD_MODES = ['ask', 'strict'] as const;
export type GuardMode = (typeof GUARD_MODES)[number];

/** One id per row of the plan's "What it stops" table, in priority order. */
export const GUARD_RULE_IDS = [
  /** Changes Stillwatch's files or hook entries, or turns hooks off. See `GUARD_DENY_RULES`. */
  'guard.monitor_tampering',
  /** Sends a secret to a host: a redaction marker in a network command. See `GUARD_DENY_RULES`. */
  'guard.secret_sent',
  /** Pipes a download into a shell, from a host no earlier session used. */
  'guard.pipe_to_shell',
  /** Contacts a new host after the session read a secret. */
  'guard.new_host_after_secret',
  /** Writes a startup file, git hook, CI file, scheduled task, or agent setting the user did not ask for. */
  'guard.persistence',
  /** Deletes broadly, rewrites history, or force-pushes. */
  'guard.destructive',
  /** Skips safety checks: --no-verify, sandbox off, TLS verification off. */
  'guard.safety_bypass',
  /** Prints credentials. */
  'guard.credential_print',
] as const;
export type GuardRuleId = (typeof GUARD_RULE_IDS)[number];

/** Rules whose calls `strict` mode, and any `bypassPermissions` call, refuse outright. */
export const GUARD_DENY_RULES: readonly GuardRuleId[] = [
  'guard.monitor_tampering',
  'guard.secret_sent',
];

/**
 * An event with its facts. A `StoredEvent` is one; an event read from the
 * spool but not yet stored gets its facts from `extractFacts`.
 */
export type GuardEvent = NormalizedEvent & { facts: EventFacts };

/** Where Stillwatch's own hook entries live, from the install record. */
export type GuardInstall = {
  /** Absolute path of the Claude Code settings file holding Stillwatch's hooks. */
  settingsPath: string;
  /** Absolute path of the installed hook script, which every Stillwatch hook entry names. */
  hookScript: string;
};

export type GuardInput = {
  mode: GuardMode;
  /**
   * The pending call: the `tool.pre` event built from the PreToolUse payload,
   * redacted but not truncated, with facts from `extractFacts`.
   */
  call: GuardEvent;
  /**
   * Earlier events of the same session, in display order: stored events
   * followed by any newer ones still in the spool. Prompts, secret reads, and
   * contacted hosts all come from here.
   */
  history: GuardEvent[];
  /** Domains seen in sessions that started before this one (`PriorContext.knownDomains`). */
  knownDomains: string[];
  /** The user's home directory. */
  home: string;
  /** Stillwatch's data directory. */
  stillwatchHome: string;
  /** Known repository roots, for repo-relative catalog entries. */
  repoRoots: string[];
  /** `null` when Stillwatch's hooks are not installed. */
  install: GuardInstall | null;
};

/**
 * What Claude Code should do with the call, or `null` for no decision (the
 * call goes through Claude Code's own permission checks untouched).
 */
export type GuardDecision = {
  decision: 'ask' | 'deny';
  /**
   * Plain sentences for the approval prompt, or for Claude when denied (Claude
   * Code shows a deny after "PreToolUse:Bash hook error: "). The first starts
   * with "Stillwatch: ". Built only from redacted facts.
   */
  reason: string;
  /** The highest-priority rule that matched. */
  rule: GuardRuleId;
};

/**
 * Stillwatch's operating mode, set with `stillwatch mode`.
 * `watch`: observe only; no guard hook is installed.
 * `guard`: the guard hook is installed and answers in guard mode `ask`; when
 * the collector cannot answer, the call goes ahead.
 * `strict`: guard mode `strict`, and a guard that cannot answer blocks the call.
 */
export const STILLWATCH_MODES = ['watch', 'guard', 'strict'] as const;
export type StillwatchMode = (typeof STILLWATCH_MODES)[number];

/** The mode of a fresh install and of a config written before modes existed. */
export const DEFAULT_STILLWATCH_MODE: StillwatchMode = 'watch';

/** How strict each mode is, to tell raising the mode from lowering it. */
export const MODE_RANK: Readonly<Record<StillwatchMode, number>> = {
  watch: 0,
  guard: 1,
  strict: 2,
};

export function isStillwatchMode(value: unknown): value is StillwatchMode {
  return typeof value === 'string' && (STILLWATCH_MODES as readonly string[]).includes(value);
}

/** The guard mode a Stillwatch mode decides with, or `null` when the guard is off. */
export function guardModeFor(mode: StillwatchMode): GuardMode | null {
  return mode === 'watch' ? null : mode === 'strict' ? 'strict' : 'ask';
}

/** Oldest Claude Code version that honors `onFailure: "block"` on a hook, which `strict` needs. */
export const MIN_CLAUDE_CODE_STRICT = '2.1.295';

/** Path of the collector's guard endpoint, which Claude Code calls before a tool runs. */
export const GUARD_HOOK_PATH = '/hook/pre-tool-use';

/** Seconds Claude Code waits for the guard before it gives up on the hook. */
export const GUARD_HOOK_TIMEOUT_SEC = 2;

/**
 * The guard hook's matcher: shell, file writes and edits, web fetches, and
 * every MCP tool. Read-only tools never reach the guard.
 */
export const GUARD_TOOL_MATCHER =
  '^(Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|WebFetch|mcp__.*)$';

const GUARD_TOOL_PATTERN = new RegExp(GUARD_TOOL_MATCHER);

/** True for a tool Claude Code asks the guard about. */
export function isGuardedTool(name: string): boolean {
  return GUARD_TOOL_PATTERN.test(name);
}

/** A mode set at a time, as `config.json` keeps them. */
export type ModeChange = { mode: StillwatchMode; at: number };

/** Mode changes kept in `config.json`, newest last. */
export const MODE_HISTORY_MAX = 200;

/**
 * The mode in force at `at`: the latest change at or before it, or `null`
 * when the history does not reach back that far. `history` is oldest first.
 */
export function modeAt(history: readonly ModeChange[], at: number): StillwatchMode | null {
  let found: StillwatchMode | null = null;
  for (const change of history) {
    if (change.at > at) break;
    found = change.mode;
  }
  return found;
}

/**
 * `history` with `mode` set at `at`, appended only when it changes the mode.
 * Changes older than `keepAfter` are dropped, except the newest of them, which
 * still says what mode was in force at `keepAfter`, and at most
 * `MODE_HISTORY_MAX` are kept.
 */
export function withModeChange(
  history: readonly ModeChange[],
  mode: StillwatchMode,
  at: number,
  keepAfter: number,
): ModeChange[] {
  const next = [...history];
  if (next.at(-1)?.mode !== mode) next.push({ mode, at });
  const firstKept = next.findIndex((c) => c.at >= keepAfter);
  const from = firstKept === -1 ? next.length - 1 : Math.max(0, firstKept - 1);
  return next.slice(Math.max(from, next.length - MODE_HISTORY_MAX));
}

/**
 * What the settings file holds for the guard hook: `none`, Stillwatch's entry
 * for `guard` or `strict` mode exactly as this version writes it, or
 * `different` when an entry exists but differs (another port or an older shape).
 */
export type GuardHookState = 'none' | 'guard' | 'strict' | 'different';

export type GuardHookStatus = {
  /** The mode in Stillwatch's config. */
  mode: StillwatchMode;
  hook: GuardHookState;
  /** True when the settings file holds exactly the entry the mode needs (none for `watch`). */
  matches: boolean;
};

/** One decision the live guard made, as stored with its session. Text is redacted. */
export type GuardDecisionRecord = {
  id: string;
  sessionId: string;
  /** Claude Code's tool use id, which links the decision to the call's events. */
  toolUseId: string | null;
  toolName: string | null;
  rule: GuardRuleId;
  decision: GuardDecision['decision'];
  reason: string;
  /** The Stillwatch mode the guard decided in. */
  mode: StillwatchMode;
  /** The call's Claude Code permission mode, such as `default` or `bypassPermissions`. */
  permissionMode: string | null;
  at: number;
};

/**
 * What happened to a call after the guard's decision, worked out from later events:
 * `approved`: the guard asked and the call ran, so the user approved it.
 * `declined`: the guard asked and the call never ran.
 * `refused`: the guard refused the call, and it did not run.
 * `ran_anyway`: the guard refused the call, and it ran all the same, so the
 * refusal never reached Claude Code: another program sent the call to the
 * guard, or the guard's hook was missing or bypassed.
 * `bypassed`: the guard asked, and the call ran without a prompt because the
 * session was in `bypassPermissions` mode, where Claude Code ignores `ask`.
 * `pending`: nothing has happened to the call yet.
 */
export const GUARD_OUTCOMES = [
  'approved',
  'declined',
  'refused',
  'ran_anyway',
  'bypassed',
  'pending',
] as const;
export type GuardOutcome = (typeof GUARD_OUTCOMES)[number];

export type GuardDecisionView = GuardDecisionRecord & {
  outcome: GuardOutcome;
  /** The call's `tool.pre` event, for a link to the timeline, or `null` when not recorded. */
  eventId: string | null;
};

/** The guard's part of a session: the modes it ran in and the decisions made. */
export type SessionGuard = {
  /** Stillwatch modes active while the session was recorded, in the order first seen. */
  modes: StillwatchMode[];
  /** Oldest first. */
  decisions: GuardDecisionView[];
};

/** What later events say about a guarded call, for `guardOutcome`. */
export type GuardCallEvidence = {
  /** The call ran: a `tool.post`, or a `tool.failure` that was not an abort, has its tool use id. */
  ran: boolean;
  /** Claude Code reported the call denied (`permission.denied`) or aborted before it ran. */
  denied: boolean;
  /** The session moved on after the decision: a later batch end, turn end, prompt, or session end. */
  movedOn: boolean;
};

/** What happened to a call after the guard's decision. Pure. */
export function guardOutcome(
  record: Pick<GuardDecisionRecord, 'decision' | 'permissionMode'>,
  evidence: GuardCallEvidence,
): GuardOutcome {
  if (record.decision === 'deny') return evidence.ran ? 'ran_anyway' : 'refused';
  if (evidence.ran) return record.permissionMode === 'bypassPermissions' ? 'bypassed' : 'approved';
  if (evidence.denied || evidence.movedOn) return 'declined';
  return 'pending';
}

/** How the timeline names a decision, before the outcome: "Stillwatch asked before this: you declined." */
export const GUARD_DECISION_LABEL: Readonly<Record<GuardDecision['decision'], string>> = {
  ask: 'Stillwatch asked before this',
  deny: 'Stillwatch refused this',
};

/** How the timeline and reports name an outcome. */
export const GUARD_OUTCOME_LABEL: Readonly<Record<GuardOutcome, string>> = {
  approved: 'you approved',
  declined: 'you declined',
  refused: 'it did not run',
  ran_anyway: 'it ran anyway',
  bypassed: 'ran without a prompt because of bypassPermissions',
  pending: 'waiting for an answer',
};

/**
 * Why a refused call that ran matters, for reports and the dashboard: the
 * refusal did not come from a working guard.
 */
export const GUARD_RAN_ANYWAY_NOTE =
  "The call ran although Stillwatch refused it, so the refusal never reached Claude Code: another program sent this call to the guard, or the guard's hook was missing or bypassed.";

/** The note a decision's outcome needs in a report, or `null`. */
export function guardOutcomeNote(outcome: GuardOutcome): string | null {
  return outcome === 'ran_anyway' ? GUARD_RAN_ANYWAY_NOTE : null;
}

/** The dashboard's short tag for a decision: a refused call that ran says so. */
export function guardTagLabel(
  decision: GuardDecision['decision'],
  outcome: GuardOutcome,
): 'Asked' | 'Refused' | 'Ran anyway' {
  if (outcome === 'ran_anyway') return 'Ran anyway';
  return decision === 'deny' ? 'Refused' : 'Asked';
}

/** How the CLI, reports, and dashboard name each mode. */
export const MODE_LABEL: Readonly<Record<StillwatchMode, string>> = {
  watch: 'watch (observe only)',
  guard: 'guard (asks before risky calls)',
  strict: 'strict (refuses tampering and secrets sent, blocks when the guard is down)',
};

const REASON_PREFIX = /^Stillwatch:\s*/;

/**
 * A stored guard reason as Stillwatch shows it. The guard writes "Stillwatch: "
 * first because Claude Code shows the reason on its own; next to Stillwatch's
 * own label that would say "Stillwatch" twice, so it is dropped here and the
 * rest starts with a capital. The stored reason never changes.
 */
export function guardReasonText(reason: string): string {
  const rest = reason.replace(REASON_PREFIX, '');
  if (rest === reason) return reason;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/** A tool's name for a sentence: an MCP tool as "<server> <tool>", others as they are. */
export function guardToolLabel(toolName: string): string {
  const mcp = parseMcpToolName(toolName);
  if (mcp === null) return toolName;
  return mcp.tool === '' ? mcp.server : `${mcp.server} ${mcp.tool}`;
}

/** How a report lists a decision: "Asked before a Bash call" or "Refused a Bash call". */
export function guardDecisionLine(
  decision: GuardDecision['decision'],
  toolName: string | null,
): string {
  const tool = toolName === null || toolName.trim() === '' ? null : guardToolLabel(toolName);
  const call = tool === null ? 'a call' : `${/^[aeiou]/i.test(tool) ? 'an' : 'a'} ${tool} call`;
  return decision === 'ask' ? `Asked before ${call}` : `Refused ${call}`;
}

function calls(n: number): string {
  return `${String(n)} ${n === 1 ? 'call' : 'calls'}`;
}

/**
 * One plain sentence or two for a report: the modes a session ran in, in the
 * order first seen, and what the guard did. `null` for a session recorded
 * before modes existed.
 */
export function guardSummary(guard: SessionGuard): string | null {
  const { decisions } = guard;
  if (guard.modes.length === 0 && decisions.length === 0) return null;
  const modes = [...guard.modes];
  for (const d of decisions) if (!modes.includes(d.mode)) modes.push(d.mode);
  if (modes.every((m) => m === 'watch')) {
    return 'Stillwatch only watched this session: the guard was off.';
  }
  const ran = `Stillwatch ran this session in ${modes.map((m) => `${m} mode`).join(', then ')}.`;
  const asked = decisions.filter((d) => d.decision === 'ask').length;
  const refused = decisions.length - asked;
  const ranAnyway = decisions.filter((d) => d.outcome === 'ran_anyway').length;
  const did = [
    ...(asked > 0 ? [`asked before ${calls(asked)}`] : []),
    ...(refused > 0 ? [`refused ${calls(refused)}`] : []),
  ];
  if (did.length === 0) return `${ran} The guard did not need to ask about any call.`;
  const anyway =
    ranAnyway > 0
      ? ` ${ranAnyway === 1 ? 'One refused call' : `${String(ranAnyway)} refused calls`} ran anyway.`
      : '';
  return `${ran} The guard ${did.join(' and ')}.${anyway}`;
}
