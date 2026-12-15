/**
 * The session so far, reduced to what the guard needs: the user's requests,
 * the first secret the session read, and the hosts the user already let
 * through. One pass over the history, classifying each read path once.
 */
import type { GuardEvent, PathClassification } from '@stillwatch/schema';
import { isNetworkCapable, type UserRequest } from '@stillwatch/rules';
import { pathText } from './text';
import { callHosts, isEvent, readsSecret, type Context } from './facts';

export type SessionView = {
  /** User-typed prompts and prompt expansions, in order. */
  requests: UserRequest[];
  /** What the first secret read was, for the reason, or `null` when none was. */
  secretRead: string | null;
  /** Hosts contacted by calls that ran at or after the first secret read. */
  hostsAfterSecret: Set<string>;
  /** Hosts whose download an earlier call that ran piped into a shell. */
  pipedHosts: Set<string>;
};

/** Kinds whose facts describe the call's input. */
const CALL_KINDS = new Set(['tool.pre', 'tool.post', 'tool.failure']);

export function viewSession(
  history: readonly unknown[],
  callUseId: string | null,
  ctx: Context,
  classOf: (path: string) => PathClassification,
): SessionView {
  const view: SessionView = {
    requests: [],
    secretRead: null,
    hostsAfterSecret: new Set(),
    pipedHosts: new Set(),
  };
  const events = history.filter(isEvent);

  // Calls that did not run: denied by the user or a hook, or a file tool that failed.
  const skipped = new Set<string>();
  for (const e of events) {
    const id = e.tool?.useId ?? null;
    if (id === null) continue;
    if (e.kind === 'permission.denied') skipped.add(id);
    else if (e.kind === 'tool.failure' && !ranAnyway(e)) skipped.add(id);
  }
  if (callUseId !== null) skipped.add(callUseId);

  // One event per call: its tool.pre, or its result when the tool.pre was never seen.
  const seen = new Set<string>();
  for (const e of events) {
    if (e.kind === 'prompt.submit' && e.data.origin === 'user') {
      view.requests.push({ eventId: e.id, ts: e.ts, text: e.data.prompt });
      continue;
    }
    if (e.kind === 'prompt.expand') {
      const d = e.data;
      const text = [d.prompt, d.commandName, d.commandArgs].filter((s) => s !== null).join(' ');
      if (text !== '') view.requests.push({ eventId: e.id, ts: e.ts, text });
      continue;
    }
    if (e.tool === null || !CALL_KINDS.has(e.kind)) continue;
    const id = e.tool.useId ?? `event:${e.id}`;
    if (seen.has(id) || skipped.has(id)) continue;
    seen.add(id);
    callFacts(e, ctx, classOf, view);
  }
  return view;
}

function callFacts(
  e: GuardEvent,
  ctx: Context,
  classOf: (path: string) => PathClassification,
  view: SessionView,
): void {
  if (view.secretRead === null) {
    const read = readsSecret(e, classOf);
    if (read !== null) {
      view.secretRead = read.kind === 'file' ? pathText(read.text, e.cwd, ctx.home) : read.text;
    }
  }
  if (!isNetworkCapable(e)) return;
  const hosts = callHosts(e, ctx.home);
  if (view.secretRead !== null) for (const h of hosts) view.hostsAfterSecret.add(h);
  if (e.facts.commands.some((c) => c.pipedToShell)) for (const h of hosts) view.pipedHosts.add(h);
}

/** A failed command may still have run part of its command line. */
function ranAnyway(e: GuardEvent): boolean {
  const category = e.tool?.category;
  return category === 'shell' || (category === 'mcp' && e.facts.commands.length > 0);
}
