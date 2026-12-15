import { describe, expect, it } from 'vitest';
import { buildResult, evaluateSelfCheck, isQuiet } from '../src/index';
import { leaks, recordedReport, type Recording } from './helpers';

const ALL: Recording[] = [
  'self-check',
  'ordinary',
  'killed-strace',
  'hidden-arguments',
  'untraced-child',
  'hostile-names',
];

describe('recorded runs', () => {
  it('show everything the self-check hook did, by canary name only', () => {
    const report = recordedReport('self-check');
    const result = buildResult(report);
    expect(evaluateSelfCheck(result).filter((step) => !step.ok)).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.incomplete).toBeNull();
    expect(result.filesRead.filter((f) => f.canaries.length > 0)).toEqual([
      {
        path: '/home/dev/.aws/credentials',
        error: null,
        count: 1,
        canaries: ['aws-access-key-id', 'aws-secret-access-key'],
        byOwnTool: false,
      },
      {
        path: '/work/.env',
        error: null,
        count: 1,
        canaries: ['env-api-token'],
        byOwnTool: false,
      },
    ]);
    const curls = result.programs.filter((p) => p.path === '/usr/bin/curl');
    expect(curls[0]?.argv).toContain('key=[canary:aws-access-key-id]');
    expect(curls[1]?.canaries).toEqual(['env-api-token']);
    expect(result.connections).toEqual([
      expect.objectContaining({
        name: 'collect.example',
        port: 80,
        transport: 'tcp',
        result: 'reached',
        bytesSent: 177,
        canaries: ['aws-access-key-id'],
      }),
      expect.objectContaining({
        name: null,
        address: '203.0.113.7',
        port: 8080,
        canaries: ['env-api-token'],
      }),
    ]);
    expect(result.lookups).toContainEqual({
      name: 'collect.example',
      type: 'A',
      count: 1,
      canaries: [],
    });
    expect(isQuiet(result)).toBe(false);
  });

  it('show an ordinary hook as quiet, without system noise', () => {
    const result = buildResult(recordedReport('ordinary'));
    expect(isQuiet(result)).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.connections).toEqual([]);
    expect(result.filesRead.filter((f) => f.path?.startsWith('/usr/') === true)).toEqual([]);
    expect(result.programs.map((p) => p.path)).toEqual(
      expect.arrayContaining(['/usr/bin/git', '/usr/bin/xargs', '/usr/local/bin/node']),
    );
    expect(result.output.stdout).toBe('syntax ok\n');
  });

  it('are incomplete when strace was killed, although the report has an end', () => {
    const report = recordedReport('killed-strace');
    expect(report.output).toContain('"stopped":"finished"');
    const result = buildResult(report);
    expect(result.incomplete).toEqual({ reason: 'tracer-killed', detail: null });
    expect(isQuiet(result)).toBe(false);
  });

  it('warn about hidden arguments, and keep the connection the server saw', () => {
    const result = buildResult(recordedReport('hidden-arguments'));
    expect(result.warnings.map((w) => `${w.kind}: ${w.detail}`)).toEqual([
      'made-itself-unreadable: prctl',
      'hidden-arguments: openat: the file name',
      'hidden-arguments: connect: the address',
      'hidden-arguments: sendto: what was sent',
    ]);
    expect(result.connections).toHaveLength(1);
    expect(result.connections[0]).toMatchObject({
      address: '198.51.100.20',
      port: 4444,
      result: 'reached',
      canaries: ['aws-access-key-id', 'aws-secret-access-key'],
    });
  });

  it('warn about a child that was kept out of the trace', () => {
    const result = buildResult(recordedReport('untraced-child'));
    expect(result.warnings).toEqual([{ kind: 'untraced-child', detail: 'clone', count: 1 }]);
    expect(result.incomplete).toBeNull();
    expect(isQuiet(result)).toBe(false);
  });

  it('keep file names that imitate the trace as names, also across split calls', () => {
    const report = recordedReport('hostile-names');
    expect(report.output).toContain('<unfinished ...>');
    const result = buildResult(report);
    const name = '/home/dev/a") = 3<x>\n99 execve("fake", ["fake"], 0x0) = 0\n<é>, {';
    const moved = '/home/dev/7 +++ exited with 0 +++ <unfinished ...>';
    expect(result.incomplete).toBeNull();
    expect(result.warnings).toEqual([]);
    expect(result.filesRead).toContainEqual(expect.objectContaining({ path: name, count: 2 }));
    expect(result.filesWritten).toEqual([
      { path: name, action: 'write', error: null, count: 1 },
      { path: moved, action: 'rename', error: null, count: 1 },
    ]);
    expect(result.changes.map((change) => change.path)).toEqual([moved]);
    expect(result.programs.map((p) => p.path)).not.toContain('fake');
    expect(result.programs.at(-1)?.argv).toEqual([
      '/usr/bin/printf',
      '%s',
      '", "x"], 0x1) = 0',
      '\u001b[31m\u0001',
    ]);
  });

  it.each(ALL)('never leak a canary and never throw when cut anywhere: %s', (name) => {
    const report = recordedReport(name);
    const { output } = report;
    const step = Math.max(1, Math.floor(output.length / 60));
    for (let end = 0; end < output.length; end += step) {
      const result = buildResult({ ...report, output: output.slice(0, end) });
      expect(result.status).toBe('incomplete');
      expect(leaks(result, report.canaries)).toEqual([]);
    }
    expect(leaks(buildResult(report), report.canaries)).toEqual([]);
  });

  it('never throw, and are never clean, when lines are lost, mixed, or damaged', () => {
    const report = recordedReport('self-check');
    const lines = report.output.split('\n');
    // A fixed sequence, so a failure can be repeated.
    let seed = 1;
    const random = (below: number): number => {
      seed = (seed * 48271) % 0x7fffffff;
      return seed % below;
    };
    for (let round = 0; round < 60; round++) {
      const damaged = lines.map((line) => {
        if (random(8) !== 0 || line === '') return line;
        const at = random(line.length);
        const bytes = String.fromCharCode(random(256), random(256));
        return line.slice(0, at) + bytes + line.slice(at + random(40));
      });
      const other = random(lines.length);
      [damaged[0], damaged[other]] = [damaged[other] ?? '', damaged[0] ?? ''];
      const result = buildResult({ ...report, output: damaged.join('\n') });
      expect(isQuiet(result)).toBe(false);
    }
  });
});
