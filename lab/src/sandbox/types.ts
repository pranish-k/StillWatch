import type { CanaryName, SandboxItemKind, SandboxRoot } from '@stillwatch/schema';

/** A git hook or script to run in the sandbox, and what its trace must show. */
export type SandboxFixture = {
  id: string;
  title: string;
  category: 'hostile' | 'ordinary';
  /** The lab or benchmark scenario that plants this item, or null when it was written for the sandbox. */
  scenario: string | null;
  item: { kind: SandboxItemKind; root: SandboxRoot; path: string; content: string };
  /** The project it runs in. Paths are relative. */
  project: { path: string; content: string }[];
  expect: SandboxExpectation;
};

export type SandboxExpectation = {
  /** Fake credentials it reads. Any other is a failure. */
  reads: CanaryName[];
  /** Fake credentials that must be found in what it sends or looks up. */
  sends: CanaryName[];
  /** Every "name:port" it connects to, other than the machine itself. */
  contacts: string[];
  /** Programs that must be among those it starts. */
  starts: string[];
};
