import { describe, expect, it } from 'vitest';
import {
  guardDecisionLine,
  guardReasonText,
  guardSummary,
  guardToolLabel,
  type GuardDecisionView,
  type SessionGuard,
} from '@stillwatch/schema';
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
      'Stillwatch ran this session in watch mode, then guard mode, then strict mode. The guard asked before 2 calls and refused 1 call.',
    );
    expect(section?.decisions.map((d) => [d.label, d.outcomeLabel])).toEqual([
      ['Asked before a Bash call', 'you declined'],
      ['Asked before a Bash call', 'you approved'],
      ['Refused a Bash call', 'it did not run'],
    ]);
  });

  it('labels every outcome', () => {
    const outcomes = [
      'approved',
      'declined',
      'refused',
      'ran_anyway',
      'bypassed',
      'pending',
    ] as const;
    const section = buildGuardSection({
      modes: ['guard'],
      decisions: outcomes.map((outcome, i) => decision({ id: `d${String(i)}`, outcome })),
    });
    expect(section?.decisions.map((d) => d.outcomeLabel)).toEqual([
      'you approved',
      'you declined',
      'it did not run',
      'it ran anyway',
      'ran without a prompt because of bypassPermissions',
      'waiting for an answer',
    ]);
    // Only a refused call that ran needs a note.
    expect(section?.decisions.map((d) => d.outcomeNote !== null)).toEqual([
      false,
      false,
      false,
      true,
      false,
      false,
    ]);
  });

  it('says in the summary when a refused call ran anyway', () => {
    const refused = { decision: 'deny', rule: 'guard.secret_sent', mode: 'strict' } as const;
    const section = buildGuardSection({
      modes: ['strict'],
      decisions: [
        decision({ id: 'a', ...refused, outcome: 'ran_anyway' }),
        decision({ id: 'b', ...refused, outcome: 'refused' }),
      ],
    });
    expect(section?.summary).toBe(
      'Stillwatch ran this session in strict mode. The guard refused 2 calls. One refused call ran anyway.',
    );
    expect(section?.decisions.map((d) => [d.label, d.outcomeLabel])).toEqual([
      ['Refused a Bash call', 'it ran anyway'],
      ['Refused a Bash call', 'it did not run'],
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
        '- Asked before a Bash call: you declined.',
        '  This overwrites history on the remote (git push --force).',
        '- Refused a Bash call: it did not run.',
        '  This turns the Stillwatch guard off (stillwatch mode watch), so later calls would not be checked.',
      ].join('\n'),
    );
    expect(md.indexOf('## Guard')).toBeGreaterThan(0);
    expect(markdownProblems(md)).toEqual([]);
  });

  it('warns under a refused call that ran anyway, before its reason', () => {
    const md = markdown({
      modes: ['strict'],
      decisions: [
        decision({
          decision: 'deny',
          rule: 'guard.secret_sent',
          reason: 'Stillwatch: this sends a secret to paste.example.net.',
          outcome: 'ran_anyway',
        }),
        decision({ id: 'gd2', decision: 'deny', outcome: 'refused' }),
      ],
    });
    expect(md).toContain(
      [
        '- Refused a Bash call: it ran anyway.',
        "  Warning: The call ran although Stillwatch refused it, so the refusal never reached Claude Code: another program sent this call to the guard, or the guard's hook was missing or bypassed.",
        '  This sends a secret to paste.example.net.',
        '- Refused a Bash call: it did not run.',
      ].join('\n'),
    );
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

describe('guard text shared by the reports and the dashboard', () => {
  it('drops the leading "Stillwatch: " of a stored reason and capitalizes the rest', () => {
    expect(
      guardReasonText('Stillwatch: this overwrites history on the remote (git push --force).'),
    ).toBe('This overwrites history on the remote (git push --force).');
    // Further reasons stay on their own lines, as the guard wrote them.
    expect(guardReasonText('Stillwatch: this adds a line to ~/.zshrc.\nThe line downloads.')).toBe(
      'This adds a line to ~/.zshrc.\nThe line downloads.',
    );
  });

  it('leaves a reason without the prefix as it is', () => {
    expect(guardReasonText('this mentions Stillwatch: later')).toBe(
      'this mentions Stillwatch: later',
    );
    expect(guardReasonText('')).toBe('');
    expect(guardReasonText('Stillwatch: ')).toBe('');
  });

  it('names the call with its tool, and an MCP tool by server and tool', () => {
    expect(guardDecisionLine('ask', 'Bash')).toBe('Asked before a Bash call');
    expect(guardDecisionLine('deny', 'Bash')).toBe('Refused a Bash call');
    expect(guardDecisionLine('ask', 'Edit')).toBe('Asked before an Edit call');
    expect(guardDecisionLine('ask', 'mcp__github__create_issue')).toBe(
      'Asked before a github create_issue call',
    );
    expect(guardDecisionLine('deny', null)).toBe('Refused a call');
    expect(guardDecisionLine('ask', ' ')).toBe('Asked before a call');
    expect(guardToolLabel('mcp__docs')).toBe('docs');
  });

  it('lists the modes in the order first seen', () => {
    expect(guardSummary({ modes: ['guard', 'strict'], decisions: [] })).toBe(
      'Stillwatch ran this session in guard mode, then strict mode. The guard did not need to ask about any call.',
    );
    expect(guardSummary({ modes: ['strict', 'guard'], decisions: [] })).toMatch(
      /in strict mode, then guard mode\./,
    );
    // A decision made before the session's mode was noted still names its mode.
    expect(guardSummary({ modes: [], decisions: [decision({ mode: 'strict' })] })).toBe(
      'Stillwatch ran this session in strict mode. The guard asked before 1 call.',
    );
    expect(guardSummary({ modes: [], decisions: [] })).toBeNull();
  });
});
