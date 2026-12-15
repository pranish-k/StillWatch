/**
 * `stillwatch sandbox setup` builds the sandbox image and proves it works.
 * `stillwatch sandbox run <session>` runs what a session left behind.
 * `stillwatch sandbox try <file>` runs one file, for developing the sandbox
 * (docs/development.md).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { createRedactor } from '@stillwatch/redaction';
import { sandboxKindInText, UNKNOWN_ORIGIN_NOTE, type SandboxRunRecord } from '@stillwatch/schema';
import { evaluateSelfCheck, selfCheckItem, type SandboxItem } from '@stillwatch/sandbox';
import { CliError, parse, positiveInt, UsageError } from '../args';
import {
  errorMessage,
  openStoreIfExists,
  readConfigOrFail,
  resolveSessionId,
  stillwatchHome,
} from '../common';
import { clean, plural, truncate, type Ctx } from '../output';
import { checkDocker, findDocker, type Docker } from '../sandbox/docker';
import {
  findItems,
  readInput,
  readProject,
  type ItemInput,
  type LeftItem,
  type ProjectCopy,
} from '../sandbox/items';
import { buildImage, imageDir, imageExists, imageTag, removeOldImages } from '../sandbox/image';
import { renderSandboxResult } from '../sandbox/render';
import { runInSandbox } from '../sandbox/runner';

export async function sandboxCommand(ctx: Ctx, args: string[]): Promise<number> {
  const [action, ...rest] = args;
  switch (action) {
    case 'setup':
      return interruptible(ctx, (signal) => setup(ctx, rest, signal));
    case 'run':
      return interruptible(ctx, (signal) => runSession(ctx, rest, signal));
    case 'try':
      return interruptible(ctx, (signal) => tryFile(ctx, rest, signal));
    case undefined:
      throw new UsageError("expected 'setup' or 'run'", 'sandbox');
    default:
      throw new UsageError(`unknown action '${action}'; use setup or run`, 'sandbox');
  }
}

/** Turns Ctrl-C into an orderly stop, so no container or directory is left behind. */
async function interruptible(
  ctx: Ctx,
  run: (signal: AbortSignal) => Promise<number>,
): Promise<number> {
  const controller = new AbortController();
  void ctx.deps.waitForShutdown().then(() => controller.abort());
  try {
    return await run(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    ctx.err('Stopped. Nothing was left running.');
    return 130;
  }
}

async function setup(ctx: Ctx, args: string[], signal: AbortSignal): Promise<number> {
  parse('sandbox', args, {});
  const { deps, s } = ctx;
  const docker = await findDocker(deps.env, deps.platform);
  const row = (name: string, text: string): void => ctx.out(`${s.bold(name.padEnd(7))} ${text}`);
  row('Docker', await checkDocker(docker, signal));

  const dir = imageDir(deps.cliPath);
  const image = await imageTag(dir);
  if (await imageExists(docker, image)) {
    row('Image', `${image} is already built`);
  } else {
    ctx.err('Building the sandbox image. This downloads about 200 MB, once, and takes a minute.');
    await buildImage(docker, image, dir, {
      signal,
      onStep: (line) => ctx.err(`  ${s.dim(truncate(line, 100))}`),
    });
    if (!(await imageExists(docker, image))) {
      throw new CliError('Docker built the sandbox image but does not list it.');
    }
    row('Image', `built ${image}`);
  }

  ctx.err('Checking it with a harmless script that behaves like a thief...');
  const result = await runInSandbox({
    docker,
    image,
    stillwatchHome: stillwatchHome(ctx),
    item: selfCheckItem(),
    project: [],
    redactor: createRedactor({ fingerprintKey: randomBytes(32) }),
    signal,
    now: () => deps.now(),
  });
  const steps = evaluateSelfCheck(result);
  for (const step of steps) {
    ctx.out(`  ${step.ok ? s.green('ok    ') : s.red('FAILED')} ${step.label}`);
  }
  ctx.out('');
  if (steps.some((step) => !step.ok)) {
    ctx.out(`${s.red('The sandbox does not work here.')} Do not rely on it. The full record:`);
    ctx.out('');
    ctx.out(renderSandboxResult(result));
    return 1;
  }
  const removed = await removeOldImages(docker, image);
  if (removed > 0) ctx.out(`Removed ${plural(removed, 'older sandbox image')}.`);
  ctx.out(
    `${s.green('The sandbox works.')} Scripts in it see fake credentials and a pretend network, and nothing they send leaves this computer.`,
  );
  if (deps.platform === 'linux') {
    ctx.out(
      "On Linux, containers share this computer's kernel, which is a weaker wall than the virtual machine Docker uses on macOS.",
    );
  }
  return 0;
}

async function builtImage(ctx: Ctx, docker: Docker): Promise<string> {
  const image = await imageTag(imageDir(ctx.deps.cliPath));
  if (await imageExists(docker, image)) return image;
  throw new CliError("The sandbox image is not built yet. Run 'stillwatch sandbox setup' first.");
}

async function runSession(ctx: Ctx, args: string[], signal: AbortSignal): Promise<number> {
  const { values, positionals } = parse('sandbox', args, { item: { type: 'string' } }, true);
  const [ref, ...more] = positionals;
  if (ref === undefined || more.length > 0) {
    throw new UsageError('\'sandbox run\' expects one session id, or "latest"', 'sandbox');
  }
  const chosen =
    values.item === undefined ? null : positiveInt('sandbox', 'item', values.item, 9999);
  const { deps, s } = ctx;
  const home = stillwatchHome(ctx);
  const config = await readConfigOrFail(ctx, home);
  const store = await openStoreIfExists(ctx, home, true);
  if (store === null || config === null) {
    store?.close();
    throw new CliError('No sessions recorded yet.');
  }
  let session;
  try {
    const id = resolveSessionId(store, ref);
    const detail = store.getSessionDetail(id);
    if (detail === null) throw new CliError(`Session ${clean(id)} was not found.`);
    const [start, end] = [store.getSnapshot(id, 'start'), store.getSnapshot(id, 'end')];
    session = { id, detail, start, end };
  } finally {
    store.close();
  }
  const redactor = createRedactor({ fingerprintKey: config.fingerprintKey });
  const context = { ...session, home: deps.home, stillwatchHome: home, redactor, env: deps.env };
  const { items, notes } = await prepareItems(await findItems(context), context);
  const show = (text: string): string => truncate(clean(redactor.redactString(text).value), 200);
  const name = (item: LeftItem): string =>
    show(`${ctx.path(item.source.path)}${item.entry === null ? '' : ` (${item.entry})`}`);

  if (items.length === 0) {
    ctx.out('This session left nothing behind that can run later.');
    return 0;
  }
  const [short, count] = [clean(session.id).slice(0, 8), plural(items.length, 'item')];
  const unsure = items.some(({ item }) => item.origin === 'unknown');
  ctx.out(
    unsure
      ? `Session ${short} left ${count} that can run later, or changed the file they are in:`
      : `Session ${short} left ${count} that can run later:`,
  );
  for (const [index, { item, input }] of items.entries()) {
    const why = 'skipped' in input ? s.dim(` - skipped: ${show(input.skipped)}`) : '';
    ctx.out(
      `  ${String(index + 1).padStart(2)}  ${name(item)}, ${sandboxKindInText(item.kind)}${item.origin === 'unknown' ? ' *' : ''}${why}`,
    );
  }
  if (unsure) ctx.out(`  * ${UNKNOWN_ORIGIN_NOTE}`);
  ctx.out('');

  const picked = chosen === null ? items : items.slice(chosen - 1, chosen);
  if (picked.length === 0) {
    throw new CliError(`There is no item ${String(chosen)}. Choose 1 to ${String(items.length)}.`);
  }
  const ready = picked.flatMap(({ item, input }) =>
    'skipped' in input || item.run === null || item.content === null
      ? []
      : [{ item, run: item.run, content: item.content, input }],
  );
  if (ready.length === 0) {
    ctx.out(
      chosen === null ? 'None of them can run in the sandbox.' : 'It cannot run in the sandbox.',
    );
    return 1;
  }
  const docker = await findDocker(deps.env, deps.platform);
  await checkDocker(docker, signal);
  const image = await builtImage(ctx, docker);
  for (const note of notes) ctx.err(note);
  ctx.err(`Running ${plural(ready.length, 'item')} with fake credentials and no network...`);

  const records: SandboxRunRecord[] = [];
  let complete = true;
  try {
    for (const { item, run, content, input } of ready) {
      const { kind, root, path, entry, project } = item;
      const result = await runInSandbox({
        docker,
        image,
        stillwatchHome: home,
        item: { kind, root, path, entry, content, run },
        project: input.project,
        home: input.home,
        paths: { home: deps.home, project },
        redactor,
        signal,
        now: () => deps.now(),
      });
      const record: SandboxRunRecord = {
        id: randomUUID(),
        sessionId: session.id,
        itemKey: createHash('sha256')
          .update(`${kind}\0${item.source.path}\0${entry ?? ''}`)
          .digest('hex'),
        path: redactor.redactString(item.source.path).value,
        state: item.state,
        origin: item.origin,
        missing: input.missing.map((file) => redactor.redactString(file).value),
        result,
      };
      records.push(record);
      if (result.status !== 'complete') complete = false;
      printRun(ctx, record, session.detail.session.projectRoot);
    }
  } finally {
    // Also what finished before a failure or Ctrl-C.
    if (records.length > 0) await saveRuns(ctx, home, session.id, records);
  }
  return complete ? 0 : 1;
}

type Prepared = { item: LeftItem; input: ItemInput };

/** Reads what each item needs, so that the list already says what cannot run. */
async function prepareItems(
  found: LeftItem[],
  context: { home: string; stillwatchHome: string },
): Promise<{ items: Prepared[]; notes: string[] }> {
  const projects = new Map<string | null, ProjectCopy>();
  const items: Prepared[] = [];
  for (const item of found) {
    if (item.skipped !== null) {
      items.push({ item, input: { skipped: item.skipped } });
      continue;
    }
    const copy = projects.get(item.project) ?? (await readProject(item.project));
    projects.set(item.project, copy);
    items.push({ item, input: await readInput(item, copy.files, context) });
  }
  const notes = [...projects.values()].flatMap(({ note }) => (note === null ? [] : [note]));
  return { items, notes: [...new Set(notes)] };
}

function printRun(ctx: Ctx, record: SandboxRunRecord, base: string | null): void {
  const { deps, s } = ctx;
  const run = deps.reports.reportSandboxRun(record, base, deps.home);
  const seconds = (run.durationMs / 1000).toFixed(1);
  ctx.out(`${s.bold(clean(run.display))} (ran ${seconds} s)`);
  for (const note of run.notes) ctx.out(s.yellow(`- ${clean(note)}`));
  if (run.incomplete !== null) ctx.out(s.yellow(`- ${clean(run.incomplete.text)}`));
  for (const line of run.lines) {
    ctx.out(line.notable ? s.red(`- ${clean(line.text)}`) : `- ${clean(line.text)}`);
  }
  if (run.more > 0) ctx.out(`- and ${String(run.more)} more`);
  if (run.note !== null) ctx.out(`- ${run.note}`);
  ctx.out('');
}

/**
 * Stores runs straight into the database and analyzes the session again, so
 * this works with the collector stopped, and the collector needs no endpoint
 * through which another program could plant a result (ADR-041).
 */
async function saveRuns(
  ctx: Ctx,
  home: string,
  sessionId: string,
  records: SandboxRunRecord[],
): Promise<void> {
  const { deps } = ctx;
  deps.storage.installSqliteWarningFilter();
  const pipeline = await deps.collector.createPipeline({
    stillwatchHome: home,
    userHome: deps.home,
    now: () => deps.now(),
  });
  try {
    pipeline.store.saveSandboxRuns(records);
    await pipeline.analyzeSession(sessionId);
    const ids = new Set(records.map((record) => record.id));
    const findings = (pipeline.store.getSessionDetail(sessionId)?.findings ?? []).filter(
      (finding) => finding.evidence.sandboxRunIds.some((id) => ids.has(id)),
    );
    ctx.out(
      findings.length === 0
        ? 'No finding came from these runs.'
        : `${plural(findings.length, 'finding')} came from these runs:`,
    );
    for (const { severity, title, evidence } of findings) {
      const where = evidence.paths[0] ?? '';
      ctx.out(
        `  ${severity.padEnd(6)} ${clean(title)}${where === '' ? '' : ` (${clean(ctx.path(where))})`}`,
      );
    }
    ctx.out(`Saved with the session. See 'stillwatch report ${clean(sessionId).slice(0, 8)}'.`);
  } finally {
    await pipeline.close();
  }
}

async function tryFile(ctx: Ctx, args: string[], signal: AbortSignal): Promise<number> {
  const { values, positionals } = parse(
    'sandbox',
    args,
    { hook: { type: 'string' }, json: { type: 'boolean' } },
    true,
  );
  const [file, ...more] = positionals;
  if (file === undefined || more.length > 0) {
    throw new UsageError("'sandbox try' expects one file", 'sandbox');
  }
  if (values.hook !== undefined && !/^[a-z-]{1,40}$/.test(values.hook)) {
    throw new UsageError('--hook must be the name of a git hook, such as pre-push', 'sandbox');
  }
  const { deps } = ctx;
  let content: Uint8Array;
  try {
    content = await readFile(resolve(deps.cwd, file));
  } catch (error) {
    throw new CliError(`Cannot read the file: ${errorMessage(error)}`);
  }
  const place = (path: string) =>
    ({ root: 'project', path, entry: null, run: { how: 'file' } }) as const;
  const item: SandboxItem =
    values.hook === undefined
      ? { kind: 'script', ...place(`scripts/${basename(file)}`), content }
      : { kind: 'git-hook', ...place(`.git/hooks/${values.hook}`), content };
  const docker = await findDocker(deps.env, deps.platform);
  await checkDocker(docker, signal);
  const image = await builtImage(ctx, docker);
  const result = await runInSandbox({
    docker,
    image,
    stillwatchHome: stillwatchHome(ctx),
    item,
    project: [],
    redactor: createRedactor({ fingerprintKey: randomBytes(32) }),
    signal,
    now: () => deps.now(),
  });
  ctx.out(values.json === true ? JSON.stringify(result, null, 2) : renderSandboxResult(result));
  return result.status === 'complete' ? 0 : 1;
}
