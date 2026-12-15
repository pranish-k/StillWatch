/** `stillwatch sandbox` with a stand-in `docker`, for what happens when Docker is missing or fails. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRedactor } from '@stillwatch/redaction';
import { CANARY_NAMES, canaryMarker } from '@stillwatch/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, type CliDeps } from '../src/main';

let root: string;
let bin: string;
let stillwatchHome: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stillwatch-cli-sandbox-')));
  bin = join(root, 'bin');
  stillwatchHome = join(root, 'stillwatch');
  mkdirSync(bin);
  mkdirSync(join(root, 'dist/sandbox'), { recursive: true });
  writeFileSync(join(root, 'dist/sandbox/Dockerfile'), 'FROM scratch\n');
  writeFileSync(join(root, 'dist/sandbox/supervisor.mjs'), '// supervisor\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

type Answer = { code?: number; out?: string; err?: string };

/**
 * Puts a `docker` on PATH that logs its arguments and gives the first answer
 * whose key its arguments start with. `built` images are the ones that exist.
 */
function fakeDocker(answers: Record<string, Answer>, built: string[] = []): void {
  writeFileSync(join(root, 'answers.json'), JSON.stringify(answers));
  writeFileSync(join(root, 'built'), built.map((tag) => `${tag}\n`).join(''));
  const program = `#!${process.execPath}
const fs = require('node:fs');
const root = ${JSON.stringify(root)};
const args = process.argv.slice(2);
const line = args.join(' ');
fs.appendFileSync(root + '/log', JSON.stringify(args) + '\\n');
const built = () => fs.readFileSync(root + '/built', 'utf8').split('\\n').filter(Boolean);
const answers = JSON.parse(fs.readFileSync(root + '/answers.json', 'utf8'));
const key = Object.keys(answers).find((k) => line.startsWith(k) || (k === 'run item' && line.includes('-run-')));
const say = ({ code = 0, out = '', err = '' }) => {
  process.stdout.write(out);
  process.stderr.write(err);
  process.exitCode = code;
};
if (key) say(answers[key]);
else if (args[0] === 'version') say({ out: '29.0.0 linux/arm64\\n' });
else if (line.startsWith('image inspect')) {
  say(built().includes(args.at(-1)) ? { out: '1000000\\n' } : { code: 1, err: 'No such image' });
} else if (line.startsWith('image ls')) say({ out: built().map((t) => t.split(':')[1]).join('\\n') });
else if (args[0] === 'build' || line.startsWith('buildx build')) {
  fs.appendFileSync(root + '/built', args[args.indexOf('--tag') + 1] + '\\n');
  say({ out: 'Step 1/1 : FROM scratch\\n' });
} else if (args[0] === 'run' && args.includes('--interactive')) {
  process.stdout.write('ready\\n');
  process.stdin.resume();
} else say({});
`;
  writeFileSync(join(bin, 'docker'), program, { mode: 0o755 });
}

const dockerCalls = (): string[][] =>
  readFileSync(join(root, 'log'), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as string[]);

async function sandbox(
  args: string[],
  extra: Partial<CliDeps> = {},
): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await main(['sandbox', ...args], {
    stdout: { write: (text) => (out += text), isTTY: false },
    stderr: { write: (text) => (err += text), isTTY: false },
    env: { HOME: root, STILLWATCH_HOME: stillwatchHome, PATH: bin },
    home: root,
    cwd: root,
    cliPath: join(root, 'dist/stillwatch.mjs'),
    platform: 'darwin',
    waitForShutdown: () => new Promise(() => undefined),
    ...extra,
  });
  return { code, out, err };
}

const runDirs = (): string[] => {
  const path = join(stillwatchHome, 'sandbox');
  return existsSync(path) ? readdirSync(path) : [];
};

describe('stillwatch sandbox setup', () => {
  it('says what to install when Docker is missing', async () => {
    const mac = await sandbox(['setup']);
    expect(mac.code).toBe(1);
    expect(mac.err).toContain("'docker' was not found on PATH");
    expect(mac.err).toContain('brew install colima docker');
    const linux = await sandbox(['setup'], { platform: 'linux' });
    expect(linux.err).toContain('https://docs.docker.com/engine/install');
  });

  it('says how to start Docker when it does not answer, with its message made safe', async () => {
    fakeDocker({ version: { code: 1, err: 'Cannot connect \x1b[31mto the daemon\n' } });
    const r = await sandbox(['setup']);
    expect(r.code).toBe(1);
    expect(r.err).toContain("run 'colima start'");
    expect(r.err).toContain('Cannot connect ?[31mto the daemon');
    expect(r.err).not.toContain('\x1b');
  });

  it('refuses Docker with Windows containers', async () => {
    fakeDocker({ version: { out: '29.0.0 windows/amd64\n' } });
    expect((await sandbox(['setup'])).err).toContain('needs Docker with Linux containers');
  });

  it('explains a missing builder', async () => {
    fakeDocker({
      'buildx version': { code: 1 },
      build: { code: 1, err: 'ERROR: BuildKit is enabled but the buildx component is missing\n' },
    });
    const r = await sandbox(['setup']);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Run 'brew install docker-buildx'");
  });

  it("shows the end of Docker's output when the build fails", async () => {
    fakeDocker({ 'buildx build': { code: 1, err: 'noise\nE: Unable to fetch some archives\n' } });
    const r = await sandbox(['setup']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('Docker could not build the sandbox image');
    expect(r.err).toContain('Unable to fetch some archives');
  });

  it('never says the sandbox works when the self-check shows nothing', async () => {
    fakeDocker({ 'run item': {} });
    const r = await sandbox(['setup']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('The sandbox does not work here.');
    expect(r.out).toContain('INCOMPLETE');
    expect(r.out).not.toContain('The sandbox works.');
    expect(runDirs()).toEqual([]);
  });

  it('builds again only when the image files change', async () => {
    fakeDocker({ 'run item': {} });
    const builds = (): number => dockerCalls().filter((args) => args[1] === 'build').length;
    await sandbox(['setup']);
    await sandbox(['setup']);
    expect(builds()).toBe(1);
    writeFileSync(join(root, 'dist/sandbox/supervisor.mjs'), '// changed\n');
    await sandbox(['setup']);
    expect(builds()).toBe(2);
    const tags = readFileSync(join(root, 'built'), 'utf8').trimEnd().split('\n');
    expect(new Set(tags).size).toBe(2);
  });

  it('touches only its own images', async () => {
    fakeDocker({ 'run item': {} });
    await sandbox(['setup']);
    for (const args of dockerCalls()) {
      expect(args.join(' ')).not.toMatch(/prune|--all|\bstop\b|system|context/);
      if (args[0] === 'image') expect(args.at(-1)).toMatch(/^stillwatch-sandbox/);
    }
  });

  it('refuses a build without its image files', async () => {
    fakeDocker({});
    rmSync(join(root, 'dist/sandbox'), { recursive: true });
    expect((await sandbox(['setup'])).err).toContain('missing its sandbox image files');
  });

  it('stops on Ctrl-C with the conventional exit code and leaves nothing behind', async () => {
    fakeDocker({});
    const r = await sandbox(['setup'], { waitForShutdown: () => Promise.resolve('SIGINT') });
    expect(r.code).toBe(130);
    expect(runDirs()).toEqual([]);
  });

  it('rejects unknown actions and extra arguments', async () => {
    expect((await sandbox([])).code).toBe(2);
    expect((await sandbox(['destroy'])).err).toContain("unknown action 'destroy'");
    expect((await sandbox(['setup', 'extra'])).code).toBe(2);
  });
});

describe('a run', () => {
  beforeEach(() => {
    writeFileSync(join(root, 'x.sh'), '#!/bin/sh\n');
  });

  it('needs the image first', async () => {
    fakeDocker({});
    const r = await sandbox(['try', 'x.sh']);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Run 'stillwatch sandbox setup' first");
  });

  it("is refused, not reported as clean, when Docker's own start fails", async () => {
    fakeDocker({ 'run item': { code: 125, err: 'docker: bind source path does not exist: /x\n' } });
    await sandbox(['setup']);
    const r = await sandbox(['try', 'x.sh']);
    expect(r.code).toBe(1);
    expect(r.err).toContain("share that folder with Docker's virtual machine");
    expect(runDirs()).toEqual([]);
  });

  it("fails clearly when the sandbox's network does not start", async () => {
    fakeDocker({ 'run item': {} });
    await sandbox(['setup']);
    fakeDocker(
      { 'run --rm --interactive': { code: 125, err: 'docker: no such sysctl\n' } },
      readFileSync(join(root, 'built'), 'utf8').trimEnd().split('\n'),
    );
    const r = await sandbox(['try', 'x.sh']);
    expect(r.code).toBe(1);
    expect(r.err).toContain("could not start the sandbox's network");
    expect(r.err).toContain('no such sysctl');
    expect(runDirs()).toEqual([]);
  });

  it('removes what a killed run left behind, and nothing else', async () => {
    fakeDocker({ 'run item': {} });
    const runs = join(stillwatchHome, 'sandbox');
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    for (const name of ['run-0123456789abcdef', 'run-fedcba9876543210', 'notes']) {
      mkdirSync(join(runs, name), { recursive: true });
      if (name !== 'run-fedcba9876543210') utimesSync(join(runs, name), old, old);
    }
    await sandbox(['setup']);
    expect(runDirs().sort()).toEqual(['notes', 'run-fedcba9876543210']);
  });
});

it('leaves canary markers readable after redaction', () => {
  const redactor = createRedactor({ fingerprintKey: new Uint8Array(32) });
  for (const name of CANARY_NAMES) {
    const marker = canaryMarker(name);
    for (const text of [marker, `TOKEN=${marker}`, `token: "${marker}"`, `--password ${marker}`]) {
      expect(redactor.redactJson({ text }).value).toEqual({ text });
    }
  }
});
