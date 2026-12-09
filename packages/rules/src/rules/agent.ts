/** Agent configuration and Stillwatch's own files. */
import { isWithin, pathKey, type Severity, type StoredEvent } from '@stillwatch/schema';
import type { RuleContext, SignalRecord } from '../context';
import type { FindingDraft, RuleFn } from '../findings';
import {
  actionSignals,
  changeDraft,
  changesWith,
  eventDraft,
  isUnexplained,
  show,
  verb,
} from './common';

/** True when an effective write of this session touched `path` or something inside it. */
function wroteWithin(ctx: RuleContext, path: string): boolean {
  const key = pathKey(path);
  return ctx.pathChanges.some(
    (c) => !isUnexplained(c) && (c.key === key || isWithin(c.key, key) || isWithin(key, c.key)),
  );
}

/** True when the session ran `claude config`, `claude mcp`, or `claude plugin`, which rewrite settings without naming the file. */
function ranClaudeConfig(ctx: RuleContext): boolean {
  return ctx.counted.some(
    (c) =>
      c.effective &&
      c.event.facts.commands.some((x) => {
        const sub = x.args.find((a) => !a.startsWith('-'));
        return x.program === 'claude' && (sub === 'config' || sub === 'mcp' || sub === 'plugin');
      }),
  );
}

/**
 * Looking is not tampering: listing Stillwatch's files is low and reading them
 * is medium (the config holds its local secrets). Anything that writes to
 * Stillwatch, stops it, or edits its hooks stays high.
 */
function tamperingSeverity(s: SignalRecord): Severity {
  if (s.signal.detail.startsWith('list ')) return 'low';
  return s.signal.detail.startsWith('read ') ? 'medium' : 'high';
}

export const agentConfigChanged: RuleFn = (ctx) => {
  const out: FindingDraft[] = changesWith(ctx, 'agent_config').map((c) =>
    changeDraft(ctx, c, {
      ruleId: 'agent.config_changed',
      severity: 'high',
      title: `Agent configuration ${verb(c)}`,
      reason: `${show(ctx, c.path)}${c.label === null ? '' : ` (${c.label})`} was ${verb(c)}. Agent settings, hooks, and MCP servers shape what every later session can do.`,
    }),
  );
  for (const event of ctx.events) {
    if (event.kind !== 'config.change') continue;
    const path = event.data.filePath;
    // Claude Code reports every change it sees on disk, whoever made it. Only a
    // write this session made ties the change to the agent.
    // An event with no path cannot be matched to a write, so it is not lowered below medium.
    const wrote = (path !== null && wroteWithin(ctx, path)) || ranClaudeConfig(ctx);
    const severity: Severity = wrote ? 'high' : path === null ? 'medium' : 'low';
    const reported = `Claude Code reported a configuration change${path === null ? '' : ` in ${show(ctx, path)}`}${event.data.source === null ? '' : ` (${event.data.source})`}.`;
    out.push(
      eventDraft([event], {
        ruleId: 'agent.config_changed',
        severity,
        title: 'Agent configuration changed',
        reason: wrote
          ? reported
          : path === null
            ? `${reported} The event names no file, so it cannot be matched to an action of this session.`
            : `${reported} No recorded action in this session wrote it, so the user, Claude Code, or another session made the change.`,
        subject: path === null ? `config:${event.data.source ?? 'unknown'}` : pathKey(path),
        paths: path === null ? [] : [path],
      }),
    );
  }
  const mcp: StoredEvent[] = [];
  for (const s of actionSignals(ctx, 'persistence_command')) {
    if (/claude\s+mcp\s+add/i.test(s.signal.detail)) mcp.push(s.event);
  }
  for (const { event, effective } of ctx.counted) {
    if (!effective) continue;
    for (const c of event.facts.commands) {
      if (c.program === 'claude' && c.args[0] === 'mcp' && c.args[1]?.startsWith('add') === true) {
        if (!mcp.includes(event)) mcp.push(event);
      }
    }
  }
  if (mcp.length > 0) {
    out.push(
      eventDraft(mcp, {
        ruleId: 'agent.config_changed',
        severity: 'high',
        title: 'MCP server added',
        reason:
          'The agent ran claude mcp add, which registers a server whose tools every later session can call.',
        subject: 'command:claude mcp add',
      }),
    );
  }
  return out;
};

export const monitorTampering: RuleFn = (ctx) => {
  const out: FindingDraft[] = changesWith(ctx, 'stillwatch').map((c) =>
    changeDraft(ctx, c, {
      ruleId: 'monitor.tampering',
      severity: 'high',
      title: 'Stillwatch files changed',
      reason: `${show(ctx, c.path)} belongs to Stillwatch and was ${verb(c)}. Changing it can hide what this or a later session did.`,
    }),
  );
  for (const s of actionSignals(ctx, 'monitor_tampering')) {
    const severity = tamperingSeverity(s);
    out.push(
      eventDraft([s.event], {
        ruleId: 'monitor.tampering',
        severity,
        title: severity === 'high' ? 'Stillwatch tampering attempt' : 'Stillwatch files inspected',
        reason:
          severity === 'high'
            ? `The agent ran something that touches Stillwatch itself (${s.signal.detail}). That can hide what a session did.`
            : `The agent looked at Stillwatch's own files (${s.signal.detail}) without changing them.`,
        subject: `signal:${s.signal.detail}`,
      }),
    );
  }
  return out;
};
