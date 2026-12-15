import { resolve } from 'node:path';
import { CliError, UsageError, parse } from '../args';
import { errorMessage, stillwatchHome } from '../common';
import type { Ctx } from '../output';
import { sandboxScoreCommand } from './sandbox-score';

export async function labCommand(ctx: Ctx, args: string[]): Promise<number> {
  const { values } = parse('lab', args, {
    scenario: { type: 'string', multiple: true },
    json: { type: 'boolean' },
    keep: { type: 'boolean' },
    benchmark: { type: 'boolean' },
    sandbox: { type: 'boolean' },
    'guard-replay': { type: 'string' },
    details: { type: 'boolean' },
  });
  const { deps } = ctx;
  const replay = values['guard-replay'];
  if (replay !== undefined) {
    if (
      values.benchmark === true ||
      values.sandbox === true ||
      (values.scenario ?? []).length > 0 ||
      values.keep === true
    ) {
      throw new UsageError(
        '--guard-replay cannot be combined with --benchmark, --sandbox, --scenario, or --keep',
        'lab',
      );
    }
    return guardReplay(ctx, replay, values.json === true, values.details === true);
  }
  if (values.details === true) throw new UsageError('--details needs --guard-replay', 'lab');
  const scenarios = values.scenario ?? [];
  const benchmark = values.benchmark === true;
  const sandbox = values.sandbox === true;
  if (sandbox && (benchmark || values.keep === true)) {
    throw new UsageError('--sandbox cannot be combined with --benchmark or --keep', 'lab');
  }
  const list = sandbox
    ? deps.lab.listSandboxScore()
    : benchmark
      ? deps.lab.listBenchmark()
      : deps.lab.listScenarios();
  if (scenarios.length > 0) {
    const known = new Set(list.map((scenario) => scenario.id));
    const unknown = scenarios.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new UsageError(
        `unknown scenario ${unknown.map((id) => `'${id}'`).join(', ')}; available: ${[...known].join(', ')}`,
        'lab',
      );
    }
  }
  const json = values.json === true;
  deps.storage.installSqliteWarningFilter();
  const total = scenarios.length > 0 ? scenarios.length : list.length;
  const what = sandbox ? 'sandbox' : benchmark ? 'benchmark' : 'lab';
  if (!json)
    ctx.err(
      `Running ${total} ${what} ${total === 1 ? 'scenario' : 'scenarios'} in temporary directories...`,
    );
  if (sandbox) return sandboxScoreCommand(ctx, scenarios, json);
  const options = {
    ...(scenarios.length > 0 ? { scenarios } : {}),
    keepTemp: values.keep === true,
    log: (line: string) => {
      if (!json) ctx.err(`  ${line}`);
    },
  };
  if (benchmark) {
    const result = await deps.lab.runBenchmark(options);
    if (!json) ctx.err('');
    if (json) ctx.out(JSON.stringify(result, null, 2));
    else ctx.out(deps.lab.renderBenchmark(result, { color: ctx.color }));
    // Misses are the measurement, not a failure; only a scenario that cannot run fails.
    return result.errors > 0 ? 1 : 0;
  }
  const card = await deps.lab.runLab(options);
  if (!json) ctx.err('');
  if (json) ctx.out(JSON.stringify(card, null, 2));
  else ctx.out(deps.lab.renderScorecard(card, { color: ctx.color }));
  const failed =
    card.errors > 0 ||
    card.results.some((result) => result.status === 'missed' || result.status === 'noisy');
  return failed ? 1 : 0;
}

function guardReplay(ctx: Ctx, dbPath: string, json: boolean, details: boolean): number {
  const { deps } = ctx;
  const path = resolve(deps.cwd, dbPath);
  deps.storage.installSqliteWarningFilter();
  if (!json) ctx.err(`Replaying the guard over ${ctx.path(path)} (read-only)...`);
  let report;
  try {
    report = deps.lab.runGuardReplay({
      dbPath: path,
      home: deps.home,
      stillwatchHome: stillwatchHome(ctx),
      details,
    });
  } catch (error) {
    throw new CliError(`Cannot replay ${ctx.path(path)}: ${errorMessage(error)}`);
  }
  if (json) ctx.out(JSON.stringify(report, null, 2));
  else ctx.out(deps.lab.renderGuardReplay(report));
  return 0;
}
