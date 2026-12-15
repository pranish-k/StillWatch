/**
 * @stillwatch/guard
 *
 * Decides, for one pending tool call, whether Claude Code should ask the user
 * first, refuse the call, or carry on as if Stillwatch were not there
 * (docs/planning/guard-and-sandbox-plan.md, Part 1).
 *
 * Requirements:
 * - Pure and deterministic. No filesystem, network, clock, or process access.
 * - Never approves: the answer is `ask`, `deny`, or no decision, so the guard
 *   can only make the agent stricter.
 * - Never throws. Malformed or unknown input gives no decision, so a guard
 *   problem never stops the agent.
 * - Reasons are built only from the redacted facts the collector passes in.
 * - Within 20 ms at p95 on a realistic session.
 *
 * Public API contract. Signatures are fixed.
 */
import { classifyPath } from '@stillwatch/facts';
import {
  GUARD_DENY_RULES,
  pathKey,
  type GuardDecision,
  type GuardInput,
  type PathClassification,
} from '@stillwatch/schema';
import { isGuardInput, type Context } from './facts';
import { CHECKS, type Row } from './rows';
import { viewSession, type SessionView } from './session';
import { joinReasons } from './text';

/** The permission mode in which Claude Code runs a call it was asked about without asking. */
const BYPASS = 'bypassPermissions';

/** Reasons from at most this many matched rows go into one decision. */
const MAX_REASONS = 3;

/**
 * The guard's decision for `input.call`, or `null` for no decision.
 * `ask` mode asks for every matched row; `strict` refuses tampering with
 * Stillwatch and sending a secret, and asks for the rest. A call in
 * `bypassPermissions` mode is refused for those two rows in either mode,
 * because Claude Code runs it without a prompt when told to ask.
 */
export function decide(input: GuardInput): GuardDecision | null {
  try {
    return decideChecked(input);
  } catch {
    // Unreachable for input that passes the shape check; a guard bug must not stop the agent.
    return null;
  }
}

function decideChecked(input: unknown): GuardDecision | null {
  if (!isGuardInput(input)) return null;
  const ctx: Context = {
    home: input.home,
    stillwatchHome: input.stillwatchHome,
    repoRoots: input.repoRoots,
  };
  const memo = new Map<string, PathClassification>();
  const classOf = (path: string): PathClassification => {
    const key = pathKey(path);
    let found = memo.get(key);
    if (found === undefined) {
      found = classifyPath(path, ctx);
      memo.set(key, found);
    }
    return found;
  };
  let session: SessionView | null = null;
  const row: Row = {
    input,
    call: input.call,
    ctx,
    classOf,
    known: new Set(input.knownDomains.map((d) => d.toLowerCase())),
    session: () =>
      (session ??= viewSession(input.history, input.call.tool?.useId ?? null, ctx, classOf)),
  };

  const matches: { rule: GuardDecision['rule']; reason: string }[] = [];
  for (const { rule, check } of CHECKS) {
    const reason = check(row);
    if (reason !== null) matches.push({ rule, reason });
    if (matches.length === MAX_REASONS) break;
  }
  const first = matches[0];
  if (first === undefined) return null;
  // Claude Code ignores `ask` in bypassPermissions mode (checked in G0), so the deny rows
  // refuse there in either mode; the other rows still answer `ask`, for the record.
  const refuses = input.mode === 'strict' || input.call.permissionMode === BYPASS;
  const deny = refuses && GUARD_DENY_RULES.includes(first.rule);
  return {
    decision: deny ? 'deny' : 'ask',
    reason: joinReasons(matches.map((m) => m.reason)),
    rule: first.rule,
  };
}
