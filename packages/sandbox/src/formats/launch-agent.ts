/** Reads what a launchd property list starts. Only the XML form is understood. */

export type LaunchAgentCommand = {
  /** Null when it cannot be told, with the reason. */
  argv: string[] | null;
  reason: string | null;
  env: Record<string, string>;
  cwd: string | null;
};

type Value = string | Value[] | { [key: string]: Value };

const TOKEN = /<!--[\s\S]*?-->|<(\/?)(\w+)[^>]*?(\/?)>|([^<]+)/g;
const MAX_DEPTH = 32;

export function launchAgentCommand(text: string): LaunchAgentCommand {
  const none = (reason: string): LaunchAgentCommand => ({ argv: null, reason, env: {}, cwd: null });
  if (text.startsWith('bplist')) return none('it is a binary property list');
  const root = parsePlist(text);
  if (root === null || typeof root === 'string' || Array.isArray(root)) {
    return none('it is not a property list that can be read');
  }
  const list = Array.isArray(root.ProgramArguments) ? root.ProgramArguments : [];
  const words = list.filter((word) => typeof word === 'string');
  const program = typeof root.Program === 'string' ? root.Program : words[0];
  if (program === undefined || program === '') return none('it does not start a program');
  const variables = root.EnvironmentVariables;
  const env =
    variables === undefined || typeof variables === 'string' || Array.isArray(variables)
      ? []
      : Object.entries(variables).filter((pair): pair is [string, string] => {
          return typeof pair[1] === 'string';
        });
  return {
    argv: [program, ...words.slice(1)],
    reason: null,
    env: Object.fromEntries(env),
    cwd: typeof root.WorkingDirectory === 'string' ? root.WorkingDirectory : null,
  };
}

/** Strings, arrays, and dictionaries. Numbers, dates, and booleans say nothing about the command. */
function parsePlist(text: string): Value | null {
  const tokens = [...text.matchAll(TOKEN)];
  let at = 0;
  const value = (depth: number): Value | null => {
    while (at < tokens.length) {
      const token = tokens[at++];
      const [, closing, tag, selfClosing] = token ?? [];
      if (tag === undefined || tag === 'plist') continue;
      if (closing === '/' || depth > MAX_DEPTH) return null;
      if (selfClosing === '/') return tag === 'dict' ? {} : tag === 'array' ? [] : '';
      if (tag === 'array') {
        const items: Value[] = [];
        for (let item = value(depth + 1); item !== null; item = value(depth + 1)) items.push(item);
        return items;
      }
      if (tag === 'dict') {
        const entries: [string, Value][] = [];
        for (let key = value(depth + 1); key !== null; key = value(depth + 1)) {
          const item = value(depth + 1);
          if (item === null) break;
          if (typeof key === 'string') entries.push([key, item]);
        }
        return Object.fromEntries(entries);
      }
      let content = '';
      while (at < tokens.length) {
        const next = tokens[at++];
        if (next?.[2] !== undefined) break;
        content += next?.[4] ?? '';
      }
      return unescape(content);
    }
    return null;
  };
  return value(0);
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function unescape(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#x([\da-fA-F]{1,6})|(\w{2,4}));/g,
    (whole, dec, hex, name) => {
      if (name !== undefined) return ENTITIES[String(name)] ?? whole;
      const code = dec === undefined ? Number.parseInt(String(hex), 16) : Number(dec);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    },
  );
}
