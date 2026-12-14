/** Prompts: ready-made reviews. A client such as Claude Code offers them as slash commands. */
import type { JsonObject } from '@stillwatch/schema';
import { ERROR, RpcError } from './protocol';

type Argument = { name: string; description: string; required: boolean };
type Prompt = {
  name: string;
  title: string;
  description: string;
  arguments: readonly Argument[];
  /** Arguments are checked before this runs. */
  text(args: Readonly<Record<string, string>>): string;
};

const MAX_SESSIONS = 50;
/** Session ids are UUIDs; anything else would put free text into the prompt. */
const SESSION_REF = /^[A-Za-z0-9_-]{1,100}$/;

const PROMPTS: readonly Prompt[] = [
  {
    name: 'review_recent_sessions',
    title: 'Review recent agent sessions',
    description: 'Go through what recent sessions did and say what needs a look.',
    arguments: [
      {
        name: 'count',
        description: `How many recent sessions to review, 1 to ${MAX_SESSIONS}. Default 10.`,
        required: false,
      },
    ],
    text(args) {
      const count = args.count ?? '10';
      if (!/^\d{1,3}$/.test(count) || Number(count) < 1 || Number(count) > MAX_SESSIONS) {
        throw new RpcError(
          ERROR.invalidParams,
          `"count" must be a whole number from 1 to ${MAX_SESSIONS}`,
        );
      }
      return [
        `Review the ${Number(count)} newest coding agent sessions recorded by Stillwatch.`,
        '',
        `1. Call list_findings with sessions set to ${Number(count)}, then list_remaining_artifacts with the same value.`,
        '2. Call explain_finding for each high severity finding.',
        '3. Report back in three short parts: what needs action now, what is left behind and can still run, and what looks like ordinary work.',
        '',
        'Cite the session id and the evidence for each point. Say so when the evidence is incomplete. Do not change anything.',
      ].join('\n');
    },
  },
  {
    name: 'explain_session',
    title: 'Explain one agent session',
    description: 'Explain what one session did, what it touched, and what it left behind.',
    arguments: [
      {
        name: 'session',
        description:
          'Session id, or "latest" for the newest session that has ended. Default latest.',
        required: false,
      },
    ],
    text(args) {
      const session = args.session ?? 'latest';
      if (!SESSION_REF.test(session)) {
        throw new RpcError(ERROR.invalidParams, '"session" must be a session id or "latest"');
      }
      return [
        `Explain the coding agent session ${session} recorded by Stillwatch.`,
        '',
        '1. Call get_session_report for it.',
        '2. Call explain_finding for each medium or high severity finding.',
        '3. Explain in plain language what was asked, what the agent did, what it touched outside the project, and what remains.',
        '',
        'Keep to the recorded evidence, and say where it has gaps. Do not change anything.',
      ].join('\n');
    },
  },
];

export function listPrompts(): JsonObject {
  return {
    prompts: PROMPTS.map((p) => ({
      name: p.name,
      title: p.title,
      description: p.description,
      arguments: p.arguments.map((a) => ({ ...a })),
    })),
  };
}

export function getPrompt(params: JsonObject): JsonObject {
  const prompt = PROMPTS.find((p) => p.name === params.name);
  if (prompt === undefined) throw new RpcError(ERROR.invalidParams, 'Unknown prompt');
  const given = params.arguments ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new RpcError(ERROR.invalidParams, '"arguments" must be an object');
  }
  const args: Record<string, string> = {};
  for (const { name, required } of prompt.arguments) {
    const value = Object.hasOwn(given, name) ? given[name] : undefined;
    // Clients send an empty string for an argument the user left blank.
    if (value === undefined || value === '') {
      if (required) throw new RpcError(ERROR.invalidParams, `"${name}" is required`);
    } else if (typeof value === 'string') args[name] = value;
    else throw new RpcError(ERROR.invalidParams, `"${name}" must be a string`);
  }
  return {
    description: prompt.description,
    messages: [{ role: 'user', content: { type: 'text', text: prompt.text(args) } }],
  };
}
