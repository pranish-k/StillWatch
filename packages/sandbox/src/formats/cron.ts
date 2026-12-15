/** Reads the entries of a crontab. */

export type CronEntry = {
  /** Line number, from 1. */
  line: number;
  /** The whole line, with its schedule. */
  text: string;
  command: string;
  /** What cron gives the command: the text after its first unescaped "%". */
  stdin: string;
  env: Record<string, string>;
};

const SCHEDULE = /^(?:@\w+|(?:[\w*,/~?#-]+[ \t]+){4}[\w*,/~?#-]+)[ \t]+(.+)$/;
const ASSIGNMENT = /^([A-Za-z_]\w*)[ \t]*=[ \t]*(.*)$/;

/** `withUser`: system crontabs name the user before the command. */
export function cronEntries(text: string, withUser: boolean): CronEntry[] {
  const env: Record<string, string> = {};
  const entries: CronEntry[] = [];
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const set = ASSIGNMENT.exec(line);
    if (set?.[1] !== undefined) {
      env[set[1]] = (set[2] ?? '').replace(/^(["'])(.*)\1$/, '$2');
      continue;
    }
    let command = SCHEDULE.exec(line)?.[1];
    if (withUser) command = /^\S+[ \t]+(.+)$/.exec(command ?? '')?.[1];
    if (command === undefined) continue;
    const { before, after } = splitPercent(command);
    entries.push({ line: index + 1, text: line, command: before, stdin: after, env: { ...env } });
  }
  return entries;
}

/** An unescaped "%" ends the command, and later ones are line breaks in its input. */
function splitPercent(text: string): { before: string; after: string } {
  const parts = text.split(/(?<!\\)%/).map((part) => part.replaceAll('\\%', '%'));
  const [before = '', ...input] = parts;
  return { before, after: input.length === 0 ? '' : `${input.join('\n')}\n` };
}
