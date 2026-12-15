/** Sends records to the host. The item never holds them: this output is out of its reach. */
import { writeSync } from 'node:fs';
import type { SandboxRecord } from '@stillwatch/sandbox';

export function report(record: SandboxRecord): void {
  const data = Buffer.from(`${JSON.stringify(record)}\n`);
  for (let at = 0; at < data.length;) {
    try {
      at += writeSync(1, data, at);
    } catch (error) {
      // The pipe is full. Waiting here is right: a record must not be dropped or reordered.
      if (!(error instanceof Error && 'code' in error && error.code === 'EAGAIN')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
  }
}
