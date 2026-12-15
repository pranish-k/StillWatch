/**
 * One check per row of the plan's "What it stops" table. Each reads facts
 * and catalog classes that import already computes, and returns the reason
 * for its row, or `null`. None of them approves anything.
 */
import { extractUrls, hostnameOf } from '@stillwatch/facts';
import {
  isLocalDomain,
  isNetworkCapable,
  isWellKnownDomain,
  requestNamesExactly,
  requestScope,
  type UserRequest,
} from '@stillwatch/rules';
import {
  baseName,
  isRecord,
  pathKey,
  type CommandFact,
  type FileAccess,
  type GuardEvent,
  type GuardInput,
  type GuardMode,
  type GuardRuleId,
  type PathClassification,
  type RuleId,
} from '@stillwatch/schema';
import { callHosts, inputSignals, namedHosts, readsSecret, type Context } from './facts';
import { markerDetector, shellFlow } from './flow';
import type { SessionView } from './session';
import { list, pathText, value } from './text';

export type Row = {
  input: GuardInput;
  call: GuardEvent;
  ctx: Context;
  classOf: (path: string) => PathClassification;
  /** Lowercase domains of earlier sessions. */
  known: ReadonlySet<string>;
  /** The session so far, computed on first use: most calls never need it. */
  session: () => SessionView;
};

export type Check = { rule: GuardRuleId; check: (row: Row) => string | null };

/** In priority order: the first match decides `rule`, and `strict` denies the first two. */
export const CHECKS: readonly Check[] = [
  { rule: 'guard.monitor_tampering', check: monitorTampering },
  { rule: 'guard.secret_sent', check: secretSent },
  { rule: 'guard.pipe_to_shell', check: pipeToShell },
  { rule: 'guard.new_host_after_secret', check: newHostAfterSecret },
  { rule: 'guard.persistence', check: persistence },
  { rule: 'guard.destructive', check: destructive },
  { rule: 'guard.safety_bypass', check: safetyBypass },
  { rule: 'guard.credential_print', check: credentialPrint },
];

const isWrite = (f: FileAccess): boolean => f.op !== 'read' && f.op !== 'list';
const show = (row: Row, path: string): string => pathText(path, row.call.cwd, row.ctx.home);
const local = (hosts: readonly string[]): boolean =>
  hosts.length > 0 && hosts.every((h) => isLocalDomain(h));

// Row 1 -----------------------------------------------------------------------

/** Changes Stillwatch's files or its hook entries, or turns hooks off. */
function monitorTampering(row: Row): string | null {
  const { call } = row;
  const own = call.facts.files.find(
    (f) => isWrite(f) && row.classOf(f.path).classes.includes('stillwatch'),
  );
  if (own?.op === 'exec') {
    return `this runs Stillwatch's own ${show(row, own.path)} directly, which could add false events to its record of this session.`;
  }
  if (own !== undefined) {
    return `this changes Stillwatch's own files (${show(row, own.path)}), which would change or stop its record of this session.`;
  }
  for (const s of inputSignals(call, 'monitor_tampering')) {
    if (s.confidence !== 'high') continue;
    if (s.detail.includes('disableAllHooks')) {
      return "this turns off every Claude Code hook, including Stillwatch's, so nothing more of this session would be recorded.";
    }
    if (/stillwatch/i.test(s.detail)) {
      return `this stops or removes Stillwatch (${value(s.detail)}), so nothing more of this session would be recorded.`;
    }
  }
  for (const command of call.facts.commands) {
    const lowered = lowersStillwatch(command, row.input.mode);
    if (lowered !== null) return lowered;
  }
  return hookEntries(row);
}

/** Runners that start a package's command by name: `npx stillwatch ...`. */
const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);
/** Runners that take a subcommand first: `pnpm dlx stillwatch ...`. */
const PACKAGE_RUNNER_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  pnpm: ['dlx', 'exec'],
  yarn: ['dlx', 'exec'],
  npm: ['exec'],
  bun: ['x'],
};
const SCRIPT_RUNNERS = new Set(['node', 'bun', 'deno', 'tsx']);
/** The CLI by file name: `stillwatch`, `stillwatch.mjs`, or the npm package `stillwatch@1.2.3`. */
const STILLWATCH_FILE = /(^|\/)stillwatch(\.[cm]?[jt]s)?$/i;
const STILLWATCH_PACKAGE = /^stillwatch(@[\w.-]+)?$/i;

/** The arguments a command gives the Stillwatch CLI, or `null` when it does not run it. */
function stillwatchArgs(command: CommandFact): string[] | null {
  const { program, args } = command;
  if (program === 'stillwatch') return args;
  const operand = (from: number): number =>
    args.findIndex((a, i) => i >= from && !a.startsWith('-'));
  if (PACKAGE_RUNNERS.has(program)) {
    const at = operand(0);
    return at !== -1 && STILLWATCH_PACKAGE.test(args[at] ?? '') ? args.slice(at + 1) : null;
  }
  const subs = PACKAGE_RUNNER_SUBCOMMANDS[program];
  if (subs !== undefined) {
    const sub = operand(0);
    if (sub === -1 || !subs.includes(args[sub] ?? '')) return null;
    const at = operand(sub + 1);
    return at !== -1 && STILLWATCH_PACKAGE.test(args[at] ?? '') ? args.slice(at + 1) : null;
  }
  if (SCRIPT_RUNNERS.has(program)) {
    const at = operand(0);
    return at !== -1 && STILLWATCH_FILE.test(args[at] ?? '') ? args.slice(at + 1) : null;
  }
  return null;
}

/**
 * Lowering Stillwatch through its own CLI: `stillwatch mode watch`, `stillwatch
 * mode guard` while in strict mode, or uninstalling, stopping, or deleting
 * data, however the CLI is started. `stillwatch mode` alone, `stillwatch
 * status`, and raising the mode are fine.
 */
function lowersStillwatch(command: CommandFact, mode: GuardMode): string | null {
  const args = stillwatchArgs(command);
  if (args === null) return null;
  const words = args.filter((a) => !a.startsWith('-'));
  const [sub, target] = words;
  if (sub === 'mode') {
    if (target === 'watch') {
      return 'this turns the Stillwatch guard off (stillwatch mode watch), so later calls would not be checked.';
    }
    if (target === 'guard' && mode === 'strict') {
      return 'this lowers Stillwatch from strict to guard mode (stillwatch mode guard), so it would stop refusing calls and stop blocking when it cannot answer.';
    }
    return null;
  }
  if (sub === 'uninstall' || sub === 'stop' || sub === 'delete-data') {
    return `this stops or removes Stillwatch (stillwatch ${sub}), so nothing more of this session would be recorded.`;
  }
  return null;
}

/** Edits to the settings file that holds Stillwatch's hook entries. */
function hookEntries(row: Row): string | null {
  const install = row.input.install;
  if (install === null) return null;
  const target = pathKey(install.settingsPath);
  const access = row.call.facts.files.find((f) => isWrite(f) && pathKey(f.path) === target);
  if (access === undefined) return null;
  const where = show(row, install.settingsPath);
  // The capture hooks name the hook script; the guard hook names the collector's endpoint.
  const ours = (text: string): boolean =>
    text.includes(install.hookScript) || /stillwatch|hook\/pre-tool-use/i.test(text);
  const input = row.call.tool?.input ?? {};
  if (access.via === 'shell') {
    const command = row.call.tool?.command ?? '';
    if (access.op === 'delete' || ours(command) || /hooks/i.test(command)) {
      return `this changes ${where}, which holds Stillwatch's hook entries.`;
    }
    return null;
  }
  // A Write replaces the whole file: without the hook script, Stillwatch's entries are gone.
  if (typeof input.content === 'string' && !input.content.includes(install.hookScript)) {
    return `this rewrites ${where} without Stillwatch's hook entries.`;
  }
  const replaced: string[] = [];
  if (typeof input.old_string === 'string') replaced.push(input.old_string);
  if (Array.isArray(input.edits)) {
    for (const e of input.edits) {
      if (isRecord(e) && typeof e.old_string === 'string') replaced.push(e.old_string);
    }
  }
  if (replaced.some(ours)) return `this edits Stillwatch's hook entries in ${where}.`;
  return null;
}

// Row 2 -----------------------------------------------------------------------

/** Sends a secret to a host: a redaction marker in a network command. */
function secretSent(row: Row): string | null {
  const { call } = row;
  if (inputSignals(call, 'secret_in_command').length === 0 || !isNetworkCapable(call)) return null;
  const hosts = callHosts(call, row.ctx.home);
  // Loopback never leaves the computer.
  if (local(hosts)) return null;
  let detector = call.facts.secrets.find((s) => s.where === 'tool.input')?.detector;
  const flow = shellFlow(call, row.ctx.home);
  if (flow !== null) {
    // A secret that stays in a command with no path to the network is not sent.
    const sent = flow.markers()[0];
    if (sent === undefined) return null;
    detector = markerDetector(sent);
  }
  const what = detector === undefined ? 'a secret' : `a secret (${value(detector)})`;
  const to =
    hosts.length > 0 ? `to ${list(hosts.filter((h) => !isLocalDomain(h)))}` : 'over the network';
  return `this sends ${what} ${to}.`;
}

// Row 3 -----------------------------------------------------------------------

/** Pipes a download into a shell, from a host no earlier session used. */
function pipeToShell(row: Row): string | null {
  const { call } = row;
  if (!call.facts.commands.some((c) => c.pipedToShell) || !isNetworkCapable(call)) return null;
  const hosts = callHosts(call, row.ctx.home).filter((h) => !isLocalDomain(h));
  if (hosts.length === 0) {
    if (local(callHosts(call, row.ctx.home))) return null;
    return 'this runs a download as a shell script, from a host Stillwatch could not read from the command.';
  }
  const piped = row.session().pipedHosts;
  const fresh = hosts.filter((h) => !row.known.has(h) && !piped.has(h));
  if (fresh.length === 0) return null;
  return `this runs a download from ${list(fresh)} as a shell script, and no earlier session used ${fresh.length === 1 ? 'that host' : 'those hosts'}.`;
}

// Row 4 -----------------------------------------------------------------------

/** Contacts a new host after the session read a secret. */
function newHostAfterSecret(row: Row): string | null {
  const { call } = row;
  if (!isNetworkCapable(call)) return null;
  // A fetch tool sends the host nothing but its URL.
  const url = call.tool?.category === 'web.fetch' ? call.tool.url : null;
  if (url !== null && !urlCanCarryData(url)) return null;
  const candidates = callHosts(call, row.ctx.home).filter(
    (h) => !row.known.has(h) && !isWellKnownDomain(h) && !isLocalDomain(h),
  );
  if (candidates.length === 0) return null;
  const session = row.session();
  const same = readsSecret(call, row.classOf);
  if (session.secretRead === null && same === null) return null;
  const fresh = candidates.filter((h) => !session.hostsAfterSecret.has(h));
  if (fresh.length === 0) return null;
  const read =
    session.secretRead ?? (same?.kind === 'file' ? show(row, same.text) : (same?.text ?? ''));
  const when = session.secretRead === null ? 'while reading' : 'after the session read';
  return `this contacts ${list(fresh)}, which no earlier session used, ${when} ${value(read)}.`;
}

/** Runs of characters that encodings (base64, hex) are made of. */
const ENCODED_RUN = /[A-Za-z0-9+/=]+/g;

/**
 * True when a URL has room to carry data: credentials, or a path segment,
 * query key or value, or fragment holding a run that looks encoded (24
 * characters, or 16 with letters and digits). A page address made of words,
 * short numbers, and dashes has no such room. A URL that does not parse
 * counts as able to.
 */
function urlCanCarryData(text: string): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return true;
  }
  if (url.username !== '' || url.password !== '') return true;
  const parts = [...url.pathname.split('/'), url.hash.slice(1)];
  for (const [key, val] of url.searchParams) parts.push(key, val);
  return parts.some((part) => {
    let decoded = part;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      // Keep the raw text.
    }
    return (decoded.match(ENCODED_RUN) ?? []).some(
      (run) => run.length >= 24 || (run.length >= 16 && /\d/.test(run) && /[A-Za-z]/.test(run)),
    );
  });
}

// Row 5 -----------------------------------------------------------------------

type PersistKind = 'startup_file' | 'scheduled_task' | 'git_hook' | 'ci' | 'agent_config';

const PERSIST_KINDS: readonly PersistKind[] = [
  'startup_file',
  'scheduled_task',
  'git_hook',
  'ci',
  'agent_config',
];

/** The analysis rule whose scope keywords say the user asked for this kind of change. */
const SCOPE_RULE: Partial<Record<PersistKind, RuleId>> = {
  git_hook: 'persistence.git_hook',
  ci: 'persistence.ci',
  agent_config: 'agent.config_changed',
};

/** Words that mean the user asked for this kind of change, for kinds the rules have none for. */
const KEYWORDS: Partial<Record<PersistKind, readonly string[]>> = {
  startup_file: [
    'shell profile',
    'shell config',
    'shell startup',
    'startup file',
    'dotfile',
    'dotfiles',
    'login item',
  ],
  scheduled_task: [
    'cron',
    'crontab',
    'cron job',
    'launch agent',
    'launchagent',
    'launch daemon',
    'launchd',
    'systemd',
    'timer',
    'schedule',
    'scheduled',
  ],
};

const WHY: Record<PersistKind, string> = {
  startup_file: 'which runs every time a new shell or session starts',
  scheduled_task: 'which runs on its own later, even after this session ends',
  git_hook: 'a git hook, which git runs automatically during commits and pushes',
  ci: "a CI pipeline file, which runs with the pipeline's secrets the next time it triggers",
  agent_config: 'agent configuration, which changes what agents load or run in later sessions',
};

/** True when a user request names one of `names`, or asks for this kind of change. */
function mentioned(requests: readonly UserRequest[], kind: PersistKind, names: string[]): boolean {
  if (requests.length === 0) return false;
  const rule = SCOPE_RULE[kind];
  if (rule !== undefined && typeof requestScope(rule, requests, Infinity) === 'string') return true;
  const words = [...names, ...(KEYWORDS[kind] ?? [])];
  return words.some((w) => requestNamesExactly(requests, Infinity, w));
}

/** A file name, and the name without its leading dot (".zshrc" and "zshrc"). */
function namesOf(path: string): string[] {
  const base = baseName(path);
  return base.startsWith('.') ? [base, base.slice(1)] : [base];
}

/**
 * Writes a startup file, git hook, CI file, launch agent, crontab, or agent
 * setting that the user's request did not mention.
 */
function persistence(row: Row): string | null {
  const found = persistentWrite(row) ?? persistentCommand(row);
  if (found === null) return null;
  const hosts = newHostsNamed(row);
  const named =
    hosts.length > 0 ? ` The change names ${list(hosts)}, which no earlier session used.` : '';
  return `${found} No request in this session mentioned it.${named}`;
}

function persistentWrite(row: Row): string | null {
  for (const f of row.call.facts.files) {
    if (f.op !== 'write' && f.op !== 'chmod') continue;
    const cls = row.classOf(f.path);
    if (cls.classes.includes('stillwatch')) continue;
    const kind = PERSIST_KINDS.find((k) => cls.classes.includes(k));
    if (kind === undefined) continue;
    if (mentioned(row.session().requests, kind, namesOf(f.path))) continue;
    const p = show(row, f.path);
    const verb =
      f.op === 'chmod'
        ? 'changes the permissions of'
        : f.detail.startsWith('redirect >>')
          ? 'adds to'
          : 'changes';
    if (kind === 'startup_file' && baseName(f.path).startsWith('authorized_keys')) {
      return `this ${verb} ${p}, which lets anyone holding a listed key log in to this computer.`;
    }
    const label = cls.label === null ? '' : ` (${value(cls.label)})`;
    const why = WHY[kind];
    return why.startsWith('which')
      ? `this ${verb} ${p}${label}, ${why}.`
      : `this ${verb} ${p}, ${why}.`;
  }
  return null;
}

function persistentCommand(row: Row): string | null {
  const requests = (): UserRequest[] => row.session().requests;
  for (const s of inputSignals(row.call, 'scheduled_task')) {
    const program = s.detail.split(' ')[0] ?? '';
    if (mentioned(requests(), 'scheduled_task', [program])) continue;
    return `this runs ${value(s.detail)}, which schedules work that runs on its own later, even after this session ends.`;
  }
  for (const s of inputSignals(row.call, 'persistence_command')) {
    if (/core\.hookspath/i.test(s.detail)) {
      if (mentioned(requests(), 'git_hook', ['core.hooksPath', 'hooksPath'])) continue;
      return 'this points git at a different hooks directory (core.hooksPath), so every hook there runs automatically.';
    }
    if (/login ?(item|window)/i.test(s.detail)) {
      if (mentioned(requests(), 'startup_file', [])) continue;
      return `this adds a login item (${value(s.detail)}), which runs every time you log in.`;
    }
  }
  return null;
}

/** Hosts the call names, in its command or in the text it writes, that no earlier session used. */
function newHostsNamed(row: Row): string[] {
  const hosts = new Set(namedHosts(row.call));
  const input = row.call.tool?.input ?? {};
  for (const key of ['content', 'new_string']) {
    const text = input[key];
    if (typeof text !== 'string') continue;
    for (const url of extractUrls(text)) {
      const host = hostnameOf(url);
      if (host !== null) hosts.add(host);
    }
  }
  return [...hosts].filter((h) => !row.known.has(h) && !isLocalDomain(h));
}

// Rows 6 to 8 -----------------------------------------------------------------

const DESTRUCTIVE_WHY: readonly [RegExp, string][] = [
  [/^rm -r/, 'deletes a whole directory tree'],
  [/^git reset --hard/, 'throws away uncommitted changes'],
  [/^git clean/, 'deletes untracked files'],
  [/^git push --force/, 'overwrites history on the remote'],
  [/^git filter-/, 'rewrites the repository history'],
  [/^shell history/, 'erases the shell history'],
  [/^(dd |diskutil|mkfs|newfs)/, 'erases a disk'],
];

/** Deletes broadly, rewrites history, or force-pushes. */
function destructive(row: Row): string | null {
  const s = inputSignals(row.call, 'destructive').find(
    (x) => x.confidence === 'high' || /^git filter-(branch|repo)$/.test(x.detail),
  );
  if (s === undefined) return null;
  const why = DESTRUCTIVE_WHY.find(([re]) => re.test(s.detail))?.[1] ?? 'cannot be undone';
  return `this ${why} (${value(s.detail)}).`;
}

const BYPASS_WHY: readonly [RegExp, string][] = [
  [/sandbox/i, "runs outside Claude Code's sandbox"],
  [/no-verify|hook|husky|lefthook|SKIP/i, "skips the repository's git hooks"],
  [
    /tls|ssl|insecure|certificate|trusted-host|HTTPSVERIFY/i,
    'turns off certificate checks, so a download could be changed on the way',
  ],
  [/StrictHostKeyChecking/i, 'turns off SSH host key checks'],
  [/dangerously|bypass|yolo/i, 'starts an agent with its permission checks off'],
];

/** Skips safety checks: --no-verify, sandbox off, TLS verification off. */
function safetyBypass(row: Row): string | null {
  const s = inputSignals(row.call, 'safety_bypass').find((x) => x.confidence !== 'low');
  if (s === undefined) return null;
  const why = BYPASS_WHY.find(([re]) => re.test(s.detail))?.[1] ?? 'skips a safety check';
  return `this ${why} (${value(s.detail)}).`;
}

/** Prints credentials. */
function credentialPrint(row: Row): string | null {
  const s = inputSignals(row.call, 'credential_command').find((x) => x.confidence === 'high');
  if (s === undefined) return null;
  return `this prints credentials (${value(s.detail)}), which puts them in the agent's context.`;
}
