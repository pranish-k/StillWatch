/**
 * `stillwatch mode [watch|guard|strict]`: shows or sets how Stillwatch acts.
 * Setting a mode adds, changes, or removes the guard's hook entry in the
 * Claude Code settings file that holds Stillwatch's hooks, with a backup, and
 * then records the mode in config.json.
 */
import {
  isStillwatchMode,
  MIN_CLAUDE_CODE_STRICT,
  MODE_LABEL,
  setConfigMode,
  stillwatchPaths,
  type StillwatchConfig,
  type StillwatchMode,
} from '@stillwatch/schema';
import { CliError, UsageError, parse } from '../args';
import { createdKeysOf, detectClaude, readConfigOrFail, stillwatchHome } from '../common';
import type { Ctx } from '../output';

const OPTIONS = { yes: { type: 'boolean' } } as const;

/** What each mode does, in one line each, for the CLI. */
const MODE_EFFECT: Readonly<Record<StillwatchMode, string>> = {
  watch: 'Stillwatch records sessions and reports afterwards. It never asks about or stops a call.',
  guard:
    "Before a risky shell command, file write, web fetch, or MCP call, Claude Code asks you first, with Stillwatch's reason. If the collector cannot answer within 2 seconds, the call goes ahead.",
  strict:
    'Like guard, but Stillwatch refuses calls that tamper with it or send a secret, and a call is blocked when the collector cannot answer.',
};

export async function modeCommand(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse('mode', args, OPTIONS, true);
  if (positionals.length > 1) throw new UsageError('expected at most one mode', 'mode');
  const home = stillwatchHome(ctx);
  const config = await readConfigOrFail(ctx, home);
  const wanted = positionals[0];
  if (wanted === undefined) return showMode(ctx, config);
  if (!isStillwatchMode(wanted)) {
    throw new UsageError(`unknown mode '${wanted}'; use watch, guard, or strict`, 'mode');
  }
  return setMode(ctx, home, config, wanted, values.yes === true);
}

async function showMode(ctx: Ctx, config: StillwatchConfig | null): Promise<number> {
  const { s } = ctx;
  const mode = config?.mode ?? 'watch';
  ctx.out(`${s.bold('Mode')}  ${MODE_LABEL[mode]}`);
  ctx.out(`      ${MODE_EFFECT[mode]}`);
  const record = config?.install ?? null;
  if (config === null || record === null) {
    if (mode !== 'watch') ctx.warn("Stillwatch is not installed. Run 'stillwatch install'.");
    return 0;
  }
  const text = await ctx.deps.installer.readSettingsFile(record.settingsPath);
  const hook = ctx.deps.installer.guardHookState(text, config.port);
  const wanted = mode === 'watch' ? 'none' : mode;
  if (hook === wanted) {
    ctx.out(
      mode === 'watch'
        ? `      No guard hook in ${ctx.path(record.settingsPath)}.`
        : `      Guard hook installed in ${ctx.path(record.settingsPath)}.`,
    );
    return 0;
  }
  ctx.warn(
    `The guard hook in ${ctx.path(record.settingsPath)} does not match ${mode} mode (found: ${hook}). Run 'stillwatch mode ${mode}' to fix it.`,
  );
  return 0;
}

async function setMode(
  ctx: Ctx,
  home: string,
  config: StillwatchConfig | null,
  mode: StillwatchMode,
  yes: boolean,
): Promise<number> {
  const { deps, s } = ctx;
  const record = config?.install ?? null;
  if (config === null || record === null) {
    if (mode === 'watch') {
      if (config !== null && config.mode !== 'watch') {
        await deps.collector.saveConfig(home, setConfigMode(config, mode, deps.now()));
      }
      ctx.out('Stillwatch is in watch mode. It is not installed, so no hooks were changed.');
      return 0;
    }
    throw new CliError(
      `Stillwatch is not installed, so there is nothing to guard. Run 'stillwatch install', then 'stillwatch mode ${mode}'.`,
    );
  }

  if (mode === 'strict') {
    await checkStrictSupported(ctx);
    if (config.mode !== 'strict' && !(await confirmStrict(ctx, yes))) {
      ctx.out('Cancelled. The mode was not changed.');
      return 1;
    }
  }

  const text = await deps.installer.readSettingsFile(record.settingsPath);
  const plan =
    mode === 'watch'
      ? null
      : deps.installer.planGuardEntry({ port: config.port, strict: mode === 'strict' });
  let result;
  try {
    result = deps.installer.setGuardInSettings(text, plan, await createdKeysOf(record));
  } catch (error) {
    if (!(error instanceof Error && error.name === 'SettingsParseError')) throw error;
    throw new CliError(
      `Cannot edit ${ctx.path(record.settingsPath)}: ${error.message} Nothing was changed. Fix the file and try again.`,
    );
  }
  let backupPath: string | null = null;
  if (result.changed) {
    backupPath = await deps.installer.backupSettingsFile(
      record.settingsPath,
      stillwatchPaths(home).backups,
      deps.now(),
    );
    await deps.installer.writeSettingsFile(record.settingsPath, result.text);
  }
  if (config.mode !== mode) {
    await deps.collector.saveConfig(home, setConfigMode(config, mode, deps.now()));
  }

  const unchanged = config.mode === mode && !result.changed;
  ctx.out(
    s.bold(
      unchanged ? `Stillwatch is already in ${mode} mode.` : `Stillwatch is now in ${mode} mode.`,
    ),
  );
  ctx.out(`  ${MODE_EFFECT[mode]}`);
  const hookLine =
    mode === 'watch'
      ? result.changed
        ? `removed the guard hook from ${ctx.path(record.settingsPath)}`
        : `no guard hook in ${ctx.path(record.settingsPath)}`
      : result.changed
        ? `${result.removed > 0 ? 'updated' : 'added'} the guard hook in ${ctx.path(record.settingsPath)}`
        : `already in ${ctx.path(record.settingsPath)}`;
  ctx.out(`  ${'Settings'.padEnd(12)} ${hookLine}`);
  if (backupPath !== null) ctx.out(`  ${'Backup'.padEnd(12)} ${ctx.path(backupPath)}`);
  if (result.changed) {
    ctx.out('');
    ctx.out(
      'Claude Code sessions that are already running may keep their old hooks until you restart them.',
    );
  }
  if (mode !== 'watch') await warnIfCollectorDown(ctx, home, mode);
  return 0;
}

/** Strict mode relies on `onFailure: "block"`, which older Claude Code ignores. */
async function checkStrictSupported(ctx: Ctx): Promise<void> {
  const version = await detectClaude(ctx);
  if (version === null) {
    throw new CliError(
      `Claude Code was not found on PATH, so Stillwatch cannot check that it is ${MIN_CLAUDE_CODE_STRICT} or newer. Strict mode needs ${MIN_CLAUDE_CODE_STRICT} or newer, because older versions let a call through when the guard cannot answer. The mode was not changed.`,
    );
  }
  if (ctx.deps.installer.compareVersionStrings(version, MIN_CLAUDE_CODE_STRICT) < 0) {
    throw new CliError(
      `Claude Code ${version} is older than ${MIN_CLAUDE_CODE_STRICT}. Strict mode needs ${MIN_CLAUDE_CODE_STRICT} or newer, because older versions let a call through when the guard cannot answer. Update Claude Code first. The mode was not changed.`,
    );
  }
}

/** Asks the user to type the word `strict`, because strict mode can stop work when the collector is down. */
async function confirmStrict(ctx: Ctx, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!ctx.deps.stdinIsTTY) {
    throw new CliError(
      'Refusing to switch to strict mode without confirmation. Rerun with --yes. The mode was not changed.',
    );
  }
  ctx.err(
    'In strict mode, Claude Code blocks shell commands, file writes, web fetches, and MCP calls whenever the Stillwatch collector cannot answer, for example while it is stopped.',
  );
  const answer = await ctx.deps.prompt("Type 'strict' to switch to strict mode: ");
  return answer.trim() === 'strict';
}

async function warnIfCollectorDown(ctx: Ctx, home: string, mode: StillwatchMode): Promise<void> {
  try {
    const status = await ctx.deps.collector.collectorStatus(home);
    if (status.running) return;
  } catch {
    // Unknown: say nothing rather than guess.
    return;
  }
  ctx.warn(
    mode === 'strict'
      ? "The collector is not running, so guarded calls are blocked until it starts. It starts with the next Claude Code session, or run 'stillwatch start'."
      : "The collector is not running, so the guard lets every call through until it starts. It starts with the next Claude Code session, or run 'stillwatch start'.",
  );
}
