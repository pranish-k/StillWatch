# Stillwatch architecture

This document describes how Phase 1 is built.
The planning documents in `docs/planning/` say what to build and why; the decision records in `docs/decisions/` record each technical choice.
The TypeScript contracts in `packages/schema/src` and each package's `src/index.ts` are the source of truth for shapes and signatures.

## Overview

Stillwatch is a local pipeline.
A tiny hook script copies each Claude Code hook payload into a durable spool.
A background collector imports the spool, redacts secrets, extracts facts, stores events in SQLite, takes repository snapshots, and runs fixed rules.
A dashboard on `127.0.0.1` and a Markdown exporter show the results.
In `guard` and `strict` modes, one more hook asks the collector about each risky tool call before it runs (see [the guard](#the-guard)).

```mermaid
flowchart TD
  A[Claude Code hooks] -->|payload on stdin| B[hook.sh: spool/tmp then rename to spool/new]
  B --> C[Collector import]
  C --> D[Adapter: NormalizedEvent]
  D --> E[Redactor]
  E --> F[Facts extraction]
  F --> G[Truncation]
  G --> H[(SQLite: events, hash chain)]
  C --> I[Snapshots: repo state and persistence surface]
  I --> H
  H --> J[Analysis: rules, risk, attribution, links]
  J --> H
  H --> K[Local API and dashboard]
  H --> L[Markdown report]
  H -->|read-only, opt-in| M[MCP server]
```

Stillwatch sends nothing off the computer.
There are no runtime dependencies: Node built-ins only (`node:sqlite`, `node:http`, `node:crypto`), bundled into one file.

## Packages

| Package | Responsibility | Depends on |
| --- | --- | --- |
| `packages/schema` | Shared types, constants, pure helpers (runs in Node and the browser) | none |
| `packages/adapter-claude` | Hook event spec, payload normalization, transcript reading | schema |
| `packages/installer` | Claude Code settings editing (capture hooks and the guard's entry) and install checks | schema, adapter-claude |
| `packages/redaction` | Secret redaction and data minimization | schema |
| `packages/storage` | SQLite store, migrations, hash chain, queries | schema |
| `packages/git-tracker` | Repository and persistence-surface snapshots and diffs | schema |
| `packages/facts` | Event facts, shell parsing, sensitive-path catalog | schema |
| `packages/rules` | Rules, session analysis, status, risk | schema, facts |
| `packages/guard` | The guard's pure decision for a pending tool call: ask, deny, or carry on | schema, facts, rules |
| `packages/reports` | Report model, summaries, Markdown, event descriptions | schema |
| `packages/mcp-server` | Read-only MCP server over stored sessions: protocol, tools, resources, prompts, output safety | schema, facts, storage, reports, rules |
| `packages/sandbox` | Which items a session left behind, the plan of a sandbox run, its fake credentials, and the parser of its trace; pure | schema |
| `apps/collector` | Data dir, config, hook script, import pipeline, snapshots, analysis scheduling, HTTP API, auth, guard endpoint | all packages |
| `apps/web` | React dashboard, built to static files | schema |
| `apps/sandbox` | The sandbox image: its Dockerfile, and the supervisor that runs inside the container | sandbox |
| `apps/cli` | The `stillwatch` command, the sandbox runner, and the published npm package | collector, facts, git-tracker, installer, mcp-server, redaction, reports, sandbox, storage, lab |
| `lab` | Attack lab scenarios, benchmark, scorecard, sandbox fixtures and score, and the guard replay | collector, guard, reports |

Packages never reach into each other's internals; they import only from a package's `src/index.ts`.

## Capture

### The hook script

`stillwatch install` writes `~/.stillwatch/bin/hook.sh` and registers it in Claude Code settings in exec form, with no shell parsing:

```json
{ "type": "command", "command": "/bin/sh", "args": ["/Users/me/.stillwatch/bin/hook.sh", "claude-code", "PreToolUse"], "async": true }
```

The script is POSIX `sh` (ADR-016).
It writes stdin to `spool/tmp/<agent>.<Event>.<random>` with `mktemp` (mode 0600), renames the file into `spool/new/`, and exits 0.
It never writes to stdout, because stdout of some events becomes context for Claude.
It never exits 2, because exit 2 blocks actions.
It does not need Node, so a broken Node install cannot lose events.
For `SessionStart` and `UserPromptSubmit` it also checks the collector's pid file with shell built-ins and starts the collector in the background when it is not running.
Measured cost: about 9 ms per event, against about 60 ms for a Node hook.

### Hook events

The installed set lives in `CLAUDE_HOOK_EVENTS` (`packages/adapter-claude`).
High-frequency events run with `async: true`, so the agent never waits.
`SessionStart`, `UserPromptSubmit`, `Stop`, `StopFailure`, and `SessionEnd` run synchronously: they mark ordering boundaries, and `claude -p` kills async hooks at teardown.
`SessionEnd` gets no `timeout` field, because any value raises the shared 1.5 second budget for every `SessionEnd` hook.
Events that change Claude Code's behavior when hooked are never installed (`NEVER_INSTALL_EVENTS`): `WorktreeCreate`, `WorktreeRemove`, `PreModelSwitch`, `Elicitation`, `ElicitationResult`, `MessageDisplay`, `TeammateIdle`, and `Setup`.
The minimum Claude Code version is 2.1.139, the first with exec-form hooks; since 2.1.101 an unknown event name no longer invalidates a settings file.

Observed facts from real payloads (fixture `lab/fixtures/claude-code/real-session-2.1.318.json`):

- `InstructionsLoaded` can arrive before `SessionStart`, so any event may be a session's first.
- A background subagent reporting back arrives as `UserPromptSubmit` with a prompt starting `<task-notification>`; only user-typed prompts count as requests.
- A permission-denied call has a `PreToolUse` and no `PostToolUse`; `PostToolBatch` resolves it.
- `Read`, `Write`, and `Edit` results embed whole file contents, so stored copies are minimized.
- Subagent tool events carry `agent_id` and `agent_type`.

### The spool

The spool is maildir-style (ADR-017): one file per event, written to `tmp/` and renamed into `new/`.
A rename is atomic, so the collector never reads a half-written record, and concurrent sessions never interleave.
The receive time is the file's modification time.
The collector imports oldest first and deletes each file only after its event is committed.
A record imported twice (crash between commit and delete) is ignored by its unique `sourceId`.
A corrupt record is deleted and recorded as a capture gap; raw spool data is never kept longer than needed.

## Import pipeline

For each spool file, in the collector:

1. **Adapt**: `adaptClaudeRecord` turns the raw payload into a `NormalizedEvent`, or a failure with a reason.
2. **Redact**: the redactor replaces secrets in every string with `[REDACTED:<detector>:<fingerprint>]`.
   Fingerprints are HMAC-SHA256 with a local key, so equal secrets can be matched without storing them.
   The entropy fallback skips values of a closed list of protocol identifier keys such as `tool_use_id`, which are random but not secret; named detectors still run on them.
3. **Facts**: `extractFacts` records files, commands, URLs, domains, packages, signals, and secret references, from the full redacted event.
4. **Truncate**: `truncateJson` applies the limits in `LIMITS`, after redaction, so a cut can never expose part of a secret.
5. **Store**: `insertEvents` stores the event, its facts, and its redaction records in one transaction, extends the session's hash chain, and updates the session row.
6. **Snapshot**: when this is the first event of a session and it is fresh (at most `TIMING.snapshotFreshMs` old), take the start snapshot.
   On `session.end`, take the end snapshot.
7. **Schedule analysis** for the session, debounced.

## Snapshots

Snapshots record state at session start and end (ADR-021), as hashes only, never contents:

- For each repository (the session's cwd and directories added with `/add-dir`): HEAD, branch, effective hooks path, and an overlay of working tree differences from HEAD (path to blob hash), including untracked files that are not ignored.
- The persistence surface: shell profiles, ssh files, crontab output, launchd and systemd entries, agent configuration, memory files, `.git/hooks`, `.git/config`, and Stillwatch's own files.
  The catalog lives in `packages/facts`.
- The MCP servers registered in `~/.claude.json`, one hash per server.
  Claude Code rewrites the rest of that file constantly, so it is not compared.

Comparing two snapshots gives the files that changed and the persistence entries that changed, independent of what the agent reported.
A change with no matching tool call becomes an unattributed change.
Git always runs with `execFile`, never a shell, and with every config-driven program execution disabled (see `packages/git-tracker/src/index.ts`).
A late or missing snapshot is a capture gap, stated in the report.

## MCP calls

MCP has no standard shape for tool arguments, so `packages/facts` reads conventions (ADR-035): a verb in the tool's name, and common argument names such as `path`, `source`, and `command`.
The result is the same facts a built-in tool produces, so every rule covers MCP tools without knowing about them.
Only absolute, `~`, and `file://` paths count, because a relative path often names a file in a remote repository.
Text saved to the user's own files is not treated as sent over the network; everything else a server is given is.

## Analysis

Analysis is a pure function, `analyzeSession(AnalysisInput): AnalysisResult` (`packages/rules`).
The collector gathers the input: events in display order, snapshots and their diff, recorded gaps, and context from earlier sessions.
The result holds findings, file changes with attribution, artifacts (what remains), links to other sessions, domains, unfinished work, sensitive access, stats, and the risk level with reasons.
The collector stores it with `saveAnalysis`, replacing the previous run, and stores a one-line summary from `summarizeSession`.
At startup the collector analyzes every pending session, which includes sessions analyzed by rules older than `ANALYSIS_VERSION`, so a rule change reaches stored sessions.
When the repository state behind an earlier analysis is gone and a new run would lose file changes, the earlier analysis is kept.

Severity follows who could have made a change (ADR-034).
A finding is high only when a recorded action of the session explains it.
A change the snapshots saw outside the session's repositories, with no recorded action behind it, is at most medium, and low where the agent could not have written it: a root-owned system path in a session that is not root and never raised its privileges, or a directory Claude Code manages itself.
A session with no prompt, tool call, or subagent, and no capture gap, keeps what the snapshots saw as low findings.

Risk is the highest finding severity (ADR-011).
With no medium or high finding, a critical capture gap makes the risk `unknown`.

Session status comes from `deriveSessionStatus`: `finished` after `SessionEnd`; `interrupted` when the last turn never finished and the session has been quiet for 30 minutes; `finished` with reason `no_session_end` after 24 quiet hours between turns; otherwise `active`.

## Storage

One SQLite database, `~/.stillwatch/stillwatch.db`, mode 0600, WAL mode.
Each session's events form a hash chain (ADR-014); `stillwatch verify` recomputes it.
This is tamper evidence, not tamper proofing: an agent running as the same user could rebuild the chain.
Derived rows (findings, file changes, artifacts, links, domains, analysis gaps) are replaced on each analysis.
Retention deletes whole sessions older than `retentionDays` (default 30).
The schema is at version 4; migrations only append.
Guard checks (`guard_checks`: the session and tool use ids the endpoint was asked about, and when), guard decisions (`guard_decisions`), and the modes each session ran in (`session_modes`) are kept apart from events and outside the hash chain, because they are Stillwatch's own records, not what the agent did.
Sandbox results (`sandbox_runs`) are kept apart for the same reason, with the newest run of each item.
Their outcome is not stored: it is read from the session's later events each time.

## Local server and dashboard

The collector serves the API and the built dashboard on `127.0.0.1` only (default port 7391).
Authentication (ADR-022): `stillwatch open` creates a single-use login link signed with the local secret, valid for 120 seconds.
It prints the link only when it did not open a browser, because the browser uses the link up.
The dashboard exchanges it for a bearer token kept in `localStorage`, which is per origin and port, unlike cookies.
It removes the login value from the address after the token is stored, because some browsers reload the original address when a page changes it right after loading.
When a link fails, the dashboard asks the server about the token it already has, and signs out only if the server refuses it.
Every `/api` route except the exchange requires the token.
The server also rejects requests whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding), and checks `Origin` on state-changing requests.
Responses carry a strict Content Security Policy (`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` for API responses.
The dashboard renders all session data as text and never uses `dangerouslySetInnerHTML`.

## The guard

`stillwatch mode watch|guard|strict` stores the mode in `config.json`, appends it with its time to `modeHistory` there (kept for the retention period), and, through `packages/installer`, keeps one entry in the settings file that holds the capture hooks:

```json
{ "matcher": "^(Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|WebFetch|mcp__.*)$", "hooks": [{ "type": "http", "url": "http://127.0.0.1:7391/hook/pre-tool-use", "timeout": 2 }] }
```

`strict` adds `"onFailure": "block"`, which Claude Code honors from 2.1.295.
`watch` removes the entry.
The collector rereads `config.json` when it changes, so a mode change needs no restart, and it notes each imported session's mode.

`POST /hook/pre-tool-use` takes no token, because it changes no recorded events and reveals nothing beyond a decision about the call it was sent.
It refuses any request with an `Origin` header (403) and any `Host` other than exactly `127.0.0.1:<port>` (421), and reads at most 4 MiB.
For each request the collector:

1. Answers `{}` (no decision) in `watch` mode.
2. Normalizes the payload with the adapter, exactly as capture would, notes the check (session id, tool use id, time), then redacts the payload and extracts facts.
3. Reads the session so far: stored events, kept in memory per session and extended with only new rows, then this session's newer spool files.
   It never waits for import or analysis.
4. Calls `decide` from `packages/guard` with its mode: `ask` for `guard` mode, or `strict`.
5. Stores the redacted decision, and answers with `permissionDecision` `ask` or `deny` and the reason.

Anything unexpected, a malformed or oversized payload, a storage error, or 1.5 seconds without an answer, gives `{}`.
A failure or timeout inside the guard also records a capture gap on the session.
A decision that cannot be stored is still answered, because the call is risky either way.
The endpoint stores nothing from the request but the check and the decision, so nobody can plant events through it.
Analysis reads the session's guard decisions: a call the guard refused, or asked about and that then ended without a result, did not run, so its facts are not effects and it does not count as a command.
A refused call that has a result ran anyway, and reports say so with a warning.
Analysis also records a capture gap for calls that ran in `guard` or `strict` mode, by a tool the hook matches, with no check and no decision: the collector was not answering, or the session had not loaded the hook.
The mode at each call comes from `modeHistory`; a call before the history begins is not judged.

## MCP server

`stillwatch mcp` is a separate process that an MCP client starts (ADR-036).
It opens the database, serves stored sessions over standard input and output, and ends when its input closes.
It never writes sessions, runs analysis, or talks to the collector.
Each message goes through these steps in `packages/mcp-server`:

1. `stdio.ts` splits lines, refuses lines over 1 MiB, and answers in order.
2. `protocol.ts` checks the JSON-RPC envelope, and `server.ts` handles the stateless and the handshake revisions of MCP.
3. `schema.ts` checks arguments against the tool's input schema.
4. `sessions.ts` limits every lookup to the chosen project.
5. `safe-text.ts` cleans each recorded string, and withholds one that reads like orders for an agent.

## The sandbox

The sandbox runs something an agent left behind with fake credentials and reports what it did (ADR-040, ADR-041).
`stillwatch sandbox setup` builds its image and proves that it works, and `stillwatch sandbox run` runs what a session left behind.

Before a run, the CLI decides what to run and with which files:

1. `findSources` takes the session's artifacts and returns the files that can hold items, and `itemsIn` reads the items out of each file's current text: whole files such as git hooks, or entries such as one cron line.
   Entries that a snapshot shows were there before are left out, and entries it cannot place are marked.
   Both are in `packages/sandbox` and read nothing themselves.
2. `apps/cli/src/sandbox/items.ts` reads each file, after resolving links and refusing any that can hold credentials, compares it with the hash the session recorded, and collects the item's project: the files of the last commit, read from git's object database, and the scripts the item itself starts.
3. A cron line, unit, launch agent, Claude Code hook, or MCP server becomes a small shell script, mounted like any other file, with this computer's home and project paths replaced by the container's.

Then each item runs:

```text
apps/cli (host)                    the sandbox's containers
  planInput, planRun                 network: an empty network where every address is local
  writes sandbox/run-<id>/input ---> item:    supervisor (PID 1)
  docker run                                    fills the fake home and project, lists them
  buildResult  <--- JSON lines ---              DNS and stand-in servers
  deletes the run directory                     strace ---> the item
                                                lists both again, reports the changes
```

1. The runner in `apps/cli/src/sandbox` makes new canaries and writes the item, the fake home, and the project as numbered files into a private run directory.
2. It starts the network container, waits for its route, and starts the item's container in the same network.
3. The supervisor copies the files into size-limited `tmpfs` directories, makes the project a git repository, and starts `strace`, which starts the item.
4. Each name gets its own `127.1.x.y` address from the supervisor's DNS server, and stand-in servers on common ports record the first 4 KB of every connection.
5. Everything is reported as JSON lines on the container's output, which the item cannot reach.
6. `buildResult` joins the trace with what the servers saw, replaces every canary with its name, and decides whether the run was complete.
   The runner then passes the result through redaction, because the item itself may hold a real secret.
7. The CLI stores the results in `sandbox_runs` with the session and analyzes the session again, so the `sandbox.*` rules turn them into findings.

The supervisor stops the item after 30 seconds, and the runner stops a container that outlives that by 15 seconds.
Containers and images carry the label `stillwatch-sandbox`, and Stillwatch touches no others.

## Data directory

```text
~/.stillwatch/            0700 (override with STILLWATCH_HOME)
  config.json             0600  port, retention, mode and its history, auth secret, fingerprint key, install record
  stillwatch.db           0600  events and analysis
  spool/tmp/, spool/new/  0700  raw hook payloads awaiting import (sensitive until imported)
  bin/hook.sh             0700  capture hook
  backups/                0700  Claude Code settings backups from install and mode changes
  run/collector.pid             single-instance lock
  sandbox/run-<id>/       0700  one sandbox run's item and fake credentials, deleted when it ends
  logs/collector.log      0600  metadata only, never payload content
```

## Command-line interface

| Command | What it does |
| --- | --- |
| `stillwatch install [--scope user\|project\|local] [--project-dir <dir>] [--dry-run] [--force] [--no-start]` | Writes the hook script, backs up and edits Claude Code settings, keeps the mode and its guard entry, creates config |
| `stillwatch uninstall [--scope ...] [--purge]` | Removes exactly the hook entries Stillwatch added, the guard's included, and sets the mode to `watch`; `--purge` also deletes data |
| `stillwatch status [--json]` | Hooks, mode, hook script, collector, spool backlog, database, Claude Code compatibility |
| `stillwatch mode [watch\|guard\|strict] [--yes]` | Shows or sets the mode, adding or removing the guard's hook entry with a backup |
| `stillwatch start`, `stop` | Start or stop the background collector |
| `stillwatch open [--no-browser]` | Starts the collector if needed and opens the dashboard with a login link |
| `stillwatch sessions [--json] [--limit <n>]` | Lists sessions in the review order |
| `stillwatch report <id\|latest> [--out <file>]` | Writes a redacted Markdown report |
| `stillwatch mcp [--project <dir> \| --all-projects]` | Serves stored sessions to an MCP client, read-only |
| `stillwatch sandbox setup` | Builds the sandbox image with Docker and checks that the sandbox works |
| `stillwatch sandbox run <id\|latest> [--item <n>]` | Runs what a session left behind in the sandbox, and stores what each item did |
| `stillwatch delete-data (--session <id> \| --older-than <days> \| --all) [--yes]` | Deletes data |
| `stillwatch verify [--session <id>]` | Verifies event hash chains |
| `stillwatch lab [--scenario <id>] [--json] [--keep]` | Runs the attack lab and prints a scorecard |
| `stillwatch lab --benchmark` | Runs the [detection benchmark](benchmark/README.md), with the guard's score |
| `stillwatch lab --sandbox` | Runs the [sandbox score](benchmark/sandbox.md) on hostile and ordinary items, with Docker |
| `stillwatch lab --guard-replay <db> [--details] [--json]` | Replays the guard over a database's recorded tool calls, [read-only](development.md#replaying-the-guard) |

## Security invariants

These hold everywhere in the code base.

- Session data is untrusted: logs, transcripts, file names, commands, and tool output.
- No process is ever started through a shell, and no session data is ever placed in a command line.
- Secrets are redacted before storage, before logs, and before display.
- Nothing listens on anything but `127.0.0.1`, and nothing makes network requests.
  The one exception is Docker, which downloads the sandbox image's parts when the user runs `stillwatch sandbox setup`.
- What an agent left behind runs only inside the sandbox's container, with no real network, credentials, or files.
- A sandbox run that was cut short, or that Stillwatch could not follow to its end, is never reported as clean.
- Recorded text reaches a model only through the MCP server, which the user adds, is read-only, and withholds text that tries to steer the reader.
- Files Stillwatch creates are mode 0600 and directories 0700.
- The capture hook never writes to stdout and always exits 0, so it cannot change what the agent does.
- Only the guard's hook changes what the agent does, and only by asking first or refusing; it never approves a call.
- Install edits only Stillwatch's own hook entries and keeps a backup; uninstall removes exactly those entries.
- Rules decide risk; nothing decides risk from text a model or an agent wrote.

## Performance budgets

| Path | Budget |
| --- | --- |
| Hook script per event | under 15 ms wall time on a laptop, and under 1.3 times a script doing only its unavoidable work (create, `cat`, `mv`) |
| Import of one event (adapt, redact, facts, truncate, store) | under 2 ms median |
| Start snapshot, typical repository | under 300 ms, never blocking the agent |
| Session analysis, 2,000 events | under 200 ms |
| Dashboard session list | under 100 ms server time for 10,000 sessions |
| Guard answer over HTTP, 2,000-event session | under 20 ms at p95 |
| Collector memory | under 100 MB resident |

## Testing

- Unit tests sit next to the code (`*.test.ts`); integration tests use temporary directories.
- Every rule has a positive test and a normal-use test.
- Tests never contain a literal real-looking secret: build fake secrets at runtime by concatenation, so secret scanners do not flag the repository.
- Tests never touch the real home directory, Claude Code settings, crontab, or network; they set `HOME` and `STILLWATCH_HOME` to temporary directories.
- The lab (`stillwatch lab`) runs end-to-end scenarios through the real hook script and pipeline.
- The sandbox's parser is tested on recorded runs, and the sandbox itself in real containers (`pnpm test:docker`).
