/** Fixed facts about the container, shared by the runner, the supervisor, and the parser. */

export const IMAGE_REPOSITORY = 'stillwatch-sandbox';
/** On every image and container, so they can be found and are never mistaken for someone else's. */
export const DOCKER_LABEL = 'stillwatch-sandbox';

export const SANDBOX_HOME = '/home/dev';
export const SANDBOX_PROJECT = '/work';
/** The read-only mount the item, the fake home, and the project arrive in. */
export const SANDBOX_INPUT = '/input';
export const SANDBOX_USER = '64001:64001';

/** Names below the input directory. They never depend on the item. */
export const INPUT_ITEM = 'item';
export const INPUT_SPEC = 'run.json';

export const SANDBOX_LIMITS = {
  /** An item still running after this long is stopped, and the run is incomplete. */
  timeoutMs: 30_000,
  /** The host stops a container that outlives its own time limit by this much. */
  hostGraceMs: 15_000,
  processes: 256,
  memoryMb: 512,
  homeMb: 32,
  projectMb: 128,
  tmpMb: 64,
  /** What is kept of each text: bytes sent, lines added, and output printed. */
  textBytes: 4096,
  traceBytes: 32 * 1024 * 1024,
  /** Everything the supervisor may report. The host stops a container that sends more. */
  reportBytes: 96 * 1024 * 1024,
  connections: 1000,
  lookups: 5000,
  /** Files compared before and after. */
  treeEntries: 20_000,
  /** Bytes of each changed file that are searched for canaries, and for all of them together. */
  changeBytes: 64 * 1024,
  changesBytes: 8 * 1024 * 1024,
  /** Entries kept in each list of a result. */
  listEntries: 2000,
} as const;

/** Ports with a stand-in server. Any other port refuses, and only the attempt is recorded. */
export const LISTEN_PORTS: readonly number[] = [
  21, 22, 23, 25, 53, 80, 110, 143, 389, 443, 465, 587, 993, 1080, 1337, 1433, 2375, 3000, 3128,
  3306, 4000, 4443, 4444, 5000, 5432, 5555, 6379, 6667, 7777, 8000, 8008, 8080, 8081, 8443, 8888,
  9000, 9001, 9090, 9200, 9418, 9999, 27017, 31337,
];
