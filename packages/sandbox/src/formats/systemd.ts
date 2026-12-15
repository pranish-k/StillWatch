/** Reads what a systemd service unit starts. */

export type UnitCommands = {
  commands: string[][];
  /** Why there is no command, or null when there is one. */
  reason: string | null;
  env: Record<string, string>;
  cwd: string | null;
};

/** `home` is the user's home directory on this computer, which systemd writes as %h. */
export function unitCommands(text: string, home: string): UnitCommands {
  const expand = (word: string): string =>
    word.replace(/%([%hu])/g, (_, name) => (name === 'h' ? home : name === 'u' ? 'dev' : '%'));
  const unit: UnitCommands = { commands: [], reason: null, env: {}, cwd: null };
  let section = '';
  let isTimer = false;
  for (const raw of text.replace(/\\\r?\n/g, ' ').split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[(\w+)\]$/.exec(line);
    if (header !== null) {
      section = header[1] ?? '';
      isTimer ||= section === 'Timer';
      continue;
    }
    const setting = /^(\w+)\s*=\s*(.*)$/.exec(line);
    if (section !== 'Service' || setting === null) continue;
    const [, name = '', value = ''] = setting;
    if (/^ExecStart(?:Pre|Post)?$/.test(name)) {
      // An empty value clears the list, and the marks in front only change how systemd runs it.
      if (value === '') unit.commands = [];
      else unit.commands.push(splitWords(value.replace(/^[-@:+!]+/, '')).map(expand));
    } else if (name === 'Environment') {
      for (const word of splitWords(value)) {
        const at = word.indexOf('=');
        if (at > 0) unit.env[word.slice(0, at)] = expand(word.slice(at + 1));
      }
    } else if (name === 'WorkingDirectory') {
      unit.cwd = expand(value.replace(/^-/, '')).replace(/^~(?=\/|$)/, () => home);
    }
  }
  if (unit.commands.length === 0) {
    unit.reason = isTimer
      ? 'it is a timer, which starts a service with the same name'
      : 'it does not start a program';
  }
  return unit;
}

/** Splits a command as systemd does: quotes group words, and no shell is involved. */
function splitWords(text: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === '\\' && i + 1 < text.length) word = (word ?? '') + text.charAt(++i);
    else if (quote !== '') {
      if (c === quote) quote = '';
      else word = (word ?? '') + c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? '') + c;
  }
  if (word !== null) words.push(word);
  return words;
}
