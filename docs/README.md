# Stillwatch documentation

## Using Stillwatch

- [Setup](setup.md): install from source, commands, uninstall, and troubleshooting.
- [The guard](guard.md): the watch, guard, and strict modes, what the guard asks about, and how to turn it off.
- [MCP guide](mcp.md): how Stillwatch watches MCP servers, and how to ask an agent about your sessions.
- [Privacy](security/privacy.md): what is stored, where, for how long, and how to delete it.
- [Limits](security/limits.md): what Stillwatch cannot see, and why.

## How it is built

- [Architecture](architecture.md): the pipeline, packages, capture, storage, analysis, and security invariants.
- [Architecture decisions](decisions/README.md): every technical choice, ADR-001 to ADR-041.
- [Threat model](security/threat-model.md): assets, actors, trust boundaries, threats, and residual risks, the guard's included.
- [Development](development.md): layout, commands, testing rules, adding rules and adapters, and releases.

## Planning

- [Project brief](planning/project-brief.md): the problem, the opportunity, and the original roadmap.
- [Detailed spec](planning/detailed-spec.md): requirements, system design, hook events, rules, and reports.
- [Project guideline](planning/project-guideline.md): Phase 1 scope, stages, working rules, and quality gates.
- [Phase 1 task plan](planning/phase-1-task-plan.md): task-level work for each stage.
- [Guard and sandbox plan](planning/guard-and-sandbox-plan.md): the guard, built and waiting on two weeks of real use, and the sandbox for what agents leave behind, which runs each kind of item and reports what it did.
- [Sandbox spike](planning/sandbox-spike.md): what milestone S0 tried, the container flags and `strace` setting that work, and what it recommended.

## Research

- [Secure Agent Runtime brief](research/secure-agent-runtime-brief.md): a separate project idea considered alongside Stillwatch.
