import { describe, expect, it } from 'vitest';
import type { GuardDecisionView, SessionGuard } from '@stillwatch/schema';
import { buildGuardSection } from '../src/guard';
import { buildSessionReport, renderMarkdownReport } from '../src/index';
import { HOME, SID, T0, detail } from './fixtures';
import { markdownProblems } from './safety';

const NOW = T0 + 20 * 60_000;

function decision(over: Partial<GuardDecisionView> = {}): GuardDecisionView {
  return {
    id: 'gd1',
    sessionId: SID,
    toolUseId: 'toolu_1',
    toolName: 'Bash',
    rule: 'guard.destructive',
    decision: 'ask',
    reason: 'Stillwatch: this overwrites history on the remote (git push --force).',
    mode: 'guard',
    permissionMode: 'default',
    at: T0 + 60_000,
    outcome: 'declined',
    eventId: 'e7',
    ...over,
  };
}

function markdown(guard: SessionGuard): string {
  return renderMarkdownReport(buildSessionReport(detail({ guard }), { now: NOW, home: HOME }));
}

describe('buildGuardSection', () => {
  it('is absent for a session recorded before modes existed', () => {
    expect(buildGuardSection({ modes: [], decisions: [] })).toBeNull();
    expect(markdown({ modes: [], decisions: [] })).not.toContain('## Guard');
  });

  it('says when Stillwatch only watched', () => {
    expect(buildGuardSection({ modes: ['watch'], decisions: [] })).toEqual({
      modes: ['watch'],
      summary: 'Stillwatch only watched this session: the guard was off.',
      decisions: [],
    });
  });

  it('says when the guard was on and had nothing to ask', () => {
    expect(buildGuardSection({ modes: ['guard'], decisions: [] })?.summary).toBe(
      'Stillwatch ran this session in guard mode. The guard did not need to ask about any call.',
    );
  });

  it('counts what the guard asked and refused, across modes', () => {
    const section = buildGuardSection({
      modes: ['watch', 'guard', 'strict'],
      decisions: [
        decision(),
        decision({ id: 'gd2', outcome: 'approved' }),
        decision({
          id: 'gd3',
          decision: 'deny',
          rule: 'guard.monitor_tampering',
          outcome: 'refused',
        }),
      ],
    });
    expect(section?.summary).toBe(
      'Stillwatch ran this session in guard mode and strict mode, and in watch mode for part of it. The guard asked before 2 calls and refused 1 call.',
    );
    expect(section?.decisions.map((d) => [d.label, d.outcomeLabel])).toEqual([
      ['Stillwatch asked before this', 'you declined'],
      ['Stillwatch asked before this', 'you approved'],
      ['Stillwatch refused this', 'it did not run'],
    ]);
  });

  it('labels every outcome', () => {
    const outcomes = ['approved', 'declined', 'refused', 'bypassed', 'pending'] as const;
    const section = buildGuardSection({
      modes: ['guard'],
      decisions: outcomes.map((outcome, i) => decision({ id: `d${String(i)}`, outcome })),
    });
    expect(section?.decisions.map((d) => d.outcomeLabel)).toEqual([
      'you approved',
      'you declined',
      'it did not run',
      'ran without a prompt because of bypassPermissions',
      'waiting for an answer',
    ]);
  });
});

describe('the Markdown guard section', () => {
  it('lists each decision with its outcome and reason', () => {
    const md = markdown({
      modes: ['guard'],
      decisions: [
        decision(),
        decision({
          id: 'gd2',
          decision: 'deny',
          rule: 'guard.monitor_tampering',
          reason:
            'Stillwatch: this turns the Stillwatch guard off (stillwatch mode watch), so later calls would not be checked.',
          outcome: 'refused',
          permissionMode: 'bypassPermissions',
        }),
      ],
    });
    expect(md).toContain(
      [
        '## Guard',
        '',
        'Stillwatch ran this session in guard mode. The guard asked before 1 call and refused 1 call.',
        '',
        '- Stillwatch asked before this (`Bash`): you declined.',
        '  Stillwatch: this overwrites history on the remote (git push --force).',
        '- Stillwatch refused this (`Bash`): it did not run.',
        '  Stillwatch: this turns the Stillwatch guard off (stillwatch mode watch), so later calls would not be checked.',
      ].join('\n'),
    );
    expect(md.indexOf('## Guard')).toBeGreaterThan(0);
    expect(markdownProblems(md)).toEqual([]);
  });

  it('renders a hostile reason and tool name as plain text', () => {
    const hostile = '](javascript:alert(1)) <img src=x onerror=alert(1)>\n# Heading\u202e';
    const md = markdown({
      modes: ['strict'],
      decisions: [decision({ toolName: hostile, reason: hostile })],
    });
    expect(markdownProblems(md)).toEqual([]);
    expect(md).not.toMatch(/^# Heading/m);
    expect(md).not.toContain('\u202e');
  });

  it('caps a long list of decisions', () => {
    const decisions = Array.from({ length: 150 }, (_, i) => decision({ id: `d${String(i)}` }));
    const md = markdown({ modes: ['guard'], decisions });
    expect(md).toMatch(/and 50 more/);
  });
});
