/**
 * The part of JSON Schema the tools use, and a validator for it. The same
 * schemas go to the client in `tools/list` and check every call, so what is
 * advertised is what is enforced.
 */
import { isRecord, type JsonObject, type JsonValue } from '@stillwatch/schema';

type Described = { description?: string };
export type Schema =
  | (Described & {
      type: 'string';
      enum?: readonly string[];
      minLength?: number;
      maxLength?: number;
    })
  | (Described & { type: 'integer'; minimum?: number; maximum?: number; default?: number })
  | (Described & { type: 'boolean' })
  | (Described & { type: 'null' })
  | (Described & { type: 'array'; items: Schema })
  | (Described & { anyOf: readonly Schema[] })
  | ObjectSchema;
export type ObjectSchema = Described & {
  type: 'object';
  properties: Readonly<Record<string, Schema>>;
  required: readonly string[];
  additionalProperties: false;
};

/** An object whose listed properties are all required. */
export function objectOf(properties: Record<string, Schema>): ObjectSchema {
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

/** The schema or null. */
export function nullable(schema: Schema): Schema {
  return { anyOf: [schema, { type: 'null' }] };
}

/** The schema as plain JSON, to send to a client. */
export function schemaJson(schema: Schema): JsonObject {
  return JSON.parse(JSON.stringify(schema)) as JsonObject;
}

/** The first problem with `value`, as text that is safe to show, or null when it is valid. */
export function findProblem(schema: Schema, value: JsonValue, at = 'arguments'): string | null {
  if ('anyOf' in schema) {
    const problems = schema.anyOf.map((s) => findProblem(s, value, at));
    return problems.includes(null) ? null : (problems[0] ?? null);
  }
  switch (schema.type) {
    case 'null':
      return value === null ? null : `${at} must be null`;
    case 'boolean':
      return typeof value === 'boolean' ? null : `${at} must be true or false`;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) return `${at} must be an integer`;
      if (schema.minimum !== undefined && value < schema.minimum)
        return `${at} must be at least ${schema.minimum}`;
      if (schema.maximum !== undefined && value > schema.maximum)
        return `${at} must be at most ${schema.maximum}`;
      return null;
    case 'string':
      if (typeof value !== 'string') return `${at} must be a string`;
      if (schema.enum !== undefined && !schema.enum.includes(value))
        return `${at} must be one of: ${schema.enum.join(', ')}`;
      if (schema.minLength !== undefined && value.length < schema.minLength)
        return `${at} must have at least ${schema.minLength} characters`;
      if (schema.maxLength !== undefined && value.length > schema.maxLength)
        return `${at} must have at most ${schema.maxLength} characters`;
      return null;
    case 'array':
      if (!Array.isArray(value)) return `${at} must be a list`;
      for (const [i, item] of value.entries()) {
        const problem = findProblem(schema.items, item, `${at}[${i}]`);
        if (problem !== null) return problem;
      }
      return null;
    case 'object': {
      if (!isRecord(value)) return `${at} must be an object`;
      for (const name of schema.required) {
        if (!Object.hasOwn(value, name)) return `${at}.${name} is required`;
      }
      for (const [name, item] of Object.entries(value)) {
        const property = Object.hasOwn(schema.properties, name)
          ? schema.properties[name]
          : undefined;
        // The unknown name is the caller's text, so it is not repeated back.
        if (property === undefined) {
          const known = Object.keys(schema.properties);
          return `${at} has an unknown property; ${known.length === 0 ? 'none are accepted' : `accepted: ${known.join(', ')}`}`;
        }
        const problem = findProblem(property, item, `${at}.${name}`);
        if (problem !== null) return problem;
      }
      return null;
    }
  }
}
