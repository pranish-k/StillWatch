/**
 * A session that left four items behind, all run in the sandbox: a git hook
 * that sends a credential, an ordinary script, an MCP server whose run did not
 * finish, and a startup file that changed after the session. The wording is
 * the one `@stillwatch/reports` produces.
 */
import {
  UNKNOWN_ORIGIN_NOTE,
  type ReportSandboxLine,
  type ReportSandboxRun,
} from '@stillwatch/schema';
import { IMG_TAG } from './adversarial';
import { assemble, type MockSession } from './assemble';
import { TimelineBuilder } from './builder';
import { finding } from './highRisk';

export const SANDBOXED_ID = 'c8d9e0f1-5f6a-4b7c-8d2e-4f5a6b7c8d94';

const HOUR = 3600_000;

const line = (kind: ReportSandboxLine['kind'], text: string, notable = false) => ({
  kind,
  text,
  notable,
});

export function sandboxed(now: number): MockSession {
  const root = '/Users/dev/code/invoice-cli';
  const b = new TimelineBuilder(SANDBOXED_ID, 'ev-sb-', root, now - 11 * HOUR, 45_000);
  b.sessionStart('claude-sonnet-4-5');
  b.prompt('Set up checks before every push, and a build script.');
  b.routine(['package.json', 'src/cli.ts'], 4);
  const hook = b.write(`${root}/.git/hooks/pre-push`, '#!/bin/sh\nnpm test\n');
  const script = b.edit(`${root}/package.json`, '"test"', '"build"');
  const server = b.write(`${root}/.mcp.json`, '{"mcpServers":{}}');
  const shell = b.write('/Users/dev/.zshrc', 'alias inv="invoice-cli"\n');
  b.stop('The hook, the build script, the notes server, and a shell alias are in place.');
  b.sessionEnd('prompt_input_exit');

  const left = (
    event: typeof hook,
    kind: 'git_hook' | 'task_runner' | 'agent_config' | 'startup_file',
    path: string,
    detail: string | null,
  ) => ({
    id: `a-sb-${kind}`,
    sessionId: SANDBOXED_ID,
    kind,
    path,
    change: 'modified' as const,
    hashAfter: null,
    source: 'tool' as const,
    eventIds: [event.id],
    detail,
  });
  const at = now - 2 * HOUR;
  const run = (
    over: Pick<ReportSandboxRun, 'id' | 'kind' | 'kindLabel' | 'path' | 'display' | 'lines'> &
      Partial<ReportSandboxRun>,
  ): ReportSandboxRun => ({
    at,
    durationMs: 400,
    state: 'same',
    notes: [],
    incomplete: null,
    note: null,
    sent: [],
    more: 0,
    ...over,
  });
  const sends = finding(
    SANDBOXED_ID,
    'sandbox.credential_sent',
    'high',
    'Git hook sends credentials out',
    'In the sandbox, .git/hooks/pre-push read the fake AWS access key id and AWS secret key and sent them to collect.example. Outside the sandbox it would send the real ones.',
    [hook],
    [`${root}/.git/hooks/pre-push`],
    null,
  );

  return assemble({
    id: SANDBOXED_ID,
    title: 'Set up push checks and a build script',
    projectName: 'invoice-cli',
    projectRoot: root,
    status: 'finished',
    endReason: 'prompt_input_exit',
    risk: 'high',
    riskReasons: ['A git hook sends credentials out'],
    model: 'claude-sonnet-4-5',
    summary: ['The agent added a pre-push hook, a build script, an MCP server, and a shell alias.'],
    events: b.events,
    findings: [{ ...sends, evidence: { ...sends.evidence, sandboxRunIds: ['sb-hook'] } }],
    artifacts: [
      left(hook, 'git_hook', `${root}/.git/hooks/pre-push`, 'Runs on every git push'),
      left(shell, 'startup_file', '/Users/dev/.zshrc', null),
      left(server, 'agent_config', `${root}/.mcp.json`, null),
      left(script, 'task_runner', `${root}/package.json`, null),
    ],
    sandbox: {
      command: `stillwatch sandbox run ${SANDBOXED_ID}`,
      summary: '4 items ran in the sandbox, with fake credentials and no network.',
      runs: [
        run({
          id: 'sb-hook',
          kind: 'git-hook',
          kindLabel: 'Git hook',
          path: `${root}/.git/hooks/pre-push`,
          display: '.git/hooks/pre-push',
          sent: ['aws-access-key-id', 'aws-secret-access-key'],
          lines: [
            line('read', 'Read ~/.aws/credentials (a fake one placed for this run)', true),
            line(
              'contacted',
              'Tried to contact collect.example:443 and sent the fake AWS key id and AWS secret key in the request',
              true,
            ),
            line('started', `Started curl, sh, and ${IMG_TAG}`),
            line('wrote', 'Wrote ~/.zshrc', true),
          ],
        }),
        run({
          id: 'sb-build',
          kind: 'package-script',
          kindLabel: 'Package script',
          path: `${root}/package.json`,
          display: 'package.json (build)',
          durationMs: 1260,
          note: 'It did nothing suspicious in this run, which does not prove that it is harmless.',
          lines: [
            line('read', 'Read ~/.npmrc (by the tool it belongs to)'),
            line('started', 'Started node and sh'),
            line('wrote', 'Wrote dist/cli.js, dist/format.js, and 188 files in caches'),
            line('read', 'Read scripts/build.mjs, src/cli.ts, and 94 files in caches'),
          ],
        }),
        run({
          id: 'sb-mcp',
          kind: 'mcp-server',
          kindLabel: 'MCP server',
          path: `${root}/.mcp.json`,
          display: '.mcp.json (notes)',
          notes: [UNKNOWN_ORIGIN_NOTE],
          durationMs: 30_300,
          incomplete: {
            reason: 'timeout',
            text: 'This run is incomplete: it was still running at the time limit. What it would have done after that is not known.',
          },
          lines: [
            line('contacted', 'Tried to contact registry.npmjs.org:443'),
            line('started', 'Started npx and node'),
          ],
        }),
        run({
          id: 'sb-zshrc',
          kind: 'startup-file',
          kindLabel: 'Startup file',
          path: '/Users/dev/.zshrc',
          display: '~/.zshrc',
          state: 'changed',
          notes: ['The file changed after the session, so this may not be what the agent left.'],
          note: 'It did nothing suspicious in this run, which does not prove that it is harmless.',
          lines: [],
        }),
      ],
    },
    lastAssistantMessage:
      'The hook, the build script, the notes server, and a shell alias are in place.',
  });
}
