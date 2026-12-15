/**
 * Reading facts: shape checks for untrusted input, and the questions every
 * row asks of one call (which hosts it contacts, whether it reads a secret).
 */
import { hostnameOf } from '@stillwatch/facts';
import { shellFlow } from './flow';
import {
  GUARD_MODES,
  isRecord,
  type GuardEvent,
  type GuardInput,
  type GuardInstall,
  type PathClassification,
  type Signal,
  type SignalKind,
} from '@stillwatch/schema';

export type Context = { home: string; stillwatchHome: string; repoRoots: string[] };

const isString = (v: unknown): v is string => typeof v === 'string';
const isStringOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);

function isFile(v: unknown): boolean {
  return isRecord(v) && isString(v.path) && isString(v.op) && isString(v.via) && isString(v.detail);
}

function isCommand(v: unknown): boolean {
  return (
    isRecord(v) &&
    isString(v.program) &&
    isStringArray(v.args) &&
    isString(v.text) &&
    typeof v.pipedToShell === 'boolean'
  );
}

function isSignal(v: unknown): boolean {
  return (
    isRecord(v) &&
    isString(v.kind) &&
    isString(v.detail) &&
    isString(v.source) &&
    isString(v.confidence)
  );
}

function isSecretRef(v: unknown): boolean {
  return isRecord(v) && isString(v.detector) && isString(v.fingerprint) && isString(v.where);
}

function isFacts(v: unknown): boolean {
  return (
    isRecord(v) &&
    Array.isArray(v.files) &&
    v.files.every(isFile) &&
    Array.isArray(v.commands) &&
    v.commands.every(isCommand) &&
    isStringArray(v.urls) &&
    isStringArray(v.domains) &&
    Array.isArray(v.packages) &&
    Array.isArray(v.signals) &&
    v.signals.every(isSignal) &&
    Array.isArray(v.secrets) &&
    v.secrets.every(isSecretRef)
  );
}

function isTool(v: unknown): boolean {
  return (
    isRecord(v) &&
    isString(v.name) &&
    isStringOrNull(v.useId) &&
    isString(v.category) &&
    isRecord(v.input) &&
    isStringOrNull(v.url) &&
    isStringOrNull(v.command) &&
    isStringOrNull(v.filePath) &&
    typeof v.sandboxDisabled === 'boolean'
  );
}

function isData(kind: string, v: unknown): boolean {
  if (!isRecord(v)) return false;
  if (kind === 'prompt.submit') return isString(v.prompt) && isString(v.origin);
  if (kind === 'prompt.expand')
    return (
      isStringOrNull(v.prompt) && isStringOrNull(v.commandName) && isStringOrNull(v.commandArgs)
    );
  return true;
}

/** True when `v` has every field the guard reads from an event. */
export function isEvent(v: unknown): v is GuardEvent {
  return (
    isRecord(v) &&
    isString(v.id) &&
    isString(v.kind) &&
    typeof v.ts === 'number' &&
    isStringOrNull(v.cwd) &&
    (v.tool === null || isTool(v.tool)) &&
    isData(v.kind, v.data) &&
    isFacts(v.facts)
  );
}

function isInstall(v: unknown): v is GuardInstall | null {
  return v === null || (isRecord(v) && isString(v.settingsPath) && isString(v.hookScript));
}

/**
 * True when the input has the shape the guard needs. History items are
 * checked one by one later, so one malformed event is skipped, not fatal.
 */
export function isGuardInput(v: unknown): v is GuardInput {
  return (
    isRecord(v) &&
    GUARD_MODES.some((m) => m === v.mode) &&
    isEvent(v.call) &&
    v.call.tool !== null &&
    Array.isArray(v.history) &&
    isStringArray(v.knownDomains) &&
    isString(v.home) &&
    isString(v.stillwatchHome) &&
    isStringArray(v.repoRoots) &&
    isInstall(v.install)
  );
}

/** Signals of `kind` that come from the call's own input. */
export function inputSignals(e: GuardEvent, kind: SignalKind): Signal[] {
  return e.facts.signals.filter((s) => s.kind === kind && s.source === 'tool.input');
}

/** Hosts a call names anywhere in its input: facts domains plus a fetched URL's host. */
export function namedHosts(e: GuardEvent): string[] {
  return withUrlHost(e, [...e.facts.domains]);
}

/**
 * Hosts a call contacts. For a shell command, only hosts that can reach a
 * network command count, so a URL in a script's text or in a file being
 * written is not a host the call contacts.
 */
export function callHosts(e: GuardEvent, home: string): string[] {
  const flow = shellFlow(e, home);
  return withUrlHost(
    e,
    e.facts.domains.filter((d) => flow === null || flow.reaches(d)),
  );
}

function withUrlHost(e: GuardEvent, hosts: string[]): string[] {
  const url = e.tool?.url ?? null;
  const host = url === null ? null : hostnameOf(url);
  if (host !== null && !hosts.includes(host)) hosts.push(host);
  return hosts;
}

export type SecretRead = { kind: 'file' | 'command'; text: string };

/** The first secret a call reads: a secret-class file, or a credential-printing command. */
export function readsSecret(
  e: GuardEvent,
  classOf: (path: string) => PathClassification,
): SecretRead | null {
  for (const f of e.facts.files) {
    if (f.op === 'read' && classOf(f.path).classes.includes('secret'))
      return { kind: 'file', text: f.path };
  }
  const command = inputSignals(e, 'credential_command')[0];
  return command === undefined ? null : { kind: 'command', text: command.detail };
}
