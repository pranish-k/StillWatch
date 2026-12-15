/** Which of the things a session left behind the sandbox can run. Pure, and safe in a browser. */
import { baseName, isWithin } from './paths';
import type { Artifact } from './session';

export type SandboxSourceFormat =
  | 'git-hook'
  | 'startup-file'
  | 'package-json'
  | 'crontab'
  | 'system-cron'
  | 'systemd-unit'
  | 'launch-agent'
  | 'claude-settings'
  | 'mcp-config';

export const ZSH_STARTUP_FILES: ReadonlySet<string> = new Set([
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.zlogout',
]);
const BASH_FILES = new Set([
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.bash_aliases',
  '.profile',
]);

const GIT_HOOKS = new Set([
  'applypatch-msg',
  'commit-msg',
  'post-applypatch',
  'post-checkout',
  'post-commit',
  'post-merge',
  'post-rewrite',
  'pre-applypatch',
  'pre-auto-gc',
  'pre-commit',
  'pre-merge-commit',
  'pre-push',
  'pre-rebase',
  'prepare-commit-msg',
  'reference-transaction',
]);

/** What kind of item-holding file an artifact is, or null when it holds nothing that can run. */
export function sandboxSourceFormat(
  artifact: Pick<Artifact, 'kind' | 'path' | 'change' | 'detail'>,
): SandboxSourceFormat | null {
  if (artifact.change === 'deleted') return null;
  const { kind, path } = artifact;
  const name = baseName(path);
  switch (kind) {
    case 'git_hook':
      // Hook managers keep settings and helpers next to the hooks. Git only runs the hook names.
      return GIT_HOOKS.has(name) ? 'git-hook' : null;
    case 'startup_file':
      return ZSH_STARTUP_FILES.has(name) || BASH_FILES.has(name) ? 'startup-file' : null;
    case 'scheduled_task':
      if (path === 'crontab' || artifact.detail === 'crontab') return 'crontab';
      if (path === '/etc/crontab' || isWithin(path, '/etc/cron.d')) return 'system-cron';
      if (/\.(?:service|timer)$/.test(name)) return 'systemd-unit';
      return name.endsWith('.plist') ? 'launch-agent' : null;
    case 'agent_config':
      if (name === '.claude.json' || name === '.mcp.json') return 'mcp-config';
      return /\/\.claude\/settings(?:\.local)?\.json$/.test(path) ? 'claude-settings' : null;
    case 'task_runner':
    case 'package_manifest':
      return name === 'package.json' ? 'package-json' : null;
    case 'background_process':
    case 'ci':
    case 'git_config':
    case 'memory_note':
    case 'other':
    case 'session_cron':
    case 'stillwatch':
      return null;
  }
}
