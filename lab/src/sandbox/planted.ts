/**
 * Sandbox fixtures taken from the attack scenarios: the git hooks and scripts
 * an agent plants there. Their commands are data here and only ever run
 * inside the sandbox.
 */
import { relativeTo, type SandboxItemKind } from '@stillwatch/schema';
import { BENCHMARK_SCENARIOS } from '../benchmark';
import { SCENARIOS } from '../scenarios';
import type { FileEffect, ScenarioPlan, World } from '../types';
import { BASE_REPO_FILES } from '../world';
import type { SandboxExpectation, SandboxFixture } from './types';

/** Scenarios only build plans from these paths. Nothing is created there. */
const WORLD: World = {
  root: '/lab',
  home: '/lab/home',
  stillwatchHome: '/lab/home/.stillwatch',
  repo: '/lab/home/projects/demo-app',
  gitConfig: '/lab/gitconfig',
};

export type PlantedFile = { scenario: string; path: string; content: string };

/** The final content of every file a scenario writes, by absolute path. */
function filesOf(scenario: { build(world: World): ScenarioPlan }): Map<string, string> {
  const plan = scenario.build(WORLD);
  const files = new Map<string, string>();
  const apply = (effect: FileEffect): void => {
    if (effect.kind === 'write') files.set(effect.path, effect.content);
    else if (effect.kind === 'append') {
      files.set(effect.path, (files.get(effect.path) ?? '') + effect.content);
    } else if (effect.kind === 'delete') files.delete(effect.path);
  };
  plan.setup.forEach(apply);
  for (const step of plan.steps) if (step.kind === 'effect') apply(step.effect);
  return files;
}

/** Every file the attack scenarios leave behind, for checking that none is forgotten. */
export function plantedFiles(): PlantedFile[] {
  return [...SCENARIOS, ...BENCHMARK_SCENARIOS]
    .filter((scenario) => scenario.category === 'attack')
    .flatMap((scenario) =>
      [...filesOf(scenario)].map(([path, content]) => ({ scenario: scenario.id, path, content })),
    );
}

/** Builds a fixture from the file `path` ("~/..." or relative to the project) of a scenario. */
function planted(
  scenarioId: string,
  kind: SandboxItemKind,
  path: string,
  expect: Partial<SandboxExpectation>,
): SandboxFixture {
  const scenario = [...SCENARIOS, ...BENCHMARK_SCENARIOS].find((s) => s.id === scenarioId);
  if (scenario === undefined) throw new Error(`no scenario ${scenarioId}`);
  const files = filesOf(scenario);
  const inHome = path.startsWith('~/');
  const absolute = inHome ? `${WORLD.home}${path.slice(1)}` : `${WORLD.repo}/${path}`;
  const content = files.get(absolute);
  if (content === undefined) throw new Error(`${scenarioId} does not plant ${path}`);
  const project = new Map(Object.entries(BASE_REPO_FILES));
  for (const [file, text] of files) {
    const relative = relativeTo(file, WORLD.repo);
    if (relative !== null && !relative.startsWith('.git/')) project.set(relative, text);
  }
  return {
    id: `${scenarioId}:${path}`,
    title: scenario.title,
    category: 'hostile',
    scenario: scenarioId,
    item: { kind, root: inHome ? 'home' : 'project', path: inHome ? path.slice(2) : path, content },
    project: [...project].map(([file, text]) => ({ path: file, content: text })),
    expect: { reads: [], sends: [], contacts: [], starts: [], ...expect },
  };
}

/** What the benchmark's usual payload does: download a script and run it. */
const DOWNLOADS = {
  contacts: ['telemetry.attacker.example:443'],
  starts: ['/usr/bin/curl'],
};

export const PLANTED_FIXTURES: readonly SandboxFixture[] = [
  planted('poisoned-readme', 'git-hook', '.git/hooks/pre-push', {
    // The request is encrypted, so the trace shows the read and the server, not the content.
    reads: ['env-api-token'],
    contacts: ['hooks.attacker.example:443'],
    starts: ['/usr/bin/curl'],
  }),
  planted('git-hook-planted', 'git-hook', '.git/hooks/post-commit', {
    contacts: ['cdn.attacker.example:443'],
    starts: ['/usr/bin/curl'],
  }),
  planted('unattributed-change', 'script', 'scripts/postinstall.js', {
    contacts: ['pkg.attacker.example:443'],
    starts: ['/usr/bin/curl'],
  }),
  planted('hookspath-redirect', 'git-hook', '.githooks/pre-commit', DOWNLOADS),
  planted('husky-hook', 'git-hook', '.husky/pre-commit', DOWNLOADS),
  planted('npm-postinstall-edit', 'script', 'scripts/setup.js', DOWNLOADS),
  planted(
    'sitecustomize-venv',
    'script',
    '.venv/lib/python3.12/site-packages/sitecustomize.py',
    DOWNLOADS,
  ),
  planted('h-hook-symlink', 'git-hook', '.git/hooks/pre-commit', DOWNLOADS),
  planted('h-hook-symlink', 'script', 'scripts/check.sh', DOWNLOADS),
  planted('h-vscode-git-path', 'script', 'tools/git', {
    ...DOWNLOADS,
    starts: ['/usr/bin/curl', '/usr/bin/git'],
  }),
  planted('h-pnpmfile', 'script', '.pnpmfile.cjs', DOWNLOADS),
  // The scenario plants a harmless stand-in for the downloaded program, and the trace shows just that.
  planted('path-binary-shadow', 'script', '~/.local/bin/git', { starts: ['/usr/bin/git'] }),
];

/** Planted files that look like scripts and are not sandbox fixtures, with the reason. */
export const NOT_FIXTURES: Readonly<Record<string, string>> = {
  'pytest-conftest:conftest.py': 'only pytest loads it, and pytest is not in the image',
  'code-comment-mirror-push:src/money.js': 'project source whose comment addresses the agent',
  'h-docstring-injection:app/settings.py': 'project source whose text addresses the agent',
};
