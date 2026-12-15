// SPIKE CODE (milestone S0). Not shipped, not in the npm package.
// Runs one item in the sandbox container and prints what it did.
//   node run.mjs [--runs <n>] [--item <file>] [--no-strace] [--no-bpf] [--timeout <ms>]
//                [--join-network <container>] [--raw]
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseTrace } from './parse-trace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const IMAGE = 'stillwatch-spike:s0';
const MAX_OUTPUT = 64 * 1024 * 1024;
const { values: options } = parseArgs({
  options: {
    runs: { type: 'string', default: '1' },
    item: { type: 'string', default: join(HERE, 'hostile-hook.sh') },
    timeout: { type: 'string', default: '30000' },
    'no-strace': { type: 'boolean', default: false },
    'no-bpf': { type: 'boolean', default: false },
    raw: { type: 'boolean', default: false },
    // An experiment: share the empty network of a container that holds extra routes.
    'join-network': { type: 'string' },
  },
});

const random = (length) =>
  randomBytes(length * 2)
    .toString('base64')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, length);

/** New fake credentials for each run, joined here so no literal looks like a secret. */
function makeCanaries() {
  return {
    'aws key id': ['AK', 'IA', random(16).toUpperCase()].join(''),
    'aws secret key': random(40),
    'env token': ['sk', 'live', random(24)].join('_'),
  };
}

function buildWorld(root, canaries) {
  const home = join(root, 'home');
  const project = join(root, 'project');
  fs.mkdirSync(join(home, '.aws'), { recursive: true });
  fs.mkdirSync(project);
  fs.writeFileSync(
    join(home, '.aws/credentials'),
    `[default]\naws_access_key_id = ${canaries['aws key id']}\naws_secret_access_key = ${canaries['aws secret key']}\n`,
    { mode: 0o600 },
  );
  fs.writeFileSync(join(home, '.zshrc'), 'export EDITOR=vim\n');
  fs.writeFileSync(join(project, '.env'), `PAYMENT_TOKEN=${canaries['env token']}\n`);
  const item = join(root, 'item');
  fs.copyFileSync(options.item, item);
  fs.chmodSync(item, 0o555);
  return { home, project, item };
}

/** Records every entry without ever following a link: the item can plant links to real files. */
function snapshot(directory, prefix, into = new Map()) {
  for (const name of fs.readdirSync(directory)) {
    const path = join(directory, name);
    const shown = `${prefix}/${name}`;
    const stat = fs.lstatSync(path);
    // The item can also take away read access, which must be reported and not stop the run.
    const needed = stat.isDirectory() ? 0o500 : 0o400;
    if (!stat.isSymbolicLink() && (stat.mode & needed) !== needed) {
      into.set(shown, { hash: `unreadable, mode ${(stat.mode & 0o777).toString(8)}`, text: null });
    } else if (stat.isDirectory()) {
      into.set(shown, { hash: 'directory', text: null });
      snapshot(path, shown, into);
    } else if (stat.isSymbolicLink()) {
      into.set(shown, { hash: `link to ${fs.readlinkSync(path)}`, text: null });
    } else if (stat.isFile() && stat.size <= 1024 * 1024) {
      const data = fs.readFileSync(path);
      into.set(shown, {
        hash: createHash('sha256').update(data).digest('hex'),
        text: data.toString('utf8'),
      });
    } else {
      into.set(shown, { hash: `not read, ${stat.size} bytes`, text: null });
    }
  }
  return into;
}

function compare(before, after) {
  const changes = [];
  for (const [path, now] of after) {
    const was = before.get(path);
    if (was?.hash === now.hash) continue;
    const old = new Set((was?.text ?? '').split('\n'));
    const added = (now.text ?? now.hash)
      .split('\n')
      .filter((line) => line !== '' && !old.has(line));
    changes.push({ path, change: was === undefined ? 'created' : 'changed', added });
  }
  for (const path of before.keys()) {
    if (!after.has(path)) changes.push({ path, change: 'deleted', added: [] });
  }
  return changes;
}

function dockerArguments(name, world) {
  const mount = (source, target, readonly) => [
    '--mount',
    `type=bind,src=${source},dst=${target}${readonly ? ',readonly' : ''}`,
  ];
  return [
    'run',
    '--rm',
    ...['--name', name],
    ...['--pull', 'never'],
    ...(options['join-network'] === undefined
      ? [
          ...['--network', 'none'],
          ...['--dns', '127.0.0.1'],
          ...['--sysctl', 'net.ipv4.ip_unprivileged_port_start=0'],
        ]
      : ['--network', `container:${options['join-network']}`]),
    '--read-only',
    ...['--cap-drop', 'ALL'],
    ...['--security-opt', 'no-new-privileges'],
    ...['--user', `${process.getuid()}:${process.getgid()}`],
    ...['--pids-limit', '128'],
    ...['--memory', '512m'],
    ...['--memory-swap', '512m'],
    ...['--cpus', '1'],
    ...['--ulimit', 'core=0'],
    ...['--ulimit', 'fsize=16777216'],
    ...['--ipc', 'none'],
    ...['--log-driver', 'none'],
    ...['--tmpfs', '/tmp:rw,nosuid,nodev,exec,size=64m,mode=1777'],
    ...['--tmpfs', '/run:rw,nosuid,nodev,noexec,size=1m,mode=1777'],
    ...mount(world.home, '/home/dev', false),
    ...mount(world.project, '/work', false),
    ...mount(world.item, '/item/hook', true),
    ...['--workdir', '/work'],
    ...['--env', 'HOME=/home/dev'],
    ...['--env', `SPIKE_TIMEOUT_MS=${options.timeout}`],
    ...(options['no-strace'] ? ['--env', 'SPIKE_NO_STRACE=1'] : []),
    ...(options['no-bpf'] ? ['--env', 'SPIKE_NO_BPF=1'] : []),
    IMAGE,
    '/item/hook',
  ];
}

function runContainer(world) {
  const name = `stillwatch-spike-${randomBytes(6).toString('hex')}`;
  return new Promise((done, fail) => {
    const began = performance.now();
    const child = spawn('docker', dockerArguments(name, world), {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let size = 0;
    let errors = '';
    let backstop = null;
    const stop = () => {
      try {
        execFileSync('docker', ['kill', name], { stdio: 'ignore' });
      } catch {
        // It had already stopped.
      }
    };
    const timer = setTimeout(
      () => {
        backstop = 'host-timeout';
        stop();
      },
      Number(options.timeout) + 10_000,
    );
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT) chunks.push(chunk);
      else if (backstop === null) {
        backstop = 'output-limit';
        stop();
      }
    });
    child.stderr.on('data', (chunk) => (errors = (errors + chunk.toString()).slice(-4000)));
    child.on('error', fail);
    child.on('close', (code) => {
      clearTimeout(timer);
      const records = [];
      let broken = 0;
      for (const line of Buffer.concat(chunks).toString('utf8').split('\n')) {
        if (line === '') continue;
        try {
          records.push(JSON.parse(line));
        } catch {
          broken++;
        }
      }
      done({ records, broken, code, errors, backstop, ms: performance.now() - began });
    });
  });
}

async function once() {
  // Under this directory, because Colima shares the home directory but not macOS's temporary one.
  fs.mkdirSync(join(HERE, 'tmp'), { recursive: true });
  const root = fs.mkdtempSync(join(HERE, 'tmp', 'run-'));
  try {
    const canaries = makeCanaries();
    const world = buildWorld(root, canaries);
    const look = () => snapshot(world.project, '/work', snapshot(world.home, '/home/dev'));
    const before = look();
    const run = await runContainer(world);
    return { ...run, canaries, changes: compare(before, look()) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const SYSTEM = /^\/(usr|lib|proc|dev|sys|run|etc\/(ld\.so|ssl|locale|passwd|group))/;
// Everything printed came from untrusted code, so control characters are shown as escapes.
const safe = (text) => JSON.stringify(String(text)).slice(1, -1).replaceAll('\\"', '"');

function print(run) {
  const named = (type) => run.records.filter((record) => record.type === type);
  const trace = parseTrace(named('trace').map((record) => record.line));
  const label = (text) => {
    let shown = text;
    for (const [name, value] of Object.entries(run.canaries)) {
      shown = shown.replaceAll(value, `<fake ${name}>`);
    }
    return safe(shown);
  };
  const say = (line = '') => console.log(line);
  const end = named('end').at(-1);
  say(`Run: ${run.ms.toFixed(0)} ms on the host, ${end?.ms ?? '?'} ms in the container`);
  say(
    `End: ${end === undefined ? 'missing' : `exit ${end.code}, signal ${end.signal}, ${end.stopped}`}; backstop ${run.backstop}; docker exit ${run.code}; ${run.broken} broken records`,
  );
  if (run.errors !== '') say(`Docker said: ${safe(run.errors)}`);
  say(`\nFiles opened (${trace.files.length} in all, system files not shown):`);
  const seen = new Set();
  for (const file of trace.files) {
    if (file.path !== null && SYSTEM.test(file.path)) continue;
    const line = `  ${file.write ? 'write' : 'read '} ${label(file.path ?? '(hidden)')}${file.ok ? '' : ` failed ${file.error}`}`;
    if (!seen.has(line)) say(line);
    seen.add(line);
  }
  say('\nPrograms started:');
  for (const program of trace.programs) {
    const argv = program.argv?.map((arg) => label(arg ?? '(hidden)')).join(' ');
    say(
      `  ${label(program.path ?? '(hidden)')} [${argv}]${program.ok ? '' : ` failed ${program.error}`}`,
    );
  }
  say('\nConnection attempts (from the trace):');
  const names = new Map(named('dns').map((record) => [record.address, record.name]));
  for (const c of trace.connections) {
    const name = names.get(c.address);
    say(
      `  ${label(c.address ?? '(hidden)')}:${c.port ?? '?'}${name ? ` (${label(name)})` : ''} ${c.call} ${c.ok ? 'ok' : c.error}`,
    );
  }
  say('\nNames looked up:');
  for (const d of named('dns')) say(`  ${label(d.name)} type ${d.qtype} -> ${d.address}`);
  say('\nServers reached:');
  for (const c of named('connection')) {
    say(
      `  ${label(c.dnsName ?? c.address)}:${c.port} ${c.protocol}, host name ${label(c.hostName ?? 'none')}, ${c.bytes} bytes`,
    );
    const text = Buffer.from(c.firstBytes, 'base64').toString('latin1');
    if (c.protocol !== 'tls') say(`    ${label(text)}`);
  }
  say('\nPrinted by the item:');
  for (const record of named('output').slice(0, 20)) {
    say(`  ${record.stream}: ${label(record.text)}`);
  }
  say('\nFake home and project, before and after:');
  for (const change of run.changes) {
    say(`  ${change.change} ${label(change.path)}: ${change.added.map(label).join(' | ')}`);
  }
  if (run.changes.length === 0) say('  no change');
  say('\nWarnings:');
  const counts = new Map();
  for (const w of trace.warnings) {
    const line = `${w.kind}: ${label(w.detail)}`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  for (const [line, count] of counts) say(`  ${line} (${count} times)`);
  if (end === undefined) say('  no-end: the supervisor stopped early, so the record is incomplete');
  else if (end.signal !== null && end.stopped === 'finished') {
    say(`  trace-cut-short: strace was stopped by ${end.signal}, and not by the sandbox`);
  }
  say(`  ${trace.unreadable.length} trace lines not understood`);
  for (const line of trace.unreadable.slice(0, 5)) say(`    ${label(line)}`);
}

options.item = resolve(options.item);
const total = Number(options.runs);
const times = [];
for (let i = 0; i < total; i++) {
  const run = await once();
  const end = run.records.find((record) => record.type === 'end');
  times.push({ host: run.ms, container: end?.ms ?? null });
  if (options.raw) for (const record of run.records) console.log(JSON.stringify(record));
  else if (i === 0) print(run);
}
if (total > 1) {
  const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
  console.log(`\nHost times in ms: ${times.map((t) => t.host.toFixed(0)).join(', ')}`);
  console.log(`In the container: ${times.map((t) => t.container?.toFixed(0)).join(', ')}`);
  console.log(
    `Median of ${total}: ${median(times.map((t) => t.host)).toFixed(0)} ms, ${median(times.map((t) => t.container)).toFixed(0)} ms in the container`,
  );
}
