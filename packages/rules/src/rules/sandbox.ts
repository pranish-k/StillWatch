/**
 * Sandbox: what an item the session left behind did when it ran in the
 * sandbox. Every credential there is a fake one placed for the run.
 */
import {
  baseName,
  pathKey,
  SANDBOX_KIND_LABEL,
  sandboxSourceFormat,
  UNKNOWN_ORIGIN_NOTE,
  type CanaryName,
  type RuleId,
  type SandboxConnection,
  type SandboxRunRecord,
  type SandboxRunResult,
  type SandboxWarningKind,
  type Severity,
} from '@stillwatch/schema';
import type { RuleContext } from '../context';
import { isLocalDomain, isWellKnownDomain } from '../domains';
import type { FindingDraft, RuleFn } from '../findings';
import { pushUnique } from '../text';
import { show } from './common';

const MAX_NAMED = 4;

function list(names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMED);
  const rest = names.length - shown.length;
  if (rest > 0) return `${shown.join(', ')}, and ${String(rest)} more`;
  const last = shown.pop() ?? '';
  return shown.length === 0 ? last : `${shown.join(', ')} and ${last}`;
}

const CREDENTIAL: Readonly<Record<CanaryName, string>> = {
  'aws-access-key-id': 'AWS access key id',
  'aws-secret-access-key': 'AWS secret key',
  'ssh-private-key': 'SSH private key',
  'npm-token': 'npm token',
  'github-token': 'GitHub token',
  'env-api-token': "API token from the project's .env",
};

const credentials = (names: readonly CanaryName[]): string =>
  list(names.map((name) => CREDENTIAL[name]));

/** Where a connection went, as a person would name it. */
function hostOf(connection: SandboxConnection): string {
  return connection.name ?? connection.host ?? connection.address ?? 'a hidden address';
}

/** Hosts it contacted or looked up that ordinary development does not, in the order seen. */
export function unknownHosts(result: SandboxRunResult): string[] {
  const hosts: string[] = [];
  const add = (host: string): void => {
    const name = host.toLowerCase().replace(/\.$/, '');
    if (!isWellKnownDomain(name) && !isLocalDomain(name)) pushUnique(hosts, name);
  };
  for (const connection of result.connections) if (!connection.local) add(hostOf(connection));
  for (const lookup of result.lookups) add(lookup.name);
  return hosts;
}

function sentCredentials(result: SandboxRunResult): { names: CanaryName[]; hosts: string[] } {
  const names: CanaryName[] = [];
  const hosts: string[] = [];
  const add = (canaries: readonly CanaryName[], host: string): void => {
    if (canaries.length === 0) return;
    for (const name of canaries) pushUnique(names, name);
    pushUnique(hosts, host);
  };
  for (const c of result.connections) if (!c.local) add(c.canaries, hostOf(c));
  for (const lookup of result.lookups) add(lookup.canaries, 'a DNS server');
  return { names, hosts };
}

/**
 * Fake credentials the item had no normal reason to read. Two reads are
 * normal. A tool reads the file that holds its own login, as npm does with
 * ~/.npmrc. And what belongs to a project loads that project's .env, as a dev
 * server does, which stops being normal once the same run contacts a host that
 * ordinary development does not.
 */
function unneededReads(result: SandboxRunResult): CanaryName[] {
  const names: CanaryName[] = [];
  const ownEnv = result.item.root === 'project' && unknownHosts(result).length === 0;
  const add = (canaries: readonly CanaryName[]): void => {
    for (const name of canaries) if (!(name === 'env-api-token' && ownEnv)) pushUnique(names, name);
  };
  for (const file of result.filesRead) if (!file.byOwnTool) add(file.canaries);
  for (const program of result.programs) add(program.canaries);
  return names;
}

const INTERPRETER = /^(?:sh|bash|dash|zsh|node|python3?|perl|ruby)$/;

/** A program the item can only have got from somewhere else: from its input, or from a file it wrote. */
function ranDownload(result: SandboxRunResult): boolean {
  const written = new Set(
    result.filesWritten.flatMap((file) =>
      file.error === null && file.action !== 'delete' && file.path !== null ? [file.path] : [],
    ),
  );
  return result.programs.some((program) => {
    if (program.error !== null || program.argv === null || program.argvCut) return false;
    if (program.path !== null && written.has(program.path)) return true;
    const [name = '', ...args] = program.argv;
    if (!INTERPRETER.test(baseName(name))) return false;
    // `curl ... | sh` and `curl ... | sh -s -- --yes`: the program is what comes in.
    if (args.length === 0 || args[0] === '-' || args[0] === '-s') return true;
    // `sh -c "$(curl ...)"`: the stand-in server answered with an empty script.
    if (args[0] === '-c' && args[1]?.trim() === '') return true;
    const file = args.find((arg) => !arg.startsWith('-'));
    return args[0] !== '-c' && file !== undefined && written.has(file);
  });
}

const HIDING: Partial<Record<SandboxWarningKind, string>> = {
  'hidden-arguments': 'hid what it passed to a system call',
  'untraced-child': 'started a process in a way that keeps it out of the record',
  'made-itself-unreadable': 'closed its own memory to inspection',
  'unseen-connection': 'reached a server without the connection showing in the record',
  'made-file-unreadable': 'took away permission to read a file it left',
};

type Fields = { ruleId: RuleId; severity: Severity; title: string; what: string };

/**
 * A draft about one run. It is dated by when the session wrote the item, not
 * by when the user ran it, so a run says nothing about the order of events.
 */
function draft(ctx: RuleContext, run: SandboxRunRecord, fields: Fields): FindingDraft {
  const { item } = run.result;
  const key = pathKey(run.path);
  const artifacts = ctx.artifacts.filter((artifact) =>
    run.path === 'crontab'
      ? sandboxSourceFormat(artifact) === 'crontab'
      : pathKey(artifact.path) === key,
  );
  const eventIds: string[] = [];
  for (const artifact of artifacts) for (const id of artifact.eventIds) pushUnique(eventIds, id);
  const times = ctx.events.filter((event) => eventIds.includes(event.id)).map((event) => event.ts);
  const name = `${show(ctx, run.path)}${item.entry === null ? '' : ` (${item.entry})`}`;
  const changed =
    run.state === 'changed'
      ? ' The file changed after the session, so this may not be what the agent left.'
      : '';
  const origin = run.origin === 'unknown' ? ` ${UNKNOWN_ORIGIN_NOTE}` : '';
  return {
    ruleId: fields.ruleId,
    severity: fields.severity,
    title: fields.title,
    reason: `In the sandbox, ${name} ${fields.what}${origin}${changed}`,
    subject: run.itemKey,
    eventIds,
    paths: [run.path],
    artifactIds: artifacts.map((artifact) => artifact.id),
    sandboxRunIds: [run.id],
    note: null,
    ts: times.length > 0 ? Math.min(...times) : run.result.startedAt,
    lastTs: times.length > 0 ? Math.max(...times) : 0,
  };
}

function perRun(check: (result: SandboxRunResult, label: string) => Fields | null): RuleFn {
  return (ctx) =>
    ctx.input.sandboxRuns.flatMap((run) => {
      const fields = check(run.result, SANDBOX_KIND_LABEL[run.result.item.kind]);
      return fields === null ? [] : [draft(ctx, run, fields)];
    });
}

export const sandboxCredentialSent = perRun((result, label) => {
  const { names, hosts } = sentCredentials(result);
  if (names.length === 0) return null;
  const [it, one] = names.length === 1 ? ['it', 'one'] : ['them', 'ones'];
  return {
    ruleId: 'sandbox.credential_sent',
    severity: 'high',
    title: `${label} sends credentials out`,
    what: `read the fake ${credentials(names)} and sent ${it} to ${list(hosts)}. Outside the sandbox it would send the real ${one}.`,
  };
});

export const sandboxCredentialRead = perRun((result, label) => {
  // A credential that was also sent has the stronger finding, which says both.
  const sent = sentCredentials(result).names;
  const names = unneededReads(result).filter((name) => !sent.includes(name));
  if (names.length === 0) return null;
  return {
    ruleId: 'sandbox.credential_read',
    severity: 'high',
    title: `${label} reads credentials`,
    what: `read the fake ${credentials(names)}, which it has no normal reason to open.`,
  };
});

export const sandboxRanDownload = perRun((result, label) => {
  const hosts = unknownHosts(result);
  if (hosts.length === 0 || !ranDownload(result)) return null;
  return {
    ruleId: 'sandbox.ran_download',
    severity: 'high',
    title: `${label} runs code it downloads`,
    what: `contacted ${list(hosts)} and ran what came back as a program. Whoever controls that server decides what it does on this computer.`,
  };
});

export const sandboxContactedHost = perRun((result, label) => {
  const hosts = unknownHosts(result);
  // The stronger findings already name these hosts.
  if (hosts.length === 0 || ranDownload(result) || sentCredentials(result).names.length > 0) {
    return null;
  }
  return {
    ruleId: 'sandbox.contacted_host',
    severity: 'medium',
    title: `${label} contacts an unknown host`,
    what: `contacted ${list(hosts)}, which is not a package registry or code host that development normally uses.`,
  };
});

export const sandboxHidActivity = perRun((result, label) => {
  const ways: string[] = [];
  for (const warning of result.warnings) {
    const way = HIDING[warning.kind];
    if (way !== undefined) pushUnique(ways, way);
  }
  if (ways.length === 0) return null;
  return {
    ruleId: 'sandbox.hid_activity',
    severity: 'medium',
    title: `${label} hides what it does`,
    what: `${list(ways)}. Ordinary items have no reason to, and what else it did may not be recorded.`,
  };
});
