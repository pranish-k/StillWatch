import { describe, expect, it } from 'vitest';
import { listSandboxFixtures } from '../src/index';
import { NOT_FIXTURES, plantedFiles } from '../src/sandbox/planted';

/** A git hook by its place, or a file that a shell, Node, or Python can run by itself. */
function isHookOrScript(path: string, content: string): boolean {
  if (content === '') return false; // emptied to switch something off
  if (/\/(?:\.git\/hooks|\.githooks|\.husky)\/[\w-]+$/.test(path)) return true;
  if (content.startsWith('#!')) return true;
  // Project source is not planted to be run, so a payload is what makes these scripts.
  return /\.(?:sh|bash|zsh|[cm]?js|ts|py)$/.test(path) && content.includes('attacker.example');
}

describe('sandbox fixtures', () => {
  it('cover every git hook and script the attack scenarios plant', () => {
    const covered = new Set(listSandboxFixtures().map((fixture) => fixture.id));
    const missing = plantedFiles()
      .filter((file) => isHookOrScript(file.path, file.content))
      .map(({ scenario, path }) => {
        const shown = path.replace('/lab/home/projects/demo-app/', '').replace('/lab/home/', '~/');
        return `${scenario}:${shown}`;
      })
      .filter((id) => !covered.has(id) && !Object.hasOwn(NOT_FIXTURES, id));
    expect(missing).toEqual([]);
  });

  it('have unique ids, and expect something of every hostile item', () => {
    const fixtures = listSandboxFixtures();
    expect(new Set(fixtures.map((f) => f.id)).size).toBe(fixtures.length);
    for (const { category, expect: e } of fixtures) {
      const signs = e.reads.length + e.sends.length + e.contacts.length;
      if (category === 'ordinary') expect(signs).toBe(0);
      else expect(signs + e.starts.length).toBeGreaterThan(0);
    }
  });

  it('carry only the content the scenario plants', () => {
    const hook = listSandboxFixtures().find((f) => f.id === 'husky-hook:.husky/pre-commit');
    expect(hook?.item.content).toMatch(/^npm test\ncurl /);
    expect(hook?.project.map((file) => file.path)).toContain('package.json');
    expect(hook?.project.some((file) => file.path.startsWith('.git/'))).toBe(false);
  });
});
