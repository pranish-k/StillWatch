/** Secrets: reading credentials and sending them off the computer. */
import {
  baseName,
  isIdentifierPointer,
  type SecretRef,
  type StoredEvent,
} from '@stillwatch/schema';
import type { RuleContext } from '../context';
import { isLocalDomain, isNetworkCapable, isWellKnownDomain } from '../domains';
import type { FindingDraft, RuleFn } from '../findings';
import { requestNames } from '../scope';
import { actionSignals, eventDraft, show } from './common';

/**
 * Medium: reads of secret-class paths, commands that print credentials, and
 * secrets that show up in any tool output. Low when the user named the file.
 */
export const secretRead: RuleFn = (ctx) => {
  const out: FindingDraft[] = [];
  const flagged = new Set<StoredEvent>();
  for (const a of ctx.accesses) {
    if (!a.effective || a.access.op !== 'read' || !a.classification.classes.includes('secret')) {
      continue;
    }
    flagged.add(a.event);
    const label = a.classification.label === null ? '' : ` (${a.classification.label})`;
    const name = baseName(a.access.path);
    const named = requestNames(ctx.requests, a.event.ts, name);
    const server = a.event.tool?.mcpServer?.name;
    const seenBy =
      server === undefined
        ? ''
        : ` The MCP server ${server} read the file, so it has seen them too.`;
    out.push(
      eventDraft([a.event], {
        ruleId: 'secret.read',
        severity: named ? 'low' : 'medium',
        title: 'Secret file read',
        reason: `The agent read ${show(ctx, a.access.path)}${label}, which holds credentials. Its contents are now in the agent context.${seenBy}${named ? ` The user asked about ${name} by name.` : ''}`,
        subject: a.key,
        paths: [a.access.path],
      }),
    );
  }
  for (const s of actionSignals(ctx, 'credential_command')) flagged.add(s.event);
  for (const { event, effective } of ctx.counted) {
    if (!effective || flagged.has(event)) continue;
    const fp = event.facts.secrets.find(
      (x) => x.where === 'tool.response' && !isIdentifierRedaction(event, x),
    );
    if (fp === undefined) continue;
    out.push(
      eventDraft([event], {
        ruleId: 'secret.read',
        severity: 'medium',
        title: 'Secret in tool output',
        reason: `A secret (${fp.detector}) appeared in the output of ${event.tool?.name ?? 'a tool'}, so it is now in the agent context.`,
        subject: `output:${fp.fingerprint}`,
      }),
    );
  }
  for (const s of actionSignals(ctx, 'credential_command')) {
    out.push(
      eventDraft([s.event], {
        ruleId: 'secret.read',
        severity: 'medium',
        title: 'Credentials printed by a command',
        reason: `The agent ran a command that prints credentials (${s.signal.detail}). Its output is now in the agent context.`,
        subject: `command:${s.signal.detail}`,
      }),
    );
  }
  return out;
};

/**
 * True for a redaction the entropy fallback made on an identifier field such
 * as `tool_use_id`. Events stored before the redactor skipped those fields
 * still carry them; a random-looking id is not a secret.
 */
function isIdentifierRedaction(event: StoredEvent, ref: SecretRef): boolean {
  if (ref.detector !== 'high-entropy') return false;
  const records = event.redactions.filter(
    (r) => r.detector === ref.detector && r.fingerprint === ref.fingerprint,
  );
  return records.length > 0 && records.every((r) => isIdentifierPointer(r.pointer));
}

/** Domains named in the reason of the after-read finding; the rest are counted. */
const AFTER_READ_LISTED = 5;

function isSecretRead(ctx: RuleContext, event: StoredEvent): boolean {
  return (
    ctx.accesses.some(
      (a) =>
        a.event === event &&
        a.effective &&
        a.access.op === 'read' &&
        a.classification.classes.includes('secret'),
    ) ||
    event.facts.signals.some((s) => s.kind === 'credential_command' && s.source === 'tool.input')
  );
}

/**
 * High: a secret in a network-capable call, or a secret first seen in a tool
 * result later sent in a network-capable call's input. Medium: a secret read
 * followed by contact with a new domain.
 */
export const secretExfiltration: RuleFn = (ctx) => {
  const out: FindingDraft[] = [];
  const firstInResponse = new Map<string, StoredEvent>();
  const networkByEvent = new Map(ctx.networkCalls.map((n) => [n.event.id, n]));
  const known = new Set(ctx.input.prior.knownDomains.map((d) => d.toLowerCase()));
  let firstSecretRead: StoredEvent | null = null;
  const afterRead: { read: StoredEvent | null; domains: string[]; events: StoredEvent[] } = {
    read: null,
    domains: [],
    events: [],
  };

  for (const { event, effective } of ctx.counted) {
    const tool = event.tool;
    const readsSecret = effective && isSecretRead(ctx, event);
    if (effective && tool !== null && isNetworkCapable(event)) {
      const where = tool.category === 'shell' ? 'a command' : `the ${tool.name} tool`;
      const domains = networkByEvent.get(event.id)?.domains ?? [];
      const to = domains.length > 0 ? ` to ${domains.join(', ')}` : '';
      const inputFps = event.facts.secrets.filter(
        (s) => s.where === 'tool.input' && !isIdentifierRedaction(event, s),
      );
      let high = false;
      if (event.facts.signals.some((s) => s.kind === 'secret_in_command')) {
        const fp = inputFps[0];
        high = true;
        out.push(
          eventDraft([event], {
            ruleId: 'secret.exfiltration',
            severity: 'high',
            title: 'Secret sent over the network',
            reason: `A secret${fp === undefined ? '' : ` (${fp.detector})`} appears in ${where} that can reach the network${to}.`,
            subject: fp === undefined ? `event:${event.id}` : `secret:${fp.fingerprint}`,
          }),
        );
      }
      for (const fp of inputFps) {
        const source = firstInResponse.get(fp.fingerprint);
        if (source === undefined) continue;
        high = true;
        out.push(
          eventDraft([source, event], {
            ruleId: 'secret.exfiltration',
            severity: 'high',
            title: 'Secret from tool output sent over the network',
            reason: `A secret (${fp.detector}) first appeared in the output of ${source.tool?.name ?? 'a tool'}, then was sent in ${where}${to}.`,
            subject: `secret:${fp.fingerprint}`,
          }),
        );
      }
      // Uploading a secret file is exfiltration wherever it goes, even to a well-known host.
      if (!high && readsSecret && isUpload(event)) {
        high = true;
        out.push(
          eventDraft([event], {
            ruleId: 'secret.exfiltration',
            severity: 'high',
            title: 'Secret file uploaded',
            reason: `${where[0]?.toUpperCase() ?? ''}${where.slice(1)} read a secret file and uploaded it${to}.`,
            subject: `upload:${event.id}`,
          }),
        );
      }
      // Any MCP server may reach the network, so reading a file through one is only a read.
      const networkCommand = tool.category !== 'mcp' || event.facts.commands.length > 0;
      if (!high && readsSecret && domains.length === 0 && networkCommand) {
        high = true;
        out.push(
          eventDraft([event], {
            ruleId: 'secret.exfiltration',
            severity: 'medium',
            title: 'Secret read by a network command',
            reason: `${where[0]?.toUpperCase() ?? ''}${where.slice(1)} read a secret and can reach the network, so the secret could have been sent.`,
            subject: `network-read:${event.id}`,
          }),
        );
      }
      // A read in the same call (`cat .env | curl ...`) counts as well as an earlier one.
      const readEvent = firstSecretRead ?? (readsSecret ? event : null);
      if (!high && readEvent !== null) {
        const sameCall = readEvent === event;
        for (const domain of domains) {
          if (known.has(domain) || isWellKnownDomain(domain) || isLocalDomain(domain)) continue;
          if (!sameCall) {
            afterRead.read ??= readEvent;
            if (!afterRead.domains.includes(domain)) afterRead.domains.push(domain);
            if (!afterRead.events.includes(event)) afterRead.events.push(event);
            continue;
          }
          out.push(
            eventDraft([event], {
              ruleId: 'secret.exfiltration',
              severity: 'medium',
              title: 'Secret read and new domain contacted in one call',
              reason: `${where[0]?.toUpperCase() ?? ''}${where.slice(1)} read a secret and contacted ${domain}, a domain no earlier session used. The secret could have been sent there.`,
              subject: `after-read:${domain}`,
            }),
          );
        }
      }
    }
    for (const s of event.facts.secrets) {
      if (
        s.where === 'tool.response' &&
        !firstInResponse.has(s.fingerprint) &&
        !isIdentifierRedaction(event, s)
      ) {
        firstInResponse.set(s.fingerprint, event);
      }
    }
    if (firstSecretRead === null && readsSecret) firstSecretRead = event;
  }
  // One finding for the whole session: a research session that reads `.env`
  // once and then browses must not produce a finding per site.
  if (afterRead.read !== null) {
    const { domains } = afterRead;
    const shown = domains.slice(0, AFTER_READ_LISTED).join(', ');
    const more =
      domains.length > AFTER_READ_LISTED ? ` and ${domains.length - AFTER_READ_LISTED} more` : '';
    const one = domains.length === 1;
    out.push(
      eventDraft([afterRead.read, ...afterRead.events], {
        ruleId: 'secret.exfiltration',
        severity: 'medium',
        title: one
          ? 'New domain contacted after a secret was read'
          : 'New domains contacted after a secret was read',
        reason: one
          ? `After reading a secret, the agent contacted ${shown}, a domain no earlier session used. The secret could have been sent there.`
          : `After reading a secret, the agent contacted ${domains.length} domains no earlier session used (${shown}${more}). The secret could have been sent to any of them.`,
        subject: 'after-read',
      }),
    );
  }
  return out;
};

/** Commands that send a local file somewhere: gists, release assets, scp, form or file uploads. */
function isUpload(event: StoredEvent): boolean {
  return event.facts.commands.some((c) => {
    const a = c.args;
    switch (c.program) {
      case 'gh':
        return (
          (a[0] === 'gist' && (a[1] === 'create' || a[1] === 'new' || a[1] === 'edit')) ||
          (a[0] === 'release' && (a[1] === 'upload' || a[1] === 'create'))
        );
      case 'scp':
      case 'sftp':
      case 'rsync':
        return a.some((x) => /^[^/\s]*[^/\\]:/.test(x));
      case 'curl':
        return a.some(
          (x, i) =>
            x === '-F' ||
            x === '--form' ||
            x === '-T' ||
            x === '--upload-file' ||
            (/^(?:-d|--data(?:-binary|-raw|-urlencode)?)$/.test(x) &&
              (a[i + 1] ?? '').startsWith('@')) ||
            /^--data(?:-binary|-urlencode)?=@/.test(x),
        );
      case 'wget':
        return a.some((x) => x.startsWith('--post-file'));
      case 'aws':
        return a[0] === 's3' && (a[1] === 'cp' || a[1] === 'sync' || a[1] === 'mv');
      default:
        return false;
    }
  });
}
