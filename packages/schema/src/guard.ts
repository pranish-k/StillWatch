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
