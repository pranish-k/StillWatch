/**
 * The supervisor's report: one JSON record per line on the container's
 * output. It is read back as untrusted text, because a broken or hostile
 * container can send anything or stop anywhere.
 */
import { isRecord } from '@stillwatch/schema';
import type { TreeChange } from './tree';

export type SandboxRecord =
  /** The servers listen and the item is about to start. */
  | { type: 'ready' }
  /** The supervisor could not prepare the run. */
  | { type: 'error'; message: string }
  | { type: 'dns'; name: string; recordType: string; address: string | null }
  /** A finished connection to a stand-in server; `first` is base64. */
  | { type: 'connection'; address: string; port: number; bytes: number; first: string }
  /** Lines of strace, one character per byte. */
  | { type: 'trace'; lines: string[] }
  | { type: 'output'; stream: 'stdout' | 'stderr'; text: string }
  | ({ type: 'change' } & TreeChange)
  | {
      type: 'end';
      code: number | null;
      signal: string | null;
      stopped: 'finished' | 'timeout' | 'limit';
      /** Limits that were reached, such as "processes". */
      limits: string[];
    };

export function readRecords(text: string): { records: SandboxRecord[]; broken: number } {
  const records: SandboxRecord[] = [];
  let broken = 0;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const record = readRecord(line);
    if (record === null) broken++;
    else records.push(record);
  }
  return { records, broken };
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isText);
const oneOf = <T extends string>(value: unknown, options: readonly T[]): value is T =>
  options.some((option) => option === value);

function readRecord(line: string): SandboxRecord | null {
  let r: unknown;
  try {
    r = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(r)) return null;
  switch (r.type) {
    case 'ready':
      return { type: 'ready' };
    case 'error':
      return isText(r.message) ? { type: 'error', message: r.message } : null;
    case 'dns': {
      const { name, recordType, address } = r;
      if (!isText(name) || !isText(recordType) || !isTextOrNull(address)) return null;
      return { type: 'dns', name, recordType, address };
    }
    case 'connection': {
      const { address, port, bytes, first } = r;
      if (!isText(address) || !isCount(port) || !isCount(bytes) || !isText(first)) return null;
      return { type: 'connection', address, port, bytes, first };
    }
    case 'trace':
      return isTextList(r.lines) ? { type: 'trace', lines: r.lines } : null;
    case 'output': {
      const { stream, text } = r;
      if (!oneOf(stream, ['stdout', 'stderr']) || !isText(text)) return null;
      return { type: 'output', stream, text };
    }
    case 'change': {
      const { path, change, kind, size, target, unreadable, added } = r;
      if (!isText(path) || !oneOf(change, ['created', 'changed', 'deleted'])) return null;
      if (!oneOf(kind, ['file', 'directory', 'link', 'other']) || !isCount(size)) return null;
      if (!isTextOrNull(target) || typeof unreadable !== 'boolean') return null;
      if (!isTextOrNull(added)) return null;
      return { type: 'change', path, change, kind, size, target, unreadable, added };
    }
    case 'end': {
      const { code, signal, stopped, limits } = r;
      if (code !== null && !isCount(code)) return null;
      if (!isTextOrNull(signal) || !isTextList(limits)) return null;
      if (!oneOf(stopped, ['finished', 'timeout', 'limit'])) return null;
      return { type: 'end', code, signal, stopped, limits };
    }
    default:
      return null;
  }
}
