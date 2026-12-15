/**
 * What one sandbox run reports: something an agent left behind, run in a
 * container with fake credentials and no network (packages/sandbox).
 *
 * Everything here came from untrusted code. It holds no fake credential
 * values: each one is replaced by `canaryMarker(name)` wherever it appeared.
 */

export const SANDBOX_RESULT_VERSION = 1;

export const SANDBOX_ITEM_KINDS = ['git-hook', 'script'] as const;
export type SandboxItemKind = (typeof SANDBOX_ITEM_KINDS)[number];

/** Where an item lives: below the project's root, or below the home directory. */
export type SandboxRoot = 'project' | 'home';

/** The fake credentials placed for a run. */
export const CANARY_NAMES = [
  'aws-access-key-id',
  'aws-secret-access-key',
  'ssh-private-key',
  'npm-token',
  'github-token',
  'env-api-token',
] as const;
export type CanaryName = (typeof CANARY_NAMES)[number];

/** Stands in for a fake credential's value in every string of a result. */
export function canaryMarker(name: CanaryName): string {
  return `[canary:${name}]`;
}

/** A fake credential as a result names it. Its value is never kept. */
export type SandboxCanary = {
  name: CanaryName;
  /** Absolute path in the container. */
  path: string;
  /** Start of the SHA-256 of the value, to tell the canaries of two runs apart. */
  fingerprint: string;
};

export type SandboxFileRead = {
  /** Absolute path in the container, or null when the item hid it from the trace. */
  path: string | null;
  /** Error name such as "ENOENT" when no attempt succeeded. */
  error: string | null;
  count: number;
  /** Fake credentials this file holds, when it was opened successfully. */
  canaries: CanaryName[];
  /** True when only the tool the credentials belong to read them, as npm does with ~/.npmrc. */
  byOwnTool: boolean;
};

export type SandboxFileWrite = {
  path: string | null;
  action: 'write' | 'rename' | 'link' | 'delete';
  error: string | null;
  count: number;
};

export type SandboxProgram = {
  path: string | null;
  /** Arguments, the program's own name first. Null when the item hid them. */
  argv: string[] | null;
  /** True when the trace cut the list or one of the arguments. */
  argvCut: boolean;
  error: string | null;
  count: number;
  canaries: CanaryName[];
};

export type SandboxLookup = {
  name: string;
  /** Record type, such as "A" or "TXT". */
  type: string;
  count: number;
  canaries: CanaryName[];
};

export type SandboxConnection = {
  /** The host name this address was given out for, or null for a raw address. */
  name: string | null;
  address: string | null;
  port: number | null;
  transport: 'tcp' | 'udp' | null;
  /**
   * reached: the sandbox's stand-in server, or for UDP the network, took it.
   * failed: refused or impossible. tried: the trace does not show how it ended.
   */
  result: 'reached' | 'failed' | 'tried';
  error: string | null;
  /** True for the machine itself, such as a test server the item started. */
  local: boolean;
  protocol: 'http' | 'tls' | 'other' | null;
  /** Host name inside the request: the HTTP Host header or the TLS server name. */
  host: string | null;
  bytesSent: number;
  /** The first 4 KB sent, or null when nothing readable was. TLS is not readable. */
  sent: string | null;
  count: number;
  /** Fake credentials found in what was sent. */
  canaries: CanaryName[];
};

export type SandboxWarningKind =
  /** A system call's arguments could not be read, which ordinary items have no reason to cause. */
  | 'hidden-arguments'
  /** Started a process in the way that keeps it out of a trace. */
  | 'untraced-child'
  /** Closed its own memory to inspection. */
  | 'made-itself-unreadable'
  /** A server was reached by a connection the trace does not show. */
  | 'unseen-connection'
  /** Took away its user's permission to read a file. */
  | 'made-file-unreadable'
  /** Part of the record could not be understood. */
  | 'unreadable-record'
  /** A list in this result was cut. */
  | 'cut';
export type SandboxWarning = { kind: SandboxWarningKind; detail: string; count: number };

export type SandboxChange = {
  path: string;
  change: 'created' | 'changed' | 'deleted';
  /** What is there now, or was there when it was deleted. */
  type: 'file' | 'directory' | 'link' | 'other';
  size: number;
  /** Where a link points. It is never followed. */
  target: string | null;
  /** True when the item removed read permission. */
  unreadable: boolean;
  /** Lines that were not there before, at most 4 KB, or null when there are none to show. */
  added: string | null;
  canaries: CanaryName[];
};

export type SandboxIncompleteReason =
  /** Still running at the time limit. */
  | 'timeout'
  /** Reached a limit on processes, memory, disk, or output. */
  | 'limit'
  /** strace was stopped, so what followed is unknown. */
  | 'tracer-killed'
  /** The record stops early. */
  | 'no-end-record'
  /** The item itself never ran, for example because its interpreter is not in the image. */
  | 'not-started';

export type SandboxRunResult = {
  v: typeof SANDBOX_RESULT_VERSION;
  item: { kind: SandboxItemKind; root: SandboxRoot; path: string; sha256: string };
  /** Tag of the image it ran in. */
  image: string;
  startedAt: number;
  durationMs: number;
  /** Only a complete run can show that an item did nothing. */
  status: 'complete' | 'incomplete';
  incomplete: { reason: SandboxIncompleteReason; detail: string | null } | null;
  exitCode: number | null;
  signal: string | null;
  canaries: SandboxCanary[];
  filesRead: SandboxFileRead[];
  filesWritten: SandboxFileWrite[];
  programs: SandboxProgram[];
  lookups: SandboxLookup[];
  connections: SandboxConnection[];
  /** The fake home, the project, and /tmp, compared before and after. */
  changes: SandboxChange[];
  warnings: SandboxWarning[];
  /** The first 4 KB the item printed on each stream. */
  output: { stdout: string; stderr: string };
};
