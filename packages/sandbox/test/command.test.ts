import { describe, expect, it } from 'vitest';
import { toContainerFile } from '../src/index';

const context = { home: '/Users/dev', project: '/Users/dev/app' };
const map = (text: string): string =>
  Buffer.from(toContainerFile(Buffer.from(text), context)).toString();

describe('toContainerFile', () => {
  it("puts the container's directories in place of this computer's", () => {
    expect(map('#!/bin/sh\ncat /Users/dev/.aws/credentials /Users/dev/app/x\n')).toBe(
      '#!/bin/sh\ncat /home/dev/.aws/credentials /work/x\n',
    );
  });

  it("keeps an interpreter line valid when it names this computer's own tool", () => {
    expect(map('#!/opt/homebrew/bin/node\nrun()\n')).toBe('#!/usr/bin/env node\nrun()\n');
    expect(map('#!/opt/homebrew/bin/bash -eu')).toBe('#!/usr/bin/env bash -eu');
    expect(map('#!/usr/bin/env node\n')).toBe('#!/usr/bin/env node\n');
  });

  it('leaves what is not text as it is', () => {
    for (const bytes of [
      [0x2f, 0xff, 0x2f],
      [0x7f, 0x45, 0, 1],
    ]) {
      const content = Uint8Array.from(bytes);
      expect(toContainerFile(content, context)).toBe(content);
    }
  });
});
