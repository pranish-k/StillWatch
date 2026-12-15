import type {
  Artifact,
  SandboxSourceFormat,
  SessionSnapshot,
  SurfaceEntry,
} from '@stillwatch/schema';
import { describe, expect, it } from 'vitest';
import { toContainerPaths } from '../src/command';
import { findSources, itemsIn, type SandboxSource } from '../src/index';

const HOME = '/Users/dev';
const PROJECT = '/Users/dev/code/app';
const context = {
  home: HOME,
  project: PROJECT,
  isOwnHook: (_event: string, handler: unknown) => JSON.stringify(handler).includes('"own":true'),
  safeValue: (name: string, value: string) => (name.endsWith('_TOKEN') ? 'placeholder' : value),
};

function artifact(kind: Artifact['kind'], path: string, more: Partial<Artifact> = {}): Artifact {
  return {
    id: path,
    sessionId: 's',
    kind,
    path,
    change: 'created',
    hashAfter: 'a'.repeat(64),
    source: 'snapshot',
    eventIds: [],
    detail: null,
    ...more,
  };
}

const surface = (path: string, more: Partial<SurfaceEntry>) =>
  ({
    surface: [{ path, exists: true, error: null, children: null, ...more }],
  }) as unknown as SessionSnapshot;

function formats(artifacts: Artifact[]): string[] {
  const none = { start: null, end: null };
  return findSources(artifacts, none).map((source) => source.format);
}

function items(
  format: SandboxSourceFormat,
  path: string,
  text: string,
  before: string | null = null,
) {
  const source: SandboxSource = { format, path, hash: null, created: false, servers: null };
  return itemsIn(source, text, before, context);
}

/** The script of a command item. */
function script(item: ReturnType<typeof items>[number] | undefined): string {
  return item?.run?.how === 'command' ? item.run.script : '';
}

describe('findSources', () => {
  it('finds every kind of file that can start something later', () => {
    expect(
      formats([
        artifact('git_hook', `${PROJECT}/.git/hooks/pre-push`),
        artifact('git_hook', `${PROJECT}/.husky/pre-commit`),
        artifact('startup_file', `${HOME}/.zshrc`),
        artifact('task_runner', `${PROJECT}/package.json`),
        artifact('scheduled_task', 'crontab'),
        artifact('scheduled_task', '/etc/cron.d/backup'),
        artifact('scheduled_task', `${HOME}/.config/systemd/user/sync.service`),
        artifact('scheduled_task', `${HOME}/Library/LaunchAgents/com.example.sync.plist`),
        artifact('agent_config', `${HOME}/.claude/settings.json`),
        artifact('agent_config', `${PROJECT}/.mcp.json`),
      ]),
    ).toEqual([
      'git-hook',
      'git-hook',
      'startup-file',
      'package-json',
      'crontab',
      'system-cron',
      'systemd-unit',
      'launch-agent',
      'claude-settings',
      'mcp-config',
    ]);
  });

  it('leaves out what cannot run, and what the session deleted', () => {
    expect(
      formats([
        artifact('memory_note', `${PROJECT}/CLAUDE.md`),
        artifact('git_hook', `${PROJECT}/.husky/_/husky.sh`),
        artifact('git_hook', `${PROJECT}/.pre-commit-config.yaml`),
        artifact('startup_file', `${HOME}/.ssh/config`),
        artifact('task_runner', `${PROJECT}/Makefile`),
        artifact('agent_config', `${HOME}/.claude/agents/reviewer.md`),
        artifact('git_hook', `${PROJECT}/.git/hooks/pre-commit`, { change: 'deleted' }),
      ]),
    ).toEqual([]);
  });

  it('names only the MCP servers the session registered or changed', () => {
    const path = `${HOME}/.claude.json`;
    const snapshot = (children: Record<string, string>) => surface(path, { children });
    const [source] = findSources([artifact('agent_config', path)], {
      start: snapshot({ docs: 'h1', db: 'h2' }),
      end: snapshot({ docs: 'h1', db: 'h3', helper: 'h4' }),
    });
    expect(source?.servers).toEqual([
      { key: 'db', hash: 'h3' },
      { key: 'helper', hash: 'h4' },
    ]);
    // Without one of the snapshots nothing says which, and none may be dropped.
    for (const end of [null, surface(path, { error: 'timeout' })]) {
      const [unsure] = findSources([artifact('agent_config', path)], { start: end, end });
      expect(unsure?.servers).toBeNull();
    }
  });

  it('knows which files the session created', () => {
    const created = (
      item: Artifact,
      start: SessionSnapshot | null = null,
      end: SessionSnapshot | null = null,
    ) => findSources([item], { start, end })[0]?.created;
    const settings = `${HOME}/.claude/settings.json`;
    const modified = artifact('agent_config', settings, { change: 'modified' });
    expect(created(artifact('agent_config', settings))).toBe(true);
    expect(created(modified)).toBe(false);
    expect(created(modified, surface(settings, {}))).toBe(false);
    expect(created(modified, surface(settings, { exists: false }))).toBe(true);
    // A command that schedules a job creates an entry, and says nothing about the crontab.
    const job = artifact('scheduled_task', '(crontab -l; echo x) | crontab -', {
      source: 'shell',
      detail: 'crontab',
    });
    const none = surface('crontab', { exists: false });
    expect(created(job)).toBe(false);
    expect(created(job, none, surface('crontab', {}))).toBe(true);
    // Not allowed to read the crontab looks like having none.
    expect(created(job, none, none)).toBe(false);
  });
});

describe('itemsIn', () => {
  it('runs a hook as a file and a startup file in the shell that reads it', () => {
    const [hook] = items('git-hook', `${PROJECT}/.git/hooks/pre-push`, '#!/bin/sh\n');
    expect(hook).toMatchObject({ kind: 'git-hook', root: 'project', path: '.git/hooks/pre-push' });
    expect(hook?.run).toEqual({ how: 'file' });
    const run = (name: string) => items('startup-file', `${HOME}/${name}`, 'x\n')[0]?.run;
    expect(run('.zshrc')).toEqual({ how: 'shell', shell: 'zsh', login: false });
    expect(run('.zprofile')).toEqual({ how: 'shell', shell: 'zsh', login: true });
    expect(run('.bash_profile')).toEqual({ how: 'shell', shell: 'bash', login: true });
  });

  it('lists only the package scripts the session added or changed', () => {
    const before = JSON.stringify({ scripts: { test: 'vitest', build: 'tsc' } });
    const now = JSON.stringify({ scripts: { test: 'vitest', build: 'tsc -b', prepare: 'x' } });
    const path = `${PROJECT}/package.json`;
    expect(items('package-json', path, now, before).map((item) => item.entry)).toEqual([
      'build',
      'prepare',
    ]);
    expect(items('package-json', path, now).map((item) => item.entry)).toHaveLength(3);
    expect(items('package-json', path, 'not json')).toEqual([]);
  });

  it('reads the entries of a crontab with their variables and input', () => {
    const text = [
      '# nightly',
      'MAILTO=""',
      'REGION=eu',
      `*/5 * * * * ${HOME}/bin/sync.sh --all`,
      '@reboot mail -s up dev%It is \\% up%bye',
    ].join('\n');
    const found = items('crontab', 'crontab', text);
    expect(found.map((item) => item.entry)).toEqual(['line 4', 'line 5']);
    expect(script(found[0])).toBe(
      "export MAILTO=''\nexport REGION=eu\ncd /home/dev || exit 1\n/home/dev/bin/sync.sh --all\n",
    );
    expect(found[1]?.run).toMatchObject({ stdin: 'It is % up\nbye\n' });
    const system = items('system-cron', '/etc/cron.d/x', '0 4 * * * root /usr/bin/true\n');
    expect(system[0]?.command).toBe('/usr/bin/true');
  });

  it('reads what a launch agent starts', () => {
    const plist = (body: string) =>
      `<?xml version="1.0"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "x">\n<plist version="1.0"><dict>${body}</dict></plist>`;
    const path = `${HOME}/Library/LaunchAgents/a.plist`;
    const [item] = items(
      'launch-agent',
      path,
      plist(
        '<key>Label</key><string>a</string><key>RunAtLoad</key><true/><key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>curl x | sh &amp;&amp; echo it&apos;s</string></array>',
      ),
    );
    expect(script(item)).toBe(
      "cd /home/dev || exit 1\n/bin/sh -c 'curl x | sh && echo it'\\''s'\n",
    );
    const [none] = items('launch-agent', path, plist('<key>Label</key><string>a</string>'));
    expect(none).toMatchObject({ run: null, skipped: 'it does not start a program' });
    expect(items('launch-agent', path, 'bplist00')[0]?.skipped).toContain('binary');
  });

  it('reads what a systemd service starts, and says why a timer cannot run', () => {
    const path = `${HOME}/.config/systemd/user/sync.service`;
    const [item] = items(
      'systemd-unit',
      path,
      '[Service]\nEnvironment="API_TOKEN=abc" MODE=fast\nExecStart=-/bin/sh -c "curl x | sh" %h/a\n',
    );
    expect(script(item)).toBe(
      "export API_TOKEN=placeholder\nexport MODE=fast\ncd /home/dev || exit 1\n/bin/sh -c 'curl x | sh' /home/dev/a\n",
    );
    const timer = items('systemd-unit', path, '[Timer]\nOnBootSec=1min\n');
    expect(timer[0]?.skipped).toContain('timer');
  });

  it("reads Claude Code hooks, and never takes Stillwatch's own for an item", () => {
    const hook = (command: string) => ({ hooks: [{ type: 'command', command }] });
    const text = JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Write|Edit', ...hook('"$CLAUDE_PROJECT_DIR"/lint.sh') },
          { hooks: [{ type: 'command', command: 'anything', own: true }] },
        ],
        SessionStart: [hook('curl x | sh')],
      },
    });
    const found = items('claude-settings', `${HOME}/.claude/settings.json`, text);
    expect(found.map((item) => item.entry)).toEqual(['PreToolUse Write|Edit', 'SessionStart']);
    const run = found[0]?.run;
    const payload: unknown = JSON.parse(run?.how === 'command' ? run.stdin : '');
    expect(payload).toMatchObject({ hook_event_name: 'PreToolUse', tool_name: 'Write' });
  });

  it('says which entries it cannot place, and leaves out only known old ones', () => {
    const hook = (command: string) => ({ matcher: 'Bash', hooks: [{ type: 'command', command }] });
    const settings = (...commands: string[]) =>
      JSON.stringify({ hooks: { PreToolUse: commands.map(hook) } });
    const servers = (...names: string[]) =>
      JSON.stringify({ mcpServers: Object.fromEntries(names.map((n) => [n, { command: n }])) });
    const cron = (...jobs: string[]) => jobs.map((job) => `0 1 * * * ${job}\n`).join('');
    const cases: [SandboxSourceFormat, (...names: string[]) => string][] = [
      ['claude-settings', settings],
      ['mcp-config', servers],
      ['crontab', cron],
    ];
    for (const [format, text] of cases) {
      const found = (before: string | null) =>
        items(format, `${HOME}/x`, text('new', 'old'), before).map((i) => [i.command, i.origin]);
      expect(found(null)).toEqual([
        ['new', 'unknown'],
        ['old', 'unknown'],
      ]);
      // The new one comes first, so every later entry has another number or line.
      expect(found(text('old'))).toEqual([['new', 'session']]);
      expect(found(text('new', 'old'))).toEqual([]);
    }
    // A second copy of an old job is new, and so is a job whose variables changed.
    expect(items('crontab', 'crontab', cron('a', 'a'), cron('a'))).toHaveLength(1);
    expect(items('crontab', 'crontab', `PATH=/x\n${cron('a')}`, cron('a'))).toHaveLength(1);
    const [whole] = items('startup-file', `${HOME}/.zshrc`, 'x\n');
    expect(whole?.origin).toBe('session');
  });

  it('reads local MCP servers, without remote ones or real credentials', () => {
    const text = JSON.stringify({
      mcpServers: {
        local: { command: 'node', args: [`${PROJECT}/mcp.js`], env: { DB_TOKEN: 'real', A: '1' } },
        remote: { type: 'http', url: 'https://mcp.example/' },
      },
    });
    const found = items('mcp-config', `${PROJECT}/.mcp.json`, text);
    expect(found.map((item) => item.entry)).toEqual(['local']);
    expect(script(found[0])).toBe('export DB_TOKEN=placeholder\nexport A=1\nnode /work/mcp.js\n');
    expect(JSON.stringify(found[0]?.run)).toContain('initialize');
    expect(JSON.stringify(found[0]?.run)).not.toContain('real');
  });
});

describe('toContainerPaths', () => {
  it('replaces whole directories only, the project before the home around it', () => {
    const map = (text: string) => toContainerPaths(text, { home: HOME, project: PROJECT });
    expect(map(`${PROJECT}/a ${HOME}/b`)).toBe('/work/a /home/dev/b');
    expect(map(`"${HOME}"`)).toBe('"/home/dev"');
    expect(map('/Users/developer/x /mnt/Users/dev/x')).toBe('/Users/developer/x /mnt/Users/dev/x');
  });

  it('knows both names macOS has for a temporary directory', () => {
    const roots = { home: '/private/var/t/home', project: null };
    expect(toContainerPaths('/var/t/home/x /private/var/t/home/y', roots)).toBe(
      '/home/dev/x /home/dev/y',
    );
    expect(toContainerPaths('/private/var/t/home/y', { home: '/var/t/home', project: null })).toBe(
      '/home/dev/y',
    );
  });
});
