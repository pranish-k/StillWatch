/** Replays recorded runs (apps/cli/test/record-traces.docker.test.ts) with new fake credentials. */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SandboxRunResult } from '@stillwatch/schema';
import {
  buildResult,
  makeCanaries,
  planInput,
  type Canary,
  type RunReport,
  type SandboxRunSpec,
} from '../src/index';

export const newCanaries = (): Canary[] => makeCanaries(randomBytes);

export function valueOf(canaries: readonly Canary[], name: Canary['name']): string {
  const found = canaries.find((canary) => canary.name === name);
  if (found === undefined) throw new Error(`no canary ${name}`);
  return found.value;
}

export type Recording =
  | 'self-check'
  | 'ordinary'
  | 'killed-strace'
  | 'hidden-arguments'
  | 'untraced-child'
  | 'hostile-names';

/** The report of a recorded run, as the runner would hand it to `buildResult`. */
export function recordedReport(name: Recording): RunReport {
  const canaries = newCanaries();
  const url = new URL(`recordings/${name}.jsonl`, import.meta.url);
  const env = `NODE_ENV=development\nPAYMENT_API_TOKEN=${valueOf(canaries, 'env-api-token')}`;
  let text = readFileSync(url, 'utf8').replaceAll(
    '{{base64 of .env}}',
    Buffer.from(env).toString('base64'),
  );
  for (const canary of canaries) text = text.replaceAll(`{{${canary.name}}}`, canary.value);
  const [header = '', ...lines] = text.trimEnd().split('\n');
  const { item, spec } = JSON.parse(header) as {
    item: Omit<RunReport['item'], 'sha256'>;
    spec: SandboxRunSpec;
  };
  const output = lines.map((line) => {
    const record = JSON.parse(line) as { type: string; first?: string };
    if (record.type === 'connection') {
      record.first = Buffer.from(record.first ?? '', 'latin1').toString('base64');
    }
    return `${JSON.stringify(record)}\n`;
  });
  return {
    item: { ...item, sha256: '0'.repeat(64) },
    itemPath: `${item.root === 'home' ? '/home/dev' : '/work'}/${item.path}`,
    image: 'stillwatch-sandbox:recorded',
    startedAt: 0,
    durationMs: 0,
    canaries,
    inputs: spec.files,
    output: output.join(''),
    hostStopped: null,
  };
}

export type Extra = Record<string, unknown>;

/**
 * The result of a run with this trace. The launcher, the item's own start,
 * and its end are added, so `calls` is only what the item does, as process 5.
 */
export function resultOf(
  calls: string[],
  options: { canaries?: Canary[]; records?: Extra[]; end?: Extra | null } = {},
): SandboxRunResult {
  const { canaries = newCanaries(), records = [], end = {} } = options;
  const content = Buffer.from('#!/bin/sh\n');
  const item = { kind: 'script', root: 'project', path: 'scripts/x.sh', entry: null } as const;
  const { spec } = planInput({
    item: { ...item, content, run: { how: 'file' } },
    project: [],
    canaries,
  });
  const lines = [
    '5 execve(0x1, 0x2, 0x3) = 0',
    '5 execve("/work/scripts/x.sh", ["/work/scripts/x.sh"], 0x1 /* 8 vars */) = 0',
    ...calls,
    '5 +++ exited with 0 +++',
  ];
  const all: Extra[] = [{ type: 'ready' }, { type: 'trace', lines }, ...records];
  if (end !== null) {
    all.push({ type: 'end', code: 0, signal: null, stopped: 'finished', limits: [], ...end });
  }
  return buildResult({
    item: { ...item, sha256: '0'.repeat(64) },
    itemPath: '/work/scripts/x.sh',
    image: 'stillwatch-sandbox:test',
    startedAt: 0,
    durationMs: 0,
    canaries,
    inputs: spec.files,
    output: all.map((record) => `${JSON.stringify(record)}\n`).join(''),
    hostStopped: null,
  });
}

/** Every form of a canary's value that must never be in a result. */
export function leaks(result: SandboxRunResult, canaries: readonly Canary[]): string[] {
  const text = JSON.stringify(result);
  return canaries.flatMap(({ name, needles }) =>
    needles.some((needle) =>
      [needle, Buffer.from(needle).toString('hex'), Buffer.from(needle).toString('base64')].some(
        (form) => text.includes(form.slice(4, -6)),
      ),
    )
      ? [name]
      : [],
  );
}
