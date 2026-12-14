import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionSnapshot, SurfaceSpec } from '@stillwatch/schema';
import { describe, expect, it } from 'vitest';
import { diffSnapshots } from '../src/index';
import { hashMcpServers } from '../src/mcp-servers';
import { isolateGit, snapshot, tempDir } from './helpers';

isolateGit();

const FAKE_TOKEN = ['sk', 'not', 'real', '0123456789'].join('-');

function setup() {
  const dir = tempDir();
  const path = join(dir, '.claude.json');
  const surface: SurfaceSpec[] = [
    {
      path,
      kind: 'mcp_servers',
      class: 'agent_config',
      label: 'Claude Code MCP servers',
      argv: null,
    },
  ];
  return {
    path,
    save: (state: unknown): void => {
      writeFileSync(path, typeof state === 'string' ? state : JSON.stringify(state));
    },
    take: (): Promise<SessionSnapshot> => snapshot(dir, { surface }),
  };
}

const docs = { type: 'stdio', command: 'docs-mcp', env: { TOKEN: FAKE_TOKEN } };

describe('MCP server snapshots', () => {
  it('names servers for all projects and for one project, without their contents', async () => {
    const s = setup();
    s.save({
      mcpServers: { docs },
      projects: { '/work/app': { mcpServers: { db: { command: 'db' } } }, '/b': {} },
    });
    const snap = await s.take();
    const entry = snap.surface[0]!;
    expect(entry).toMatchObject({ kind: 'mcp_servers', exists: true, error: null });
    expect(Object.keys(entry.children ?? {})).toEqual(['db (only in /work/app)', 'docs']);
    expect(JSON.stringify(snap)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(snap)).not.toContain('docs-mcp');
  });

  it('ignores everything else Claude Code writes to the file, and key order', async () => {
    const s = setup();
    s.save({ numStartups: 1, mcpServers: { docs }, projects: { '/a': { history: ['one'] } } });
    const start = await s.take();
    s.save({
      projects: { '/a': { history: ['two'], mcpServers: {} }, '/new': { mcpServers: {} } },
      mcpServers: { docs: { env: docs.env, command: docs.command, type: docs.type } },
      numStartups: 2,
    });
    expect((await diffSnapshots(start, await s.take())).surface).toEqual([]);
  });

  it('reports added, changed, and removed servers by name', async () => {
    const s = setup();
    s.save({ mcpServers: { docs, old: { command: 'a' } } });
    const start = await s.take();
    s.save({
      mcpServers: { docs: { ...docs, command: 'other' } },
      projects: { '/a': { mcpServers: { fresh: { url: 'https://x.example' } } } },
    });
    const diff = await diffSnapshots(start, await s.take());
    expect(diff.surface).toHaveLength(1);
    expect(diff.surface[0]).toMatchObject({
      kind: 'mcp_servers',
      change: 'modified',
      childChanges: [
        { name: 'docs', change: 'modified' },
        { name: 'fresh (only in /a)', change: 'created' },
        { name: 'old', change: 'deleted' },
      ],
    });
  });

  it('treats the first and last registered server as creation and deletion', async () => {
    const s = setup();
    s.save({ numStartups: 1 });
    const empty = await s.take();
    expect(empty.surface[0]!.exists).toBe(false);
    s.save({ mcpServers: { docs } });
    const one = await s.take();
    expect((await diffSnapshots(empty, one)).surface[0]).toMatchObject({
      change: 'created',
      childChanges: [{ name: 'docs', change: 'created' }],
    });
    expect((await diffSnapshots(one, empty)).surface[0]).toMatchObject({
      change: 'deleted',
      childChanges: [{ name: 'docs', change: 'deleted' }],
    });
  });

  it('reports a missing file as absent', async () => {
    expect((await setup().take()).surface[0]).toMatchObject({ exists: false, error: null });
  });

  it('reports unreadable state as an error that never quotes the file', async () => {
    const s = setup();
    s.save(`{"mcpServers": {"docs": ${FAKE_TOKEN}`);
    const bad = (await s.take()).surface[0]!;
    expect(bad.exists).toBe(false);
    expect(bad.error).toMatch(/not valid JSON/);
    expect(bad.error).not.toContain(FAKE_TOKEN);
  });

  it('follows a linked file, as Claude Code does', async () => {
    const s = setup();
    const target = join(tempDir(), 'dotfiles.json');
    writeFileSync(target, JSON.stringify({ mcpServers: { docs } }));
    symlinkSync(target, s.path);
    const entry = (await s.take()).surface[0]!;
    expect(entry.error).toBeNull();
    expect(Object.keys(entry.children ?? {})).toEqual(['docs']);
  });

  it('reports a directory or an unreadable file as an error', async () => {
    const dir = setup();
    mkdirSync(dir.path);
    const locked = setup();
    locked.save('{}');
    chmodSync(locked.path, 0);
    for (const s of [dir, locked]) {
      const entry = (await s.take()).surface[0]!;
      expect(entry.exists).toBe(false);
      expect(entry.error).not.toBeNull();
    }
  });

  it('handles hostile shapes as data', () => {
    for (const state of [null, [], 'x', { mcpServers: [] }, { projects: { a: null, b: [] } }]) {
      expect(hashMcpServers(state).servers).toEqual({});
    }
    const proto = JSON.parse('{"mcpServers":{"__proto__":{"command":"x"}}}') as unknown;
    const { servers } = hashMcpServers(proto);
    expect(Object.keys(servers)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(servers)).toBe(Object.prototype);
  });
});
