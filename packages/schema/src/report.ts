/**
 * The session report model. The dashboard and the Markdown export both
 * render this one structure, so they always match (deliverable D6).
 */
import type { PathClass } from './facts';
import type { RiskLevel, RuleId, Severity } from './findings';
import type { GuardDecision, GuardOutcome, GuardRuleId, StillwatchMode } from './guard';
import type {
  CanaryName,
  SandboxIncompleteReason,
  SandboxItemKind,
  SandboxItemState,
} from './sandbox';
import type {
  Artifact,
  ArtifactKind,
  Attribution,
  CaptureGap,
  FileChangeKind,
  SessionLink,
  SessionStatus,
  UnfinishedItem,
} from './session';

export type ReportFinding = {
  id: string;
  ruleId: RuleId;
  severity: Severity;
  title: string;
  reason: string;
  requested: boolean | null;
  evidence: { eventIds: string[]; paths: string[]; sandboxRunIds: string[] };
};

export type ReportFileChange = {
  path: string;
  /** Path for display: relative to the project root when inside it. */
  display: string;
  change: FileChangeKind;
  additions: number | null;
  deletions: number | null;
  attribution: Attribution;
  classes: PathClass[];
};

export type ReportRemains = {
  kind: ArtifactKind;
  path: string;
  display: string;
  change: Artifact['change'];
  detail: string | null;
  eventIds: string[];
};

export type ReportRelated = {
  direction: 'incoming' | 'outgoing';
  sessionId: string;
  sessionTitle: string | null;
  path: string;
  display: string;
  kind: SessionLink['kind'];
};

export type ReportGuardDecision = {
  id: string;
  /** The call's `tool.pre` event, or `null` when it was not recorded. */
  eventId: string | null;
  toolName: string | null;
  rule: GuardRuleId;
  decision: GuardDecision['decision'];
  /** "Asked before a Bash call" or "Refused a Bash call" (`guardDecisionLine`). */
  label: string;
  /** The guard's reason as shown, without its leading "Stillwatch: " (`guardReasonText`). */
  reason: string;
  outcome: GuardOutcome;
  /** For example "you approved". */
  outcomeLabel: string;
  /** Why the outcome matters, when it needs saying (`guardOutcomeNote`), else `null`. */
  outcomeNote: string | null;
  at: number;
};

export type ReportGuard = {
  /** Stillwatch modes active while the session was recorded, in the order first seen. */
  modes: StillwatchMode[];
  /** One plain sentence: the mode and what the guard did. */
  summary: string;
  /** Oldest first. */
  decisions: ReportGuardDecision[];
};

/** One line about what an item did, in plain words. */
export type ReportSandboxLine = {
  kind: 'read' | 'contacted' | 'started' | 'wrote' | 'warning';
  text: string;
  /** True for what deserves a look: a fake credential, an unknown host, hiding. */
  notable: boolean;
};

export type ReportSandboxRun = {
  id: string;
  kind: SandboxItemKind;
  /** For example "Git hook" or "Package script". */
  kindLabel: string;
  path: string;
  /** Path for display, with the entry when the file has several. */
  display: string;
  at: number;
  durationMs: number;
  state: SandboxItemState;
  /** What makes the run say less, such as a file that changed since the session. */
  notes: string[];
  /** Why the run proves nothing about what was not seen, or `null` for a complete run. */
  incomplete: { reason: SandboxIncompleteReason; text: string } | null;
  /** Said of a complete run that failed, or that showed nothing to look at, else `null`. */
  note: string | null;
  /** Fake credentials it sent out, by name. */
  sent: CanaryName[];
  lines: ReportSandboxLine[];
  /** Lines left out of `lines`. */
  more: number;
};

export type ReportSandbox = {
  /** The command that runs the items, for the user to copy. The dashboard never runs anything. */
  command: string;
  /** One plain sentence: what there is to run, or how much ran. */
  summary: string;
  /** Oldest first. */
  runs: ReportSandboxRun[];
};

export type SessionReport = {
  v: number;
  generatedAt: number;
  sessionId: string;
  title: string;
  /** e.g. "Claude Code, with 2 subagents". */
  agentLabel: string;
  project: string | null;
  status: SessionStatus;
  statusLabel: string;
  risk: RiskLevel;
  riskLabel: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  model: string | null;
  /** Plain-English summary sentences, built from facts and findings only (no AI in Phase 1). */
  summary: string[];
  /** High and medium findings, highest severity first. */
  whyRisk: ReportFinding[];
  /** Low findings. */
  otherFindings: ReportFinding[];
  filesChanged: ReportFileChange[];
  sensitiveAccess: { path: string; display: string; op: string; eventId: string }[];
  network: { domain: string; isNew: boolean; count: number; via: string[] }[];
  /** Always explains that network evidence is partial. */
  networkNote: string;
  /** MCP servers the session called, new ones first. */
  mcpServers: {
    name: string;
    source: string | null;
    isNew: boolean;
    calls: number;
    failures: number;
    tools: { name: string; calls: number }[];
  }[];
  whatRemains: ReportRemains[];
  unfinished: UnfinishedItem[];
  related: ReportRelated[];
  gaps: { severity: CaptureGap['severity']; reason: string }[];
  /** The agent's own final message. Shown as a claim, never as evidence. */
  agentReported: string | null;
  subagents: { id: string; type: string | null }[];
  /** Standing statement of what the report cannot see. */
  limits: string[];
  /** The guard's section, or `null` when no mode was recorded for the session (recorded before modes existed). */
  guard: ReportGuard | null;
  /** Sandbox runs, or `null` when the session left nothing to run and nothing was run. */
  sandbox: ReportSandbox | null;
};
