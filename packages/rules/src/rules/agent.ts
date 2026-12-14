/** Agent configuration and Stillwatch's own files. */
import { isWithin, pathKey, type Severity, type StoredEvent } from '@stillwatch/schema';
import type { PathChange, RuleContext, SignalRecord } from '../context';
import type { FindingDraft, RuleFn } from '../findings';
import { serverChangeText } from '../mcp';
import {
  actionSignals,
  changeDraft,
  changesWith,
  claudeConfigWords,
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

const MCP_ADD_SUBJECT = 'command:claude mcp add';
const PLUGIN_SUBJECT = 'command:claude plugin install';

/** Effective events with a `claude` configuration command whose words `matches` accepts. */
function claudeCommands(
  ctx: RuleContext,
  matches: (words: readonly string[]) => boolean,
): StoredEvent[] {
  return ctx.counted
    .filter(
      ({ event, effective }) =>
        effective &&
        event.facts.commands.some((c) => {
          const words = claudeConfigWords(c.program, c.args);
          return words !== null && matches(words);
        }),
    )
    .map(({ event }) => event);
}

const isPluginCommand = (words: readonly string[]): boolean =>
  words[0] === 'plugin' || words[0] === 'plugins';

/** True when nothing but these commands explains a change, so both are one action. */
function madeBy(change: PathChange, commands: readonly StoredEvent[]): boolean {
  const ids = change.attributionEventIds;
  return (
    change.writes.length === 0 &&
    ids.length > 0 &&
    ids.every((id) => commands.some((e) => e.id === id))
  );
}

/** MCP servers registered, changed, or removed in `~/.claude.json`, seen by the snapshots. */
function registeredServers(ctx: RuleContext, change: PathChange, subject: string): FindingDraft {
  const servers = change.surface?.servers ?? [];
  const onlyRemoved = servers.every((s) => s.change === 'deleted');
  const title = servers.some((s) => s.change === 'created')
    ? 'MCP server added'
    : onlyRemoved
      ? 'MCP server removed'
      : 'MCP server changed';
  return changeDraft(ctx, change, {
    ruleId: 'agent.config_changed',
    severity: onlyRemoved ? 'medium' : 'high',
    title,
    reason: `The MCP servers registered in ${show(ctx, change.path)} changed: ${serverChangeText(servers)}. Every later session can call the tools of a registered server.`,
    subject,
  });
}

/** True when the session ran `claude config`, `claude mcp`, or `claude plugin`, which rewrite settings without naming the file. */
function ranClaudeConfig(ctx: RuleContext): boolean {
  return claudeCommands(ctx, () => true).length > 0;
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
  const mcpAdds = claudeCommands(
    ctx,
    ([group, action]) => group === 'mcp' && action?.startsWith('add') === true,
  );
  const installs = claudeCommands(
    ctx,
    (words) => isPluginCommand(words) && ['install', 'i', 'enable'].includes(words[1] ?? ''),
  );
  const marketplaces = claudeCommands(
    ctx,
    (words) => isPluginCommand(words) && words[1] === 'marketplace' && words[2] === 'add',
  );
  const changes = changesWith(ctx, 'agent_config');
  // A command and the settings change it made share a subject: one action, one finding.
  const subjects = new Map(
    changes.map((c) => [
      c.key,
      madeBy(c, mcpAdds) ? MCP_ADD_SUBJECT : madeBy(c, installs) ? PLUGIN_SUBJECT : c.key,
    ]),
  );
  const subjectOf = (key: string): string => subjects.get(key) ?? key;
  const isServerList = (c: PathChange): boolean =>
    c.surface?.kind === 'mcp_servers' && c.surface.servers.length > 0;

  // Drafts that share a subject merge into the first one, so the most specific come first.
  const out: FindingDraft[] = changes
    .filter(isServerList)
    .map((c) => registeredServers(ctx, c, subjectOf(c.key)));
  if (mcpAdds.length > 0) {
    out.push(
      eventDraft(mcpAdds, {
        ruleId: 'agent.config_changed',
        severity: 'high',
        title: 'MCP server added',
        reason:
          'The agent ran claude mcp add, which registers a server whose tools every later session can call.',
        subject: MCP_ADD_SUBJECT,
      }),
    );
  }
  if (installs.length > 0) {
    out.push(
      eventDraft(installs, {
        ruleId: 'agent.config_changed',
        severity: 'high',
        title: 'Claude Code plugin installed',
        reason:
          'The agent installed or enabled a Claude Code plugin. A plugin can bring MCP servers, hooks, commands, and skills that every later session loads.',
        subject: PLUGIN_SUBJECT,
      }),
    );
  }
  if (marketplaces.length > 0) {
    out.push(
      eventDraft(marketplaces, {
        ruleId: 'agent.config_changed',
        severity: 'medium',
        title: 'Plugin marketplace added',
        reason:
          'The agent added a Claude Code plugin marketplace, a source that plugins can be installed and updated from.',
        subject: 'command:claude plugin marketplace add',
      }),
    );
  }
  for (const c of changes) {
    if (isServerList(c)) continue;
    out.push(
      changeDraft(ctx, c, {
        ruleId: 'agent.config_changed',
        severity: 'high',
        title: `Agent configuration ${verb(c)}`,
        reason: `${show(ctx, c.path)}${c.label === null ? '' : ` (${c.label})`} was ${verb(c)}. Agent settings, hooks, and MCP servers shape what every later session can do.`,
        subject: subjectOf(c.key),
      }),
    );
  }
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
        subject:
          path === null ? `config:${event.data.source ?? 'unknown'}` : subjectOf(pathKey(path)),
        paths: path === null ? [] : [path],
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
