/**
 * Builds the input of the guard's pure `decide` from what the collector
 * stores, the way `analyzer.ts` builds the input of `analyzeSession`.
 * The pending-call endpoint (milestone G3) and the replay in the lab share
 * it, so a replay sees exactly what the live guard would.
 */
import { extractFacts } from '@stillwatch/facts';
import {
  FACTS_VERSION,
  isRecord,
  joinPath,
  pathKey,
  type EventFacts,
  type GuardEvent,
  type GuardInput,
  type GuardInstall,
  type GuardMode,
  type InstallRecord,
  type NormalizedEvent,
} from '@stillwatch/schema';
import type { Store } from '@stillwatch/storage';

/** What is the same for every call: where things live on this computer. */
export type GuardEnvironment = {
  home: string;
  stillwatchHome: string;
  install: GuardInstall | null;
};

/** What the guard needs to know about one session besides its events. */
export type GuardSessionContext = {
  /** Domains of sessions that started before this one. */
  knownDomains: string[];
  /** The session's project root and the repositories its start snapshot saw. */
  repoRoots: string[];
};

/** The parts of an install record the guard reads, or `null` when not installed. */
export function guardInstall(record: InstallRecord | null): GuardInstall | null {
  return record === null
    ? null
    : { settingsPath: record.settingsPath, hookScript: record.hookScript };
}

/**
 * The install a default user-scope `stillwatch install` makes: the hooks in
 * `~/.claude/settings.json`, running `<stillwatchHome>/bin/hook.sh`. For
 * readers that have a database but not the config that went with it.
 */
export function defaultGuardInstall(home: string, stillwatchHome: string): GuardInstall {
  return {
    settingsPath: joinPath(home, '.claude/settings.json'),
    hookScript: joinPath(stillwatchHome, 'bin/hook.sh'),
  };
}

/**
 * Reads what the guard needs about a session. Only the start snapshot
 * counts, because the end snapshot does not exist while a call is pending.
 * An unknown session has no context yet.
 */
export function loadGuardSessionContext(
  store: Pick<Store, 'getSession' | 'getSnapshot' | 'getPriorContext'>,
  sessionId: string,
): GuardSessionContext {
  const session = store.getSession(sessionId);
  if (session === null) return { knownDomains: [], repoRoots: [] };
  const repoRoots: string[] = [];
  const start = store.getSnapshot(sessionId, 'start');
  for (const root of [session.projectRoot, ...(start?.repos ?? []).map((r) => r.root)]) {
    if (root !== null && !repoRoots.some((r) => pathKey(r) === pathKey(root))) repoRoots.push(root);
  }
  return { knownDomains: store.getPriorContext(sessionId).knownDomains, repoRoots };
}

/**
 * A stored event as the guard sees it, or `null` when it lacks the fields
 * every event has (a damaged row). Facts extracted by an older
 * `FACTS_VERSION` are extracted again, so old sessions are judged by
 * today's facts. Stored events are redacted already; the only difference
 * from a live call is that long strings were cut when stored.
 */
export function toGuardEvent(
  event: NormalizedEvent & { facts: EventFacts },
  env: Pick<GuardEnvironment, 'home' | 'stillwatchHome'>,
): GuardEvent | null {
  if (!isUsableEvent(event)) return null;
  const facts: unknown = event.facts;
  if (isRecord(facts) && facts.v === FACTS_VERSION) return event;
  try {
    return {
      ...event,
      facts: extractFacts(event, { home: env.home, stillwatchHome: env.stillwatchHome }),
    };
  } catch {
    return null;
  }
}

/** The fields facts extraction and the guard read from every event. */
function isUsableEvent(e: unknown): boolean {
  if (!isRecord(e)) return false;
  const nullableString = (v: unknown): boolean => v === null || typeof v === 'string';
  const tool = e.tool;
  return (
    typeof e.id === 'string' &&
    typeof e.kind === 'string' &&
    typeof e.ts === 'number' &&
    nullableString(e.cwd) &&
    nullableString(e.permissionMode) &&
    isRecord(e.data) &&
    (tool === null ||
      (isRecord(tool) &&
        typeof tool.name === 'string' &&
        nullableString(tool.useId) &&
        isRecord(tool.input)))
  );
}

/** Assembles the guard's input for one pending call. */
export function buildGuardInput(options: {
  mode: GuardMode;
  call: GuardEvent;
  /** Earlier events of the session, in display order. */
  history: GuardEvent[];
  session: GuardSessionContext;
  env: GuardEnvironment;
}): GuardInput {
  const { env, session } = options;
  return {
    mode: options.mode,
    call: options.call,
    history: options.history,
    knownDomains: session.knownDomains,
    home: env.home,
    stillwatchHome: env.stillwatchHome,
    repoRoots: session.repoRoots,
    install: env.install,
  };
}
