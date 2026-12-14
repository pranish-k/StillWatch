/** Resources: the rule list, and the report of each session as a template. */
import { RULES } from '@stillwatch/rules';
import type { JsonObject } from '@stillwatch/schema';
import { ERROR, RpcError } from './protocol';
import { safeText } from './safe-text';
import { ToolFailure } from './sessions';
import { reportMarkdown, type ToolContext } from './tools';

const RULES_URI = 'stillwatch://rules';
const REPORT_URI = /^stillwatch:\/\/session\/([^/?#]+)\/report$/;
/** Reports offered by name; any other session is reachable through the template. */
const RECENT = 20;
const MARKDOWN = 'text/markdown';

/** `ctx` is null while nothing has been recorded. */
export function listResources(ctx: ToolContext | null): JsonObject {
  const sessions =
    ctx?.sessions.list({ risk: null, status: null, text: null, sort: 'recent', limit: RECENT })
      .sessions ?? [];
  return {
    resources: [
      {
        uri: RULES_URI,
        name: 'rules',
        title: 'Detection rules',
        description: 'Every rule Stillwatch uses to flag a session, with what it checks and why.',
        mimeType: MARKDOWN,
      },
      ...sessions.map((s) => ({
        uri: `stillwatch://session/${encodeURIComponent(s.id)}/report`,
        name: `session-${s.id.slice(0, 8)}`,
        title: safeText(s.title ?? 'Untitled session'),
        description: `Report of a session from ${new Date(s.startedAt).toISOString()}, risk ${s.risk}.`,
        mimeType: MARKDOWN,
      })),
    ],
  };
}

export function listResourceTemplates(): JsonObject {
  return {
    resourceTemplates: [
      {
        uriTemplate: 'stillwatch://session/{id}/report',
        name: 'session-report',
        title: 'Session report',
        description: 'The Markdown report of one recorded session, by session id.',
        mimeType: MARKDOWN,
      },
    ],
  };
}

export function readResource(params: JsonObject, ctx: ToolContext | null): JsonObject {
  const { uri } = params;
  if (typeof uri !== 'string') throw new RpcError(ERROR.invalidParams, '"uri" must be a string');
  const text = uri === RULES_URI ? rulesMarkdown() : sessionReport(uri, ctx);
  return { contents: [{ uri, mimeType: MARKDOWN, text }] };
}

function sessionReport(uri: string, ctx: ToolContext | null): string {
  const notFound = new RpcError(ERROR.invalidParams, 'Resource not found', { uri });
  const encoded = REPORT_URI.exec(uri)?.[1];
  if (encoded === undefined || ctx === null) throw notFound;
  try {
    return reportMarkdown(ctx.sessions.find(decodeURIComponent(encoded)), ctx);
  } catch (error) {
    // A malformed escape or an unknown session: either way there is nothing at this URI.
    if (error instanceof ToolFailure || error instanceof URIError) throw notFound;
    throw error;
  }
}

function rulesMarkdown(): string {
  const lines = ['# Stillwatch detection rules', ''];
  for (const rule of RULES) {
    lines.push(`- \`${rule.id}\` (${rule.defaultSeverity}): ${rule.title}. ${rule.description}`);
  }
  return `${lines.join('\n')}\n`;
}
