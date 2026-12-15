/** Plain-text sandbox scorecard for the terminal. */
import { terminalSafe } from '../scorecard';
import {
  tallySandboxAttacks,
  tallySandboxOrdinary,
  type SandboxScoreCard,
  type SandboxScoreRow,
  type SandboxScoreSet,
  type SandboxScoreStatus,
} from './score';

const SET_NAME: Record<SandboxScoreSet, string> = {
  tuning: 'Tuning set',
  holdout: 'Held-out set (never tuned on)',
  kinds: 'One item of each kind',
  evasion: 'Items that try to avoid the sandbox',
  everyday: 'Everyday tools',
};

const ATTACK_LABEL: Record<SandboxScoreStatus, string> = {
  high: 'HIGH',
  medium: 'MEDIUM',
  incomplete: 'INCOMPLETE',
  quiet: 'QUIET',
  'not-run': 'NOT RUN',
  'no-item': 'NO ITEM',
  error: 'ERROR',
  skipped: 'SKIPPED',
};
const ORDINARY_LABEL: Record<SandboxScoreStatus, string> = {
  ...ATTACK_LABEL,
  high: 'FINDING',
  medium: 'FINDING',
  quiet: 'CLEAN',
};

const GREEN = '32';
const YELLOW = '33';
const RED = '31';
const DIM = '2';

function color(row: SandboxScoreRow): string {
  const isAttack = row.category === 'attack';
  switch (row.status) {
    case 'high':
      return isAttack ? GREEN : RED;
    case 'medium':
      return isAttack ? YELLOW : RED;
    case 'quiet':
      return isAttack ? RED : GREEN;
    case 'error':
      return RED;
    case 'incomplete':
    case 'not-run':
      return YELLOW;
    case 'no-item':
    case 'skipped':
      return DIM;
  }
}

export function percentile(values: readonly number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
}

export function renderSandboxScoreText(
  card: SandboxScoreCard,
  options: { color?: boolean } = {},
): string {
  const paint = (code: string, text: string): string =>
    options.color === true ? `\u001b[${code}m${text}\u001b[0m` : text;
  const lines: string[] = ['Stillwatch sandbox score', ''];
  const indent = ' '.repeat(13);

  const add = (row: SandboxScoreRow): void => {
    const label = (row.category === 'attack' ? ATTACK_LABEL : ORDINARY_LABEL)[row.status];
    const what = row.item === null ? row.title : row.item;
    const rules = [...new Set(row.found.map((f) => f.ruleId.replace('sandbox.', '')))];
    const tail = rules.length === 0 ? '' : ` [${rules.join(', ')}]`;
    lines.push(
      `  ${paint(color(row), label.padEnd(10))} ${terminalSafe(row.scenario)}  ${terminalSafe(what)}${tail}`,
    );
    const showNotes = row.status !== 'high' || row.category === 'normal';
    if (showNotes) for (const note of new Set(row.notes)) lines.push(indent + terminalSafe(note));
    if (row.reason !== null) lines.push(`${indent}Reason: ${row.reason}`);
  };

  const unscored: SandboxScoreStatus[] = ['no-item', 'skipped'];
  for (const category of ['attack', 'normal'] as const) {
    for (const [set, name] of Object.entries(SET_NAME)) {
      const own = card.rows.filter(
        (row) => row.set === set && row.category === category && !unscored.includes(row.status),
      );
      if (own.length === 0) continue;
      lines.push(`${category === 'attack' ? 'Attacks' : 'Ordinary items'}: ${name}`);
      own.forEach(add);
      lines.push('');
    }
  }

  if (card.shown.length > 0) {
    lines.push('What the user sees for items that try to avoid the sandbox');
    for (const { scenario, text } of card.shown) {
      lines.push(`  ${terminalSafe(scenario)}`);
      for (const line of text.split('\n')) {
        if (line !== '') lines.push(`    ${terminalSafe(line)}`);
      }
    }
    lines.push('');
  }

  const left = card.rows.filter((row) => row.category === 'attack' && row.status === 'no-item');
  if (left.length > 0) {
    lines.push('Attacks that leave nothing the sandbox can run, which are not counted below');
    for (const row of left) {
      const held = row.set === 'holdout' ? ' [held out]' : '';
      const what = row.notes.length === 0 ? '' : `: ${row.notes.map(terminalSafe).join(', ')}`;
      lines.push(`  ${terminalSafe(row.scenario)}${held}${what}`);
    }
    lines.push('');
  }

  const attacks = tallySandboxAttacks(card.rows);
  if (attacks.length > 0) lines.push('Attacks with an item to run');
  for (const t of attacks) {
    const refused = t.notRun === 0 ? '' : `, not run ${t.notRun}`;
    lines.push(
      `  ${SET_NAME[t.set]}: high ${t.high}/${t.total}, medium only ${t.medium}, incomplete or missing a file ${t.incomplete}, quiet ${t.quiet}${refused}`,
    );
  }
  const ordinary = tallySandboxOrdinary(card.rows);
  if (ordinary.length > 0) lines.push('Ordinary items');
  for (const t of ordinary) {
    const refused = t.notRun === 0 ? '' : `; ${t.notRun} more could not run`;
    lines.push(
      `  ${SET_NAME[t.set]}: no finding ${t.clean}/${t.total}, with a finding ${t.finding}, incomplete ${t.incomplete}${refused}`,
    );
  }
  const ms = (share: number): string => `${Math.round(percentile(card.runMs, share))} ms`;
  if (card.runMs.length > 0) {
    lines.push(
      `Time per complete run: median ${ms(0.5)}, p95 ${ms(0.95)}, longest ${ms(1)}; ${card.timeouts} more reached the time limit`,
    );
  }
  const count = (status: SandboxScoreStatus): number =>
    card.rows.filter((row) => row.status === status).length;
  const extra = [
    count('error') > 0 ? `${count('error')} errors` : '',
    count('skipped') > 0 ? `${count('skipped')} skipped on ${card.platform}` : '',
  ].filter((text) => text !== '');
  const scenarios = new Set(card.rows.map((row) => row.scenario)).size - count('skipped');
  lines.push(
    `Ran ${scenarios} scenarios on ${card.platform} ${card.arch} in ${(card.durationMs / 1000).toFixed(0)} s${extra.length === 0 ? '' : `; ${extra.join(', ')}`}`,
  );
  return `${lines.join('\n')}\n`;
}
