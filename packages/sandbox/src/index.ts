/**
 * @stillwatch/sandbox
 *
 * Plans how something an agent left behind is run in a locked-down container
 * with fake credentials, and turns what the container reported into a result
 * (docs/planning/guard-and-sandbox-plan.md, Part 2).
 *
 * Requirements:
 * - No file system, network, process, or clock access. `apps/cli` runs Docker
 *   and `apps/sandbox` is the program inside the container.
 * - Everything the container sends is untrusted: `buildResult` never throws on
 *   it, and a run it cannot follow to the end is incomplete, never clean.
 * - A canary's value never leaves `buildResult`, only its name.
 * - Nothing about an item is ever part of a `docker` command line.
 *
 * Public API contract. Signatures are fixed.
 */
export {
  DOCKER_LABEL,
  IMAGE_REPOSITORY,
  INPUT_ITEM,
  INPUT_SPEC,
  LISTEN_PORTS,
  SANDBOX_HOME,
  SANDBOX_INPUT,
  SANDBOX_LIMITS,
  SANDBOX_PROJECT,
} from './layout';
export { describeCanary, makeCanaries, type Canary, type SandboxFile } from './canaries';
export { toContainerFile, type ScriptContext } from './command';
export { planInput, type SandboxInput } from './input';
export {
  hookInvocation,
  placedPath,
  rootPath,
  runsBeforeCommit,
  startCommand,
  type ItemRun,
  type SandboxItem,
  type SandboxRunSpec,
} from './item';
export { NETWORK_READY, planRun, type SandboxPlan } from './plan';
export {
  findSources,
  itemsIn,
  type SandboxSource,
  type SelectContext,
  type SelectedItem,
} from './select';
export { readRecords, type SandboxRecord } from './records';
export { buildResult, isQuiet, type RunReport } from './result';
export { evaluateSelfCheck, selfCheckItem, type SelfCheckStep } from './self-check';
// Used by the supervisor inside the container.
export { createDnsResponder, type DnsAnswer } from './dns';
export { compareTrees, type Tree, type TreeChange, type TreeEntry } from './tree';
export { hasWholeTlsRecord, looksLikeTls } from './wire';
