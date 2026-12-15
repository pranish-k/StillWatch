/** Finds the script files a command starts, so they can go into the sandbox with it. */
import { parseShell } from '@stillwatch/facts';
import { baseName, isWithin, resolvePath } from '@stillwatch/schema';

const INTERPRETERS = new Set(['sh', 'bash', 'dash', 'zsh', 'node', 'python', 'python3', 'tsx']);
const SOURCE = new Set(['source', '.']);
/** Where programs of the system itself are. The image has its own. */
const SYSTEM = ['/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/local/bin', '/opt/homebrew/bin'];

export type StartedFiles = {
  /** Absolute paths below the home or project directory, in the order they are started. */
  scripts: string[];
  /** Programs somewhere else on this computer, such as inside an application. */
  elsewhere: string[];
};

/** An assignment of a plain path, or the use of a variable. */
const VARIABLE =
  /(?<![\w$])([A-Za-z_]\w*)=("[^"\n]*"|'[^'\n]*'|[^\s;&|()"']*)|\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/g;

/**
 * Tools name their directory once, as in `export NVM_DIR="$HOME/.nvm"`, and
 * load their files from there. This puts such a path where it is used.
 */
function withKnownVariables(text: string): string {
  const known = new Map<string, string>();
  const expand = (value: string): string =>
    value.replace(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/g, (whole, plain, braced) => {
      return known.get(String(plain ?? braced)) ?? whole;
    });
  return text.replace(
    VARIABLE,
    (whole: string, name?: string, value?: string, plain?: string, braced?: string) => {
      if (name === undefined || value === undefined) {
        return known.get(plain ?? braced ?? '') ?? whole;
      }
      const path = expand(value.replace(/^(["'])(.*)\1$/, '$2'));
      const isPath = /^(?:~|\$HOME|\$\{HOME\}|)\/[^$`*?]*$/.test(path);
      if (isPath && name !== 'HOME') known.set(name, path);
      else known.delete(name);
      return whole;
    },
  );
}

/**
 * `text` is shell text with this computer's paths. Only what is started counts:
 * a file that is merely read, such as a credential, is never in the result.
 */
export function startedFiles(
  text: string,
  context: { cwd: string; home: string; project: string | null },
): StartedFiles {
  const { home, project } = context;
  const found: StartedFiles = { scripts: [], elsewhere: [] };
  // Claude Code sets this for hooks, and git runs a hook at the top of the repository.
  const command = withKnownVariables(text)
    .replace(/\$\{CLAUDE_PROJECT_DIR(?::-[^}]*)?\}|\$CLAUDE_PROJECT_DIR\b/g, project ?? context.cwd)
    .replace(/\$\(git rev-parse --show-toplevel\)/g, project ?? context.cwd);
  for (const { argv, program, cwd } of parseShell(command, context.cwd, home).commands) {
    const at = argv.findIndex((word) => baseName(word) === program);
    if (program === '' || at === -1) continue;
    const word = argv[at] ?? '';
    const words = [word];
    if (INTERPRETERS.has(program) || SOURCE.has(program)) {
      const next = argv.slice(at + 1).find((arg) => !arg.startsWith('-'));
      // After -c or -e comes code, not a file. The shell parser already looked inside sh -c.
      if (next !== undefined && !/^-\w*[ce]$/.test(argv[at + 1] ?? '')) words.push(next);
    }
    for (const [index, name] of words.entries()) {
      const isPath = name.includes('/') || index > 0;
      if (!isPath || /[$`*?]/.test(name.replace(/^\$(?:HOME|\{HOME\})\//, ''))) continue;
      const path = resolvePath(cwd ?? context.cwd, name, home);
      if (isWithin(path, home) || (project !== null && isWithin(path, project))) {
        if (!found.scripts.includes(path)) found.scripts.push(path);
      } else if (index === 0 && !SYSTEM.some((dir) => isWithin(path, dir))) {
        if (!found.elsewhere.includes(path)) found.elsewhere.push(path);
      }
    }
  }
  return found;
}
