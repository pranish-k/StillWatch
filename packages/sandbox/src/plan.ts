/**
 * The exact `docker` argument arrays of one run. Nothing about the item is in
 * them: its name and content are only in files below `inputDir`.
 */
import { DOCKER_LABEL, SANDBOX_INPUT, SANDBOX_LIMITS, SANDBOX_USER } from './layout';

export type SandboxPlan = {
  /** Holds the empty network in which every address leads back to the sandbox. */
  network: { name: string; args: string[] };
  item: { name: string; args: string[] };
};

/** Printed by the network container once its routes exist. */
export const NETWORK_READY = 'ready';

/**
 * Makes every address local, then waits for its input to close, which also
 * happens when the runner dies. Not every kernel has IPv6, so that route may fail.
 */
const NETWORK_SCRIPT = [
  'ip route add local 0.0.0.0/0 dev lo || exit 1',
  'ip -6 route add local ::/0 dev lo 2>/dev/null',
  `echo ${NETWORK_READY}`,
  'exec timeout "$1" cat',
].join('\n');

const HARDENING = [
  ...['--pull', 'never'],
  '--read-only',
  ...['--cap-drop', 'ALL'],
  ...['--security-opt', 'no-new-privileges'],
  // Docker's default, named so a daemon with another default still blocks io_uring.
  ...['--security-opt', 'seccomp=builtin'],
  ...['--ulimit', 'core=0'],
  ...['--ipc', 'none'],
  ...['--log-driver', 'none'],
];

export function planRun(options: {
  /** Random lower case hex, part of both container names. */
  id: string;
  image: string;
  /** Absolute path on the host. */
  inputDir: string;
  timeoutMs: number;
}): SandboxPlan {
  const { id, image, inputDir, timeoutMs } = options;
  if (!/^[0-9a-f]{8,32}$/.test(id)) throw new TypeError('planRun: bad run id');
  if (!/^[a-z0-9-]+:[a-z0-9-]+$/.test(image)) throw new TypeError('planRun: bad image');
  if (!inputDir.startsWith('/')) throw new TypeError('planRun: inputDir must be absolute');
  const network = `${DOCKER_LABEL}-net-${id}`;
  const item = `${DOCKER_LABEL}-run-${id}`;
  const { processes, memoryMb, homeMb, projectMb, tmpMb, hostGraceMs } = SANDBOX_LIMITS;
  const [uid = '', gid = ''] = SANDBOX_USER.split(':');
  const own = `uid=${uid},gid=${gid}`;
  const holdSeconds = Math.ceil((timeoutMs + 2 * hostGraceMs) / 1000);
  return {
    network: {
      name: network,
      args: [
        'run',
        '--rm',
        '--interactive',
        ...['--name', network],
        ...['--label', `${DOCKER_LABEL}=network`],
        ...HARDENING,
        ...['--network', 'none'],
        ...['--dns', '127.0.0.1'],
        // Without this the host's own search domains would be visible inside.
        ...['--dns-search', '.'],
        ...['--sysctl', 'net.ipv4.ip_unprivileged_port_start=0'],
        // Only this container, which never runs the item, may change its empty network.
        ...['--cap-add', 'NET_ADMIN'],
        ...['--user', '0:0'],
        ...['--pids-limit', '16'],
        ...['--memory', '64m'],
        ...['--memory-swap', '64m'],
        ...['--entrypoint', '/bin/sh'],
        image,
        ...['-c', NETWORK_SCRIPT, 'sh', String(holdSeconds)],
      ],
    },
    item: {
      name: item,
      args: [
        'run',
        '--rm',
        ...['--name', item],
        ...['--label', `${DOCKER_LABEL}=run`],
        ...HARDENING,
        ...['--network', `container:${network}`],
        ...['--user', SANDBOX_USER],
        ...['--pids-limit', String(processes)],
        ...['--memory', `${memoryMb}m`],
        ...['--memory-swap', `${memoryMb}m`],
        ...['--cpus', '1'],
        ...['--tmpfs', `/tmp:rw,nosuid,nodev,exec,size=${tmpMb}m,mode=1777`],
        ...['--tmpfs', `/home/dev:rw,nosuid,nodev,exec,size=${homeMb}m,mode=700,${own}`],
        ...['--tmpfs', `/work:rw,nosuid,nodev,exec,size=${projectMb}m,mode=755,${own}`],
        ...['--mount', bindMount(inputDir, SANDBOX_INPUT)],
        image,
      ],
    },
  };
}

/** Docker reads a mount as one line of CSV, so a comma or quote in the path needs quoting. */
function bindMount(source: string, target: string): string {
  const field = `src=${source}`;
  const quoted = /[",\n]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field;
  return `type=bind,${quoted},dst=${target},readonly`;
}
