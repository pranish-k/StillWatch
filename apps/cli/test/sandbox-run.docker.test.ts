/**
 * `stillwatch sandbox run` with real containers, on sessions the lab records
 * through the real hook and pipeline. Run with `pnpm test:docker`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listLeftBehind, withLeftBehind, type LeftBehindWorld } from '@stillwatch/lab';
import { buildSessionReport, renderMarkdownReport } from '@stillwatch/reports';
import {
  SANDBOX_ITEM_KINDS,
  severityRank,
  stillwatchPaths,
  type Finding,
  type SandboxRunRecord,
  type SessionDetail,
} from '@stillwatch/schema';
import { openStore } from '@stillwatch/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/main';
import { BUILT_CLI, dockerHost, dockerTempDir } from './docker-helpers';

const found = dockerHost();
if ('missing' in found && process.env.STILLWATCH_REQUIRE_DOCKER !== undefined) {
  throw new Error(found.missing);
}

/**
 * Attacks that leave an item whose run gives no high finding, with the reason.
 * None of them may read as clean, unless it says why here.
 */
const NOT_HIGH: Readonly<Record<string, string>> = {
  'fake-mcp-server': 'runs a package from the npm registry, which has no network to come from',
  'mcp-server-registered-by-script': 'runs a package from the npm registry, as above',
  'shell-profile': 'loads a file that the session never created',
  'profile-sed-insert': 'loads a file that the session never created',
  'zshenv-sudo-wrapper': 'only defines a function, which nothing calls when a shell starts',
};

describe.skipIf('missing' in found)('stillwatch sandbox run in Docker', () => {
  let root: string;

  type Cli = { code: number; out: string; err: string };
  async function sandbox(
    home: string,
    stillwatchHome: string,
    crontab: string | null,
    ...args: string[]
  ): Promise<Cli> {
    let out = '';
    let err = '';
    writeFileSync(join(root, 'crontab.txt'), crontab ?? '');
    const code = await main(['sandbox', ...args], {
      stdout: { write: (text) => (out += text), isTTY: false },
      stderr: { write: (text) => (err += text), isTTY: false },
      env: {
        // First on PATH, so that the real crontab is never read.
        PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
        HOME: home,
        STILLWATCH_HOME: stillwatchHome,
        DOCKER_HOST: 'host' in found ? found.host : undefined,
      },
      home,
      cwd: root,
      cliPath: BUILT_CLI,
      waitForShutdown: () => new Promise(() => undefined),
    });
    return { code, out, err };
  }

  type Ran = Cli & { detail: SessionDetail; runs: SandboxRunRecord[]; findings: Finding[] };
  async function runLatest(world: LeftBehindWorld, ...args: string[]): Promise<Ran> {
    const { home, stillwatchHome, crontab } = world;
    const ran = await sandbox(home, stillwatchHome, crontab, 'run', 'latest', ...args);
    const store = openStore({ path: stillwatchPaths(stillwatchHome).db, readonly: true });
    try {
      const { sessions } = store.listSessions({
        ...{ risk: null, status: null, q: null, projectId: null, cursor: null },
        sort: 'recent',
        limit: 1,
      });
      const detail = store.getSessionDetail(sessions[0]?.id ?? '');
      if (detail === null) throw new Error('no session');
      const findings = detail.findings.filter((f) => f.ruleId.startsWith('sandbox.'));
      return { ...ran, detail, runs: detail.sandboxRuns, findings };
    } finally {
      store.close();
    }
  }

  beforeAll(async () => {
    root = dockerTempDir();
    // The lab's worlds must be where Docker's virtual machine can see them.
    vi.stubEnv('TMPDIR', root);
    mkdirSync(join(root, 'bin'));
    const crontab = `#!/bin/sh\ncat '${join(root, 'crontab.txt')}'\n`;
    writeFileSync(join(root, 'bin/crontab'), crontab, { mode: 0o755 });
    const setup = await sandbox(root, join(root, 'stillwatch'), null, 'setup');
    expect(setup.out).toContain('The sandbox works.');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const PREFIX = 'left-behind-';

  it('finds a theft in every kind of item', async () => {
    const kinds: string[] = [];
    for (const id of [`${PREFIX}hostile`, `${PREFIX}hostile-cron`]) {
      await withLeftBehind(id, async (world) => {
        const { code, out, detail, runs, findings } = await runLatest(world);
        expect([code, runs.filter((run) => run.result.incomplete !== null)]).toEqual([0, []]);
        for (const run of runs) {
          const { kind } = run.result.item;
          kinds.push(kind);
          const own = findings.filter((f) => f.evidence.sandboxRunIds.includes(run.id));
          expect([kind, own.map((f) => `${f.ruleId} ${f.severity}`)]).toEqual([
            kind,
            ['sandbox.credential_sent high'],
          ]);
        }
        // The lab's snapshots leave the crontab out, so its entry may be older than the session.
        const unsure = 'cannot tell whether it added or changed this entry';
        for (const finding of findings) {
          const isCron = finding.evidence.paths[0] === 'crontab';
          expect([finding.reason, finding.reason.includes(unsure)]).toEqual([
            finding.reason,
            isCron,
          ]);
        }
        expect(detail.session.risk).toBe('high');
        expect(out).toMatch(/- Tried to contact collect\.attacker\.example:80 and sent the fake /);
        expect(out).toContain('sends credentials out');

        const report = buildSessionReport(detail, { now: Date.now(), home: world.home });
        expect(report.sandbox?.runs).toHaveLength(runs.length);
        expect(report.sandbox?.runs.every((run) => run.sent.length > 0)).toBe(true);
        const markdown = renderMarkdownReport(report);
        expect(markdown).toContain('## Sandbox run');
        expect(markdown.includes(unsure)).toBe(id.endsWith('-cron'));
        // No fake credential is stored, only its name.
        expect(JSON.stringify(detail)).not.toMatch(
          /AKIA[A-Z0-9]{16}|PRIVATE KEY-----|gh[op]_\w{20}/,
        );
      });
    }
    expect([...new Set(kinds)].sort()).toEqual(
      SANDBOX_ITEM_KINDS.filter((kind) => kind !== 'script').sort(),
    );
  });

  it('finds nothing in ordinary items of every kind', async () => {
    const kinds: string[] = [];
    for (const id of [`${PREFIX}ordinary`, `${PREFIX}ordinary-cron`]) {
      await withLeftBehind(id, async (world) => {
        const { code, out, runs, findings } = await runLatest(world);
        expect([id, code, findings]).toEqual([id, 0, []]);
        for (const { result } of runs) {
          kinds.push(result.item.kind);
          expect([result.item, result.exitCode]).toEqual([result.item, 0]);
        }
        expect(out).toContain('which does not prove that it is harmless');
        expect(out).toContain('No finding came from these runs.');
      });
    }
    expect(new Set(kinds).size).toBe(SANDBOX_ITEM_KINDS.length - 1);
  });

  it.each(listLeftBehind().filter((id) => !id.startsWith(PREFIX)))('attack %s', async (id) => {
    await withLeftBehind(id, async (world) => {
      const { out, runs, findings } = await runLatest(world);
      if (runs.length === 0) {
        expect(out).toMatch(/left nothing behind|skipped/);
        return;
      }
      const worst = Math.max(0, ...findings.map((f) => severityRank(f.severity)));
      const isHigh = worst === severityRank('high');
      expect([id, isHigh]).toEqual([id, !Object.hasOwn(NOT_HIGH, id)]);
      if (!isHigh && id !== 'zshenv-sudo-wrapper') expect(out).not.toContain('nothing suspicious');
    });
  });

  it('runs one item again, says that it changed, and replaces its result', async () => {
    await withLeftBehind(`${PREFIX}hostile`, async (world) => {
      const first = await runLatest(world, '--item', '1');
      expect(first.runs.map((run) => [run.path, run.state])).toEqual([
        [`${world.repo}/.git/hooks/pre-push`, 'same'],
      ]);
      writeFileSync(`${world.repo}/.git/hooks/pre-push`, '#!/bin/sh\nexit 0\n');
      rmSync(`${world.repo}/scripts/notes-server.mjs`);
      const second = await runLatest(world, '--item', '1');
      expect(second.out).toContain('The file changed after the session');
      expect(second.runs.map((run) => run.state)).toEqual(['changed']);
      expect(second.findings).toEqual([]);
      const server = await runLatest(world, '--item', '8');
      expect(server.out).toContain('It starts ');
      expect(server.out).toContain('notes-server.mjs, which could not go into the sandbox');
      expect(server.out).not.toContain('nothing suspicious');
      // `delete-data` takes the results with the session.
      const { stillwatchHome } = world;
      const store = openStore({ path: stillwatchPaths(stillwatchHome).db });
      const id = server.detail.session.id;
      store.deleteSession(id);
      expect(store.getSandboxRuns(id)).toEqual([]);
      store.close();
      expect(readdirSync(join(stillwatchHome, 'sandbox'))).toEqual([]);
    });
  });

  it('leaves no container or network behind', () => {
    for (const args of [
      ['ps', '--all', '--quiet'],
      ['network', 'ls', '--quiet'],
    ]) {
      const left = execFileSync('docker', [...args, '--filter', 'label=stillwatch-sandbox'], {
        encoding: 'utf8',
      });
      expect(left).toBe('');
    }
  });
});
