/**
 * Everything a command touches outside its own arguments. Commands take these
 * as injected dependencies so tests can use fakes; `defaultDeps` wires the
 * real process, filesystem, and packages.
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import * as collector from '@stillwatch/collector';
import { findRepoRoot } from '@stillwatch/git-tracker';
import * as installer from '@stillwatch/installer';
import * as lab from '@stillwatch/lab';
import * as mcpServer from '@stillwatch/mcp-server';
import * as reports from '@stillwatch/reports';
import * as storage from '@stillwatch/storage';

export type CollectorApi = Pick<
  typeof collector,
  | 'resolveStillwatchHome'
  | 'ensureDataDirs'
  | 'loadOrCreateConfig'
  | 'readConfig'
  | 'saveConfig'
  | 'renderHookScript'
  | 'collectorStatus'
  | 'startCollector'
  | 'CollectorStartError'
  | 'stopCollector'
  | 'runCollector'
  | 'createLoginUrl'
  | 'createPipeline'
>;

export type InstallerApi = Pick<
  typeof installer,
  | 'settingsPathFor'
  | 'planHookEntries'
  | 'addHooksToSettings'
  | 'removeHooksFromSettings'
  | 'installedEvents'
  | 'readSettingsFile'
  | 'writeSettingsFile'
  | 'backupSettingsFile'
  | 'detectClaudeVersion'
  | 'checkHookInstall'
  | 'planGuardEntry'
  | 'setGuardInSettings'
  | 'guardHookState'
  | 'compareVersionStrings'
>;

export type StorageApi = Pick<
  typeof storage,
  'openStore' | 'installSqliteWarningFilter' | 'projectIdFor'
>;
export type McpServerApi = Pick<typeof mcpServer, 'createMcpServer' | 'serveStdio'>;
export type ReportsApi = Pick<
  typeof reports,
  'buildSessionReport' | 'renderMarkdownReport' | 'reportSandboxRun'
>;
export type LabApi = Pick<
  typeof lab,
  | 'runLab'
  | 'renderScorecard'
  | 'listScenarios'
  | 'runBenchmark'
  | 'renderBenchmark'
  | 'listBenchmark'
  | 'runGuardReplay'
  | 'renderGuardReplay'
  | 'listSandboxScore'
  | 'runSandboxScore'
  | 'renderSandboxScore'
>;

export type Output = { write(text: string): void; readonly isTTY: boolean };

export type CliDeps = {
  stdout: Output;
  stderr: Output;
  stdinIsTTY: boolean;
  /** The raw streams, for the MCP transport. */
  stdio: { input: Readable; output: Writable };
  /** Asks a question on the terminal and returns the answer. */
  prompt(question: string): Promise<string>;
  env: Record<string, string | undefined>;
  cwd: string;
  /** The user's home directory. */
  home: string;
  now(): number;
  sleep(ms: number): Promise<void>;
  platform: NodeJS.Platform;
  /** Node binary running the CLI. */
  execPath: string;
  /** The running CLI file (dist/stillwatch.mjs when bundled). */
  cliPath: string;
  collector: CollectorApi;
  installer: InstallerApi;
  storage: StorageApi;
  reports: ReportsApi;
  lab: LabApi;
  mcpServer: McpServerApi;
  /** Repository root containing a directory, or null. */
  findRepoRoot: typeof findRepoRoot;
  /** Opens a URL in the default browser. */
  openUrl(url: string): Promise<void>;
  /** Resolves with the signal name on SIGTERM or SIGINT. */
  waitForShutdown(): Promise<string>;
};

function processOutput(stream: NodeJS.WriteStream): Output {
  return {
    write: (text) => {
      stream.write(text);
    },
    get isTTY() {
      return stream.isTTY;
    },
  };
}

async function promptOnTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** How long an opener may take to fail; one still running after this has started a browser. */
const OPENER_FAILURE_MS = 2_000;

/** Opens `url` in the default browser. Rejects when the opener is missing or reports a failure. */
export function openUrlWith(platform: NodeJS.Platform, url: string): Promise<void> {
  const command = platform === 'darwin' ? 'open' : platform === 'linux' ? 'xdg-open' : null;
  if (command === null) return Promise.reject(new Error(`no browser opener for ${platform}`));
  return new Promise((resolve, reject) => {
    const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.unref();
      resolve();
    }, OPENER_FAILURE_MS);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${command} failed`));
    });
  });
}

function waitForSignal(): Promise<string> {
  return new Promise((resolve) => {
    const onSignal = (signal: NodeJS.Signals): void => {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
      resolve(signal);
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  });
}

export function defaultDeps(): CliDeps {
  return {
    stdout: processOutput(process.stdout),
    stderr: processOutput(process.stderr),
    stdinIsTTY: process.stdin.isTTY,
    stdio: { input: process.stdin, output: process.stdout },
    prompt: promptOnTerminal,
    env: process.env,
    cwd: process.cwd(),
    home: homedir(),
    now: () => Date.now(),
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
    platform: process.platform,
    execPath: process.execPath,
    cliPath: fileURLToPath(import.meta.url),
    collector,
    installer,
    storage,
    reports,
    lab,
    mcpServer,
    findRepoRoot,
    openUrl: (url) => openUrlWith(process.platform, url),
    waitForShutdown: waitForSignal,
  };
}
