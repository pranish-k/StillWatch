/**
 * Turns the command of an item that is not a file of its own, such as a cron
 * entry, into a shell script. The script is mounted like any other file, so
 * no part of the command is ever on a `docker` command line.
 */
import { pathKey } from '@stillwatch/schema';
import { SANDBOX_HOME, SANDBOX_PROJECT } from './layout';

export type ScriptContext = {
  /** The user's home directory on this computer. */
  home: string;
  /** The session's project root on this computer, or null when it had none. */
  project: string | null;
};

export type ItemCommand = {
  /** Shell text. */
  command: string;
  env: Readonly<Record<string, string>>;
  /** Directory on this computer it starts in, or null for the project. */
  cwd: string | null;
};

/** One argument as shell text that always means exactly this argument. */
export function quoteArgument(argument: string): string {
  if (/^[\w@%+=:,./-]+$/.test(argument)) return argument;
  return `'${argument.replaceAll("'", `'\\''`)}'`;
}

/** `text` with this computer's home and project directories replaced by the container's. */
export function toContainerPaths(text: string, { home, project }: ScriptContext): string {
  // The project is usually inside the home directory, so it goes first.
  const roots: [string, string][] = [];
  for (const [from, to] of [
    [project, SANDBOX_PROJECT],
    [home, SANDBOX_HOME],
  ] as const) {
    if (from === null || from === '/') continue;
    roots.push([from, to]);
    // macOS names /tmp and /var with and without /private.
    if (pathKey(from) !== from) roots.push([pathKey(from), to]);
    else if (/^\/(?:tmp|var|etc)\//.test(from)) roots.unshift([`/private${from}`, to]);
  }
  let out = text;
  for (const [from, to] of roots) {
    let at = out.indexOf(from);
    while (at !== -1) {
      const end = at + from.length;
      // "/Users/dev" is not part of "/Users/developer", or of "/mnt/Users/dev".
      const whole = !/[\w.-]/.test(out.charAt(end)) && !/[\w./-]/.test(out.charAt(at - 1));
      if (whole) out = out.slice(0, at) + to + out.slice(end);
      at = out.indexOf(from, at + (whole ? to.length : 1));
    }
  }
  return out.replace(HOST_TOOL, '$1');
}

/**
 * A tool the image has, at the place a package manager puts it on this
 * computer, such as /opt/homebrew/bin/node. The image has it somewhere else.
 */
const HOST_TOOL =
  /(?<![\w./-])\/(?:opt\/homebrew|usr\/local|opt\/local|home\/dev\/\.(?:nvm\/versions\/node|volta|asdf|local\/share\/mise\/installs\/node))\/(?:[\w@.-]+\/){0,3}(?:bin|shims)\/(node|npm|npx|python3|bash|zsh|sh|git|curl)(?![\w./-])/g;

/**
 * A script as it goes into the container: with the container's directories in
 * place of this computer's, so a script that names the home directory in full
 * finds the fake one. Anything that is not text is left as it is.
 */
export function toContainerFile(content: Uint8Array, context: ScriptContext): Uint8Array {
  const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  if (bytes.includes(0)) return content;
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) return content;
  const end = text.startsWith('#!') ? (text + '\n').indexOf('\n') : 0;
  // The interpreter line needs a full path, and `env` finds the image's own.
  const first = text.slice(0, end).replace(/^#!\s*(\S+)/, (line, program: string) => {
    const tool = toContainerPaths(program, context);
    return tool.includes('/') ? line : `#!/usr/bin/env ${tool}`;
  });
  return Buffer.from(first + toContainerPaths(text.slice(end), context));
}

/** The script that runs `command` the way its host would: in its directory, with its variables. */
export function commandScript(command: ItemCommand, context: ScriptContext): string {
  const lines = Object.entries(command.env)
    .filter(([name]) => /^[A-Za-z_]\w*$/.test(name) && !RESERVED.has(name))
    .map(([name, value]) => `export ${name}=${quoteArgument(toContainerPaths(value, context))}`);
  if (command.cwd !== null) {
    lines.push(`cd ${quoteArgument(toContainerPaths(command.cwd, context))} || exit 1`);
  }
  return [...lines, toContainerPaths(command.command, context), ''].join('\n');
}

/** Variables that say where the sandbox's own things are. */
const RESERVED = new Set(['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL']);
