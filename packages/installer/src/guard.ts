/**
 * The guard's hook entry: one `http` handler for `PreToolUse` that asks the
 * collector about a pending call. It sits in its own matcher group, after the
 * user's groups, and is recognized only by its handler: `type` is `http` and
 * the URL is the collector's guard endpoint on 127.0.0.1.
 */
import {
  GUARD_HOOK_PATH,
  GUARD_HOOK_TIMEOUT_SEC,
  isRecord,
  type GuardHookState,
} from '@stillwatch/schema';
import { SettingsParseError } from './errors';

/** The hook event the guard entry belongs to. */
export const GUARD_HOOK_EVENT = 'PreToolUse';

/**
 * Tools the guard is asked about: shell, file writes and edits, web fetches,
 * and every MCP tool. Read-only tools never reach the collector.
 */
export const GUARD_TOOL_MATCHER =
  '^(Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|WebFetch|mcp__.*)$';

const GUARD_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/hook\/pre-tool-use$/;

export type GuardEntryPlan = {
  matcher: string;
  url: string;
  timeoutSec: number;
  /** `strict` mode: a guard that cannot answer blocks the call. */
  blockOnFailure: boolean;
};

/** The entry for `guard` or `strict` mode, pointing at the collector on `port`. */
export function planGuardEntry(options: { port: number; strict: boolean }): GuardEntryPlan {
  return {
    matcher: GUARD_TOOL_MATCHER,
    url: `http://127.0.0.1:${options.port}${GUARD_HOOK_PATH}`,
    timeoutSec: GUARD_HOOK_TIMEOUT_SEC,
    blockOnFailure: options.strict,
  };
}

function handlerFor(plan: GuardEntryPlan): Record<string, unknown> {
  const handler: Record<string, unknown> = {
    type: 'http',
    url: plan.url,
    timeout: plan.timeoutSec,
  };
  if (plan.blockOnFailure) handler.onFailure = 'block';
  return handler;
}

/** True for a handler that calls a Stillwatch guard endpoint on 127.0.0.1, on any port. */
export function isGuardHandler(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === 'http' &&
    typeof value.url === 'string' &&
    GUARD_URL.test(value.url)
  );
}

export type GuardSettingsResult = {
  /** New file text. Equal to the input when nothing changed. */
  text: string;
  changed: boolean;
  /** Guard handlers removed, including the one replaced. */
  removed: number;
  added: boolean;
};

type Root = Record<string, unknown>;

function parse(text: string | null): Root {
  if (text === null) return {};
  const body = text.startsWith('﻿') ? text.slice(1) : text;
  if (body.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw settingsError(`The settings file is not valid JSON (${reason}).`);
  }
  if (!isRecord(parsed)) throw settingsError('The settings file does not hold a JSON object.');
  return parsed;
}

function settingsError(message: string): SettingsParseError {
  return new SettingsParseError(message);
}

function groupsOf(root: Root): unknown[] | null {
  const hooks = root.hooks;
  if (hooks === undefined) return null;
  if (!isRecord(hooks)) throw settingsError('The "hooks" setting is not a JSON object.');
  const groups: unknown = hooks[GUARD_HOOK_EVENT];
  if (groups === undefined) return null;
  if (!Array.isArray(groups)) {
    throw settingsError(`The "hooks.${GUARD_HOOK_EVENT}" setting is not a JSON array.`);
  }
  return groups as unknown[];
}

function isOnlyGuard(group: unknown, plan: GuardEntryPlan): boolean {
  if (!isRecord(group) || group.matcher !== plan.matcher || !Array.isArray(group.hooks)) {
    return false;
  }
  const keys = Object.keys(group).sort().join(',');
  const handlers: unknown[] = group.hooks;
  return (
    keys === 'hooks,matcher' &&
    handlers.length === 1 &&
    JSON.stringify(handlers[0]) === JSON.stringify(handlerFor(plan))
  );
}

function countGuards(groups: readonly unknown[]): number {
  let n = 0;
  for (const group of groups) {
    if (isRecord(group) && Array.isArray(group.hooks)) {
      n += group.hooks.filter((h: unknown) => isGuardHandler(h)).length;
    }
  }
  return n;
}

/**
 * Puts exactly `plan` in the settings text, or removes every guard handler
 * when `plan` is `null`. Idempotent: an entry that already matches is left
 * where it is. Groups left empty are removed, and so is an event key left
 * empty when `createdEventKeys` says Stillwatch created it. Pure.
 */
export function setGuardInSettings(
  text: string | null,
  plan: GuardEntryPlan | null,
  createdEventKeys: readonly string[] = [],
): GuardSettingsResult {
  const root = parse(text);
  const groups = groupsOf(root);
  const existing = groups === null ? 0 : countGuards(groups);
  if (
    plan !== null &&
    groups !== null &&
    existing === 1 &&
    groups.some((g) => isOnlyGuard(g, plan))
  ) {
    return { text: text ?? '', changed: false, removed: 0, added: false };
  }
  if (plan === null && existing === 0) {
    return { text: text ?? '', changed: false, removed: 0, added: false };
  }

  const kept: unknown[] = [];
  for (const group of groups ?? []) {
    if (isRecord(group) && Array.isArray(group.hooks)) {
      const handlers: unknown[] = group.hooks;
      const remaining = handlers.filter((h) => !isGuardHandler(h));
      if (remaining.length !== handlers.length) {
        if (remaining.length > 0) kept.push({ ...group, hooks: remaining });
        continue;
      }
    }
    kept.push(group);
  }
  if (plan !== null) kept.push({ matcher: plan.matcher, hooks: [handlerFor(plan)] });

  let hooks = root.hooks;
  if (!isRecord(hooks)) {
    hooks = {};
    root.hooks = hooks;
  }
  const hookMap = hooks as Record<string, unknown>;
  if (kept.length === 0 && createdEventKeys.includes(GUARD_HOOK_EVENT)) {
    Reflect.deleteProperty(hookMap, GUARD_HOOK_EVENT);
  } else {
    hookMap[GUARD_HOOK_EVENT] = kept;
  }
  return {
    text: `${JSON.stringify(root, null, 2)}\n`,
    changed: true,
    removed: existing,
    added: plan !== null,
  };
}

/**
 * What the settings text holds for the guard: `none`, the exact entry for
 * `guard` or `strict` mode on `port`, or `different`. Never throws: an
 * unreadable file holds no entry. Pure.
 */
export function guardHookState(text: string | null, port: number): GuardHookState {
  let groups: unknown[] | null;
  try {
    groups = groupsOf(parse(text));
  } catch {
    return 'none';
  }
  if (groups === null) return 'none';
  const count = countGuards(groups);
  if (count === 0) return 'none';
  if (count > 1) return 'different';
  if (groups.some((g) => isOnlyGuard(g, planGuardEntry({ port, strict: false })))) return 'guard';
  if (groups.some((g) => isOnlyGuard(g, planGuardEntry({ port, strict: true })))) return 'strict';
  return 'different';
}
