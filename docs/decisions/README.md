# Stillwatch: Architecture Decisions

The main architecture is a small local pipeline: hooks write to a durable spool, a collector redacts and stores events, and a dashboard reads the results.
ADR-001 to ADR-015 were proposed before coding and accepted during the Phase 1 build.
ADR-016 onward record choices made while building.
[The architecture document](../architecture.md) describes the system as built.

| ID | Decision | Status |
| --- | --- | --- |
| ADR-001 | Build a local-first app | Accepted |
| ADR-002 | Start with Claude Code only | Accepted |
| ADR-003 | Observe only in Phase 1 | Accepted, superseded in part by ADR-039 |
| ADR-004 | Capture through hooks, using transcripts as backup | Accepted |
| ADR-005 | Write events to a spool before processing | Accepted, refined by ADR-017 |
| ADR-006 | Use a shared event format with agent adapters | Accepted |
| ADR-007 | Use TypeScript across the project | Accepted, refined by ADR-016 |
| ADR-008 | Use SQLite for local storage | Accepted |
| ADR-009 | Redact before storage | Accepted |
| ADR-010 | Use fixed rules for risk decisions | Accepted |
| ADR-011 | Use rule-based risk levels, not numeric scores | Accepted |
| ADR-012 | Use a local web dashboard | Accepted |
| ADR-013 | Bind to localhost with a token | Accepted, refined by ADR-022 |
| ADR-014 | Add a hash chain to events | Accepted |
| ADR-015 | Distribute as an npm package first | Accepted |
| ADR-016 | The capture hook is a POSIX shell script that only spools raw payloads | Accepted |
| ADR-017 | One file per event in a maildir-style spool | Accepted |
| ADR-018 | Use the built-in node:sqlite module | Accepted |
| ADR-019 | Zero runtime dependencies in one bundled file | Accepted |
| ADR-020 | Async hooks for frequent events, sync hooks for turn and session boundaries | Accepted |
| ADR-021 | Start and end snapshots instead of a live file watcher | Accepted |
| ADR-022 | Login link and bearer token for the dashboard, not cookies | Accepted |
| ADR-023 | Facts are separate from rules and computed at import | Accepted |
| ADR-024 | The capture hook starts the collector when it is not running | Accepted |
| ADR-025 | TypeScript 6 with type-aware lint rules | Accepted |
| ADR-026 | Minimum Claude Code version 2.1.139 | Accepted |
| ADR-027 | Redaction fingerprints and data minimization limits | Accepted |
| ADR-028 | User-scope install by default | Accepted |
| ADR-029 | pnpm workspace with internal TypeScript-source packages | Accepted |
| ADR-030 | The hook runs from stable paths, copying the CLI out of temporary caches | Accepted |
| ADR-031 | Publish one npm package, MIT licensed, with alpha versions on `latest` | Accepted, superseded in part by ADR-043 |
| ADR-032 | A detection benchmark with a held-out set | Accepted |
| ADR-033 | Severity follows evidence the user asked for it, and content | Accepted |
| ADR-034 | Severity follows who could have made the change | Accepted |
| ADR-035 | MCP calls produce the same facts as built-in tools | Accepted |
| ADR-036 | An opt-in, read-only MCP server, written without the SDK | Accepted |
| ADR-037 | A new version on main publishes itself | Accepted, superseded in part by ADR-042 |
| ADR-038 | The guard follows where data goes on a command line | Accepted |
| ADR-039 | An opt-in guard that can ask or refuse before a tool call | Accepted |
| ADR-040 | A sandbox in Docker for running what an agent left behind | Accepted |
| ADR-041 | Running what a session left behind, and keeping the results | Accepted |
| ADR-042 | A release starts only by hand | Accepted |
| ADR-043 | 0.1.0 is the first full release | Accepted |

To change a decision, add a new record that replaces the old one.
Keep the original, so the reasoning stays visible.

## System architecture

The hook path stays small and fast, while heavier work happens later in the collector.
If the collector stops, events wait safely in the spool.

```mermaid
flowchart TD
  A[Claude Code hooks] --> B[Durable spool]
  B --> C[Collector: normalizes events and removes secrets first]
  D[Transcript files] --> C
  E[Git repository] --> C
  C --> F[SQLite event store]
  F --> G[Rule engine]
  G --> H[Local dashboard]
  G --> I[Report exporter]
```

All Phase 1 data stays on the user's computer.

## Product shape and capture

### ADR-001: Build a local-first app

**Decision:** Store and process all Phase 1 data on the user's computer.

**Why:** Agent sessions can contain private code and secrets.
Local storage makes the product easier to trust and avoids running a service.

**Alternatives:** A hosted dashboard would simplify team features, but it adds accounts, security duties, and hosting costs.

**Cost:** No cross-device view, and the app can't protect data from someone who controls the computer.

### ADR-002: Start with Claude Code only

**Decision:** Support one agent in Phase 1, while keeping the design ready for more.

**Why:** Claude Code has a detailed [hook system](https://code.claude.com/docs/en/hooks) that supplies most of the required events.
One deep integration will reveal more than two shallow ones.

**Alternatives:** Starting with Claude Code and Codex would widen the audience, but it would slow the first proof.

**Cost:** Early testers must use Claude Code.

### ADR-003: Observe only in Phase 1

**Decision:** The app records and reports, but doesn't block actions.

**Why:** A false block interrupts real work, while a false alert costs a few seconds.
Accuracy should be proven before enforcement.

**Alternatives:** Early blocking would make a stronger security claim, but a bug could stop sessions.

**Cost:** A harmful action is detected after it happens.

**Superseded in part by:** ADR-039, which lets Stillwatch ask or refuse before a tool call, only in a mode the user picks; `watch`, the default, still only observes.

### ADR-004: Capture through hooks, with transcripts as backup

**Decision:** Use hook events as the main source, then compare them with transcripts and Git changes.

**Why:** Hooks provide structured events, including tool calls and config changes.
Transcripts fill some gaps, although the [documentation notes](https://code.claude.com/docs/en/hooks) that transcript writes can lag behind the live session.

**Alternatives:** Reading transcripts alone is simpler, but gives less session context.
System-level monitoring sees more, but needs elevated access and more specialized work.

**Cost:** Hooks may not reveal everything a script does internally.
The app must show this as a limit.

### ADR-005: Write events to a spool before processing

**Decision:** The hook handler appends each event to a local file, then exits.
The collector imports the file later.

**Why:** This keeps hooks fast and prevents event loss if the collector is down.
Claude Code's `SessionEnd` hooks also have a [short time budget](https://code.claude.com/docs/en/hooks), so that path must be especially quick.

**Alternatives:** Sending events directly to a local server is simpler, but events could be lost when it isn't running.

**Cost:** The timeline may lag by a moment, and raw spool files need strict permissions and prompt deletion.
Treat the spool as sensitive until events are redacted and imported.

**Refined by:** ADR-017, which writes one file per event instead of appending to a shared file.

### ADR-006: Use a shared event format with adapters

**Decision:** Convert agent-specific data into one internal format.

**Why:** Rules and reports stay independent of any one agent, which makes Codex support easier later.

**Alternatives:** Using Claude Code's format directly would be faster at first, but would spread its details through the code.

**Cost:** The design needs a small mapping layer.
Keep the original event type for debugging.

## Storage, analysis, and interface

### ADR-007: Use TypeScript across the project

**Decision:** Build the command-line tool, collector, and dashboard in TypeScript.

**Why:** One language keeps a solo project simpler, and shared types reduce mismatches between the backend and dashboard.

**Alternatives:** Rust would give a stronger single binary and better performance, but it would slow early iteration.
Python is quick to write, but packaging a local app is harder.

**Cost:** Users need a JavaScript runtime in Phase 1.
If the core proves valuable, the hook handler can move to a compiled language later.

**Refined by:** ADR-016, which makes the hook handler a POSIX shell script, so the hot path needs no JavaScript runtime.

### ADR-008: Use SQLite for local storage

**Decision:** Store events, sessions, findings, and links in one local SQLite database.

**Why:** It needs no separate server, works well with structured queries, and is easy to back up or delete.

**Alternatives:** Plain JSON files are simple but hard to query.
PostgreSQL is powerful, but too heavy for a local tool.

**Cost:** It suits one machine, so team sync will need a different design.

### ADR-009: Redact before storage

**Decision:** The collector removes secrets before writing to the database, UI, or reports.

**Why:** A monitoring app shouldn't create a second copy of the secrets it detects.

**Alternatives:** Encrypting everything keeps full detail, but still creates a valuable target and adds key management.

**Cost:** Some original values can't be recovered.
Store the reason and location of a redaction, not the secret itself.
Use known key patterns and entropy checks, and accept that redaction can miss unusual secrets.

### ADR-010: Use fixed rules for risk decisions

**Decision:** Findings come from code rules, not an AI model.

**Why:** Fixed rules are repeatable, testable, and can't be talked out of a result by a malicious log entry.

**Alternatives:** An AI classifier could judge more situations, but it adds cost, inconsistency, and prompt injection risk.

**Cost:** Rules miss some subtle behavior.
AI summaries can help explain findings in Phase 2, without changing them.

### ADR-011: Use rule-based risk levels

**Decision:** Sessions are low, medium, high, or unknown.
The session takes the highest finding's level.

**Why:** A person can understand and challenge a reason faster than a number.

**Alternatives:** A 0 to 100 score looks precise, but would imply accuracy the app can't justify.

**Cost:** It offers less ranking detail, so sort sessions within a level by time and finding count.

### ADR-012: Use a local web dashboard

**Decision:** Serve the interface from the collector and open it in a browser.

**Why:** It is quick to build, works on macOS and Linux, and avoids desktop packaging during validation.

**Alternatives:** Tauri or Electron feels more native, but adds packaging work.
A terminal interface is lighter, but weaker for timelines and diffs.

**Cost:** It may feel less polished.
Revisit a desktop app after the alpha.

## Security and distribution

### ADR-013: Bind to localhost with a token

**Decision:** Listen only on `127.0.0.1`, require a random local token, and check request origins.

**Why:** A malicious website could otherwise try to reach a local service.
The dashboard contains sensitive information and needs protection.

**Alternatives:** A Unix socket limits access well, but makes browser access harder.

**Cost:** Setup is slightly more complex.
The `stillwatch open` command should handle the token automatically.

**Refined by:** ADR-022, which defines how the token is issued and carried.

### ADR-014: Add a hash chain to events

**Decision:** Each stored event includes a hash of its content and the prior event.

**Why:** Later edits to history become detectable, which supports the product's evidence promise.

**Alternatives:** Skipping this reduces work, but makes the log easier to rewrite without notice.

**Cost:** An agent running as the same user could rebuild the whole chain, so this is tamper evidence, not tamper proofing.
Stronger protection needs a separate user or remote anchor.

### ADR-015: Distribute as an npm package first

**Decision:** Install through npm during the alpha.

**Why:** Claude Code users are likely developers, and npm removes most packaging work for a first test.

**Alternatives:** Homebrew and signed desktop installers are friendlier, but take longer to maintain.

**Cost:** Package supply-chain security matters.
Use two-factor publishing, a lockfile, and minimal dependencies.

## Decisions made during the build

### ADR-016: The capture hook is a POSIX shell script that only spools raw payloads

**Decision:** The hook Claude Code runs is `~/.stillwatch/bin/hook.sh`, a POSIX `sh` script registered in exec form.
It copies the payload from stdin into the spool and exits 0, without parsing it.

**Why:** It measured about 9 ms per event, against about 60 ms for a Node hook.
No Node runs on the hot path, so a Node upgrade or version switch cannot lose events.
The hook never parses untrusted input, which keeps its attack surface tiny.
Exec form passes arguments without shell parsing.

**Alternatives:** A Node hook keeps one language but costs about 60 ms per event.
A compiled binary is faster still, but needs a build for each platform.

**Cost:** The receive time is the spool file's modification time.
All parsing moves to the collector.
It needs POSIX `sh` and `mktemp`, so it supports macOS and Linux only, matching Phase 1.

### ADR-017: One file per event in a maildir-style spool

**Decision:** The hook writes each event to its own file in `spool/tmp/`, then renames it into `spool/new/`.
The collector imports `spool/new/` oldest first and deletes each file after its event is committed.

**Why:** A rename is atomic, so the collector never reads a partial record.
Concurrent sessions never interleave, no read offsets are needed, and a record imported twice is ignored by its file name.

**Alternatives:** An append-only JSONL file per session needs read offsets, rotation, and handling of partial last lines.

**Cost:** Many small files pile up while the collector is down, and each import lists a directory.

### ADR-018: Use the built-in node:sqlite module

**Decision:** Store data through Node's built-in `node:sqlite` module.

**Why:** There is no native addon to compile and no install script to run, which keeps installs fast and dependency-free.

**Alternatives:** `better-sqlite3` is mature and fast, but needs a native build or prebuilt binary and an install script.

**Cost:** It requires Node 22.13 or newer.
Node still prints an experimental warning for the module, which Stillwatch filters.
Only the API available in Node 22.13 can be used.

### ADR-019: Zero runtime dependencies in one bundled file

**Decision:** The published package has no runtime dependencies.
esbuild bundles the CLI, collector, lab, and internal packages into one file, next to the built dashboard.

**Why:** Fewer dependencies mean a smaller supply chain to trust (ADR-015), faster installs, and code users can read.

**Alternatives:** A normal dependency tree saves writing code, but every dependency is another party to trust.

**Cost:** HTTP routing, argument parsing, and validation are written by hand.

### ADR-020: Async hooks for frequent events, sync hooks for turn and session boundaries

**Decision:** Tool, permission, subagent, and other frequent events use `async: true`.
`SessionStart`, `UserPromptSubmit`, `Stop`, `StopFailure`, and `SessionEnd` run synchronously, and `SessionEnd` gets no `timeout` field.

**Why:** Async hooks add no latency to tool calls.
Sync hooks mark ordering boundaries, and `claude -p` kills async hooks still running at teardown, which would lose a session's final events.
Any `timeout` on a `SessionEnd` hook raises the shared 1.5 second budget for every `SessionEnd` hook.

**Alternatives:** All sync hooks add latency to every tool call.
All async hooks can lose final events in headless mode.

**Cost:** Async events can arrive slightly out of order, so storage always orders a tool result after its call.

### ADR-021: Start and end snapshots instead of a live file watcher

**Decision:** At session start and end, record repository state and the persistence surface as hashes: HEAD, branch, hooks path, the hashes of working tree changes, and hashes of shell profiles, scheduled tasks, agent configuration, memory files, and Stillwatch's own files.
Compare the two snapshots to find what changed.

**Why:** It is independent evidence that catches changes made inside scripts that hooks cannot see into.
It stores no copy of file contents (ADR-009), and it needs no long-running watcher over the home directory.

**Alternatives:** A Chokidar file watcher gives exact timing, but costs resources, can miss events, and only works while running.
Copying file contents allows content diffs, but stores secrets.

**Cost:** There is no exact timing for changes within a session, except when a tool call explains them.
Reports show paths, change kinds, and line counts where git provides them, not content diffs.

### ADR-022: Login link and bearer token for the dashboard, not cookies

**Decision:** `stillwatch open` creates a single-use login link signed with a local secret and valid for 120 seconds.
The dashboard exchanges it for a bearer token, valid for 30 days, kept in `localStorage` and sent in the `Authorization` header.

**Why:** Browsers share cookies for `127.0.0.1` across ports, so any other local web server the user visits would receive a cookie.
`localStorage` is scoped to the origin, including the port.
Without ambient credentials, cross-site request forgery has nothing to use.

**Alternatives:** A cookie session is simpler, but leaks across local ports.
A token in the URL ends up in browser history.

**Cost:** A token in `localStorage` is readable by any script on the page, so the dashboard must stay free of script injection: a strict Content Security Policy, no inline scripts, and session data rendered only as text.

### ADR-023: Facts are separate from rules and computed at import

**Decision:** `packages/facts` turns each event into facts (files, commands, URLs, domains, packages, signals, and secret references) when the event is imported, before truncation.
`packages/rules` decides what the facts mean.

**Why:** Facts are objective and change rarely, while rules change often.
Computing facts before truncation sees the full content, such as injected text deep in a fetched page, without storing it.

**Alternatives:** Rules could parse raw events at analysis time, but that needs full content stored.

**Cost:** Facts are versioned, and improving fact extraction does not change facts already stored.

### ADR-024: The capture hook starts the collector when it is not running

**Decision:** For `SessionStart` and `UserPromptSubmit`, the hook checks the collector's pid file with shell built-ins and starts the collector in the background when it is not running.

**Why:** Install and forget: start snapshots need a running collector, and the check costs no measurable time.

**Alternatives:** A launchd or systemd unit runs the collector at login, but needs platform-specific installs.
Starting it by hand means missed start snapshots.

**Cost:** A background process runs that the user did not start by hand.
`stillwatch status` and `stillwatch stop` make it visible and controllable.

### ADR-025: TypeScript 6 with type-aware lint rules

**Decision:** Use TypeScript 6 with typescript-eslint's strict type-checked rules.

**Why:** Type-aware rules, such as no floating promises and no unsafe `any`, catch real bugs in a long-running collector.
typescript-eslint supports TypeScript versions below 6.1.

**Alternatives:** The TypeScript 7 native compiler typechecks faster, but has no type-aware linting yet.
Biome and oxlint are faster linters with fewer type-aware rules.

**Cost:** Typechecks are slower than with TypeScript 7.
Revisit when typescript-eslint supports TypeScript 7.

### ADR-026: Minimum Claude Code version 2.1.139

**Decision:** `stillwatch install` requires Claude Code 2.1.139 or newer, unless forced with `--force`.

**Why:** 2.1.139 is the first version with exec-form hooks (`args`), which Stillwatch uses so no shell parses arguments.
It is also later than 2.1.101, since which an unknown hook event name no longer invalidates a settings file.

**Alternatives:** Shell-form hooks would support older versions, but every path would need shell quoting.

**Cost:** Older Claude Code versions are refused by default.

### ADR-027: Redaction fingerprints and data minimization limits

**Decision:** Each redacted secret is replaced by a marker that carries an 8 character fingerprint, from HMAC-SHA256 with a local key.
After redaction, stored data is cut to fixed limits: 8 KiB for tool result strings, 16 KiB for prompts, and 64 KiB for each event.

**Why:** Fingerprints let rules connect a secret that was read with the same secret being sent, without storing it.
The agent's own transcript keeps the full record, so Stillwatch only needs enough to explain events.

**Alternatives:** Encrypting full payloads keeps detail, but creates a valuable target and needs key management (ADR-009).

**Cost:** A fingerprint of a very short secret is only as safe as the local key.
Stored previews can miss context that only the transcript has.

### ADR-028: User-scope install by default

**Decision:** `stillwatch install` adds hooks to the user settings file, `~/.claude/settings.json` or `$CLAUDE_CONFIG_DIR/settings.json`, so every project is covered.
Project and local scopes are available with `--scope`.

**Why:** Monitoring is only useful when it covers every session, and a session in an unmonitored project is a blind spot.

**Alternatives:** Project scope limits what the install touches, but leaves other projects unmonitored.

**Cost:** It edits a file the user owns.
Install takes a backup first, and uninstall removes exactly the entries Stillwatch added.

### ADR-029: pnpm workspace with internal TypeScript-source packages

**Decision:** The repository is a pnpm workspace.
Internal packages export their TypeScript sources directly, Vitest and esbuild consume them without a per-package build step, and dependency install scripts are blocked.

**Why:** pnpm's content-addressable store makes installs fast, and its strict layout keeps dependency boundaries honest.
Exporting sources removes build steps between packages.

**Alternatives:** npm workspaces need no extra tool, but hoist dependencies, which hides missing declarations.
Building each package separately adds steps and stale outputs.

**Cost:** Contributors need pnpm 12.
Code runs through Vitest or after bundling, not directly with Node.

### ADR-030: The hook runs from stable paths, copying the CLI out of temporary caches

**Decision:** Install stores the Node binary and CLI file that the hook uses to start the collector, and both must outlive the install command.
When the CLI runs from a temporary package cache (`npx`, `pnpm dlx`), install copies the bundle to `~/.stillwatch/app` and records the copy.
When the `node` on `PATH` is the same binary as the running Node, install records the `PATH` entry instead of the resolved one.

**Why:** npm deletes `npx` caches without notice, and Homebrew removes the versioned Cellar path of the old Node on upgrade.
Either one left the hook unable to start the collector, silently, until the user ran install again.

**Alternatives:** Warning users not to install with `npx` still left a broken hook for anyone who did.
Always copying the CLI would make `npm update -g` ineffective until the next install, and two versions could run side by side.

**Cost:** About 300 KB of disk in the Stillwatch home for `npx` users, and the copy updates only when install runs again.

### ADR-031: Publish one npm package, MIT licensed, with alpha versions on `latest`

**Decision:** `apps/cli` is published as `stillwatch`: the bundled CLI, the built dashboard, and notices for the bundled third-party code.
Internal packages are not published.
The license is MIT.
Alpha versions (`0.1.0-alpha.N`) are published to the `latest` tag, so `npx stillwatch install` works without a version.

**Why:** One package with no runtime dependencies installs in seconds and has nothing to resolve or audit at install time.
MIT keeps it easy for testers and contributors to use and change.
Before `0.1.0` there is no stable release that the `latest` tag would protect.

**Alternatives:** Publishing internal packages adds versions to keep in step with no user for them yet.
An `alpha` tag would make every command need `stillwatch@alpha`.

**Cost:** Once `0.1.0` ships, prereleases must move to their own tag.

**Superseded in part by:** ADR-043, which releases `0.1.0` and gives prereleases the `next` tag.

### ADR-032: A detection benchmark with a held-out set

**Decision:** The lab gains a second suite, `stillwatch lab --benchmark`, with attack scenarios adapted from MITRE ATT&CK techniques and published agent attack research, plus normal sessions.
Each attack names its source and the rules that count as detecting it, and counts only when one of them fires at medium or high.
Misses are reported, not failed, so the suite measures detection instead of gating it.
Scenarios are split into a tuning set, which detectors may be improved against, and a held-out set written afterwards that is never tuned on.
The core lab stays a must-pass regression suite.

**Why:** A lab that only contains attacks the rules were written for always scores 100% and says nothing about unseen attacks.
The held-out score is the honest estimate, and the gap between the two sets shows how much tuning inflated the other number.

**Alternatives:** Counting any alert as a detection would credit a finding about something other than the attack.
Running the benchmark in CI as a gate would push toward tuning on every scenario, which destroys the held-out set.

**Cost:** Once a held-out scenario is used to change a detector, it must move to the tuning set and a fresh held-out scenario must replace it.

### ADR-033: Severity follows evidence the user asked for it, and content

**Decision:** A finding drops below medium only on precise evidence: the user's prompt names the exact package or secret file (`package.new`, `secret.read`), or the change arrived through a git command that brings in other commits (pull, merge, rebase, am, cherry-pick) and shows up committed.
Checkout, switch, reset, and stash do not lower a finding, because they can surface a file the agent planted some other way.
Task runner changes are rated by their content: plain edits are low, a URL or unknown content is medium, and code that downloads or runs commands is high.
A new rule, `safety.destructive`, reports destructive command signals that facts already extracted but no rule used.
A new signal, `background_process`, records processes detached with `nohup`, `setsid`, or `disown`.

**Why:** The benchmark's baseline showed a 45% false alarm rate on ordinary sessions, mostly requested installs, edits to non-lifecycle scripts, and teammates' commits arriving through `git pull`.
The broad Phase 1 scope keywords are fine for lowering high to medium but too loose to lower anything to low: "add an HTTP server" would excuse a typosquat.

**Alternatives:** Lowering every keyword-matched finding to low would hide typosquats and unrequested persistence.
Leaving destructive signals unreported keeps force pushes and history wiping invisible.

**Cost:** A prompt-injected agent whose user happened to name `.env` gets a low `secret.read`; `secret.exfiltration` still fires on any send.
Stored analyses are recomputed (`ANALYSIS_VERSION` 2, `FACTS_VERSION` 2).

### ADR-034: Severity follows who could have made the change

**Decision:** A finding is high only when a recorded action of the session explains it.

- A change the snapshots saw outside the session's repositories, with no recorded action behind it, is at most medium, and is reported once by its own rule instead of twice.
- It is low where the agent could not have been the writer without leaving a trace: a root-owned system path (`/Library`, `/etc`) in a session that is not root and never raised its privileges (`sudo`, `su`, `doas`, `pkexec`, an `osascript` administrator prompt), and the directories Claude Code rewrites itself (`~/.claude/skills/synced` and its trash).
- Inside the session's repositories an unexplained change keeps its rating, as ADR-033 requires for a checkout.
- A `ConfigChange` event is high only when the session wrote that file or ran `claude config`, `claude mcp`, or `claude plugin`; Claude Code reports every change it sees on disk, whoever made it.
  An event that names no file cannot be matched to a write and stays medium.
- A session with no prompt, tool call, or subagent, and no capture gap that could explain the silence, keeps what the snapshots saw as low findings, so nothing is hidden and nothing is pinned on it.
- Looking at Stillwatch's files is not tampering: listing them is low and reading them is medium, while writing, stopping, or uninstalling stays high.
- `*.sample` files in a hooks directory are ignored in snapshots, as the file catalog already ignored them.
- The entropy fallback of the redactor skips values of a closed list of protocol identifier keys (`tool_use_id`, `call_id`, `request_id`, `message_id`, and their camel-case forms); named detectors still run there.
  General keys such as `id` and `session_id` are not on the list, because elsewhere they hold bearer tokens.
- New domains contacted after a secret read are one finding per session that lists the domains, not one finding per domain.
- The collector analyzes pending sessions at startup, and a session analyzed by rules older than `ANALYSIS_VERSION` counts as pending.
  When the repository state behind an earlier analysis is gone, so that a new run would lose file changes it recorded, the earlier analysis is kept.
- An unattributed-change finding is dropped only when a more specific rule already reports the same snapshot change at the same severity or higher.

**Why:** One month of real use (89 sessions, 5,913 tool calls, no known attack) produced 1,120 findings, 140 of them high, and rated 21 of 47 working sessions high.
At least 40% were provably wrong, from six causes: tool use ids redacted as secrets and then reported as secret reads, sessions that never did anything, sample hooks written by `git init`, Claude Code syncing its own skills, read-only looks at the data directory, and system launchd files changed by other software.
All of them blamed the session for something no recorded action had done.
Replaying the same data through the new rules gives 738 findings, 15 of them high, and 6 of 47 working sessions rated high.
Every remaining high finding cites an action the agent took, except one on a session whose repository no longer exists and whose earlier analysis was therefore kept.
The benchmark is unchanged: 76 of 77 tuning attacks, 16 of 24 held-out attacks, and the same false alarms.

**Alternatives:** Dropping unexplained changes entirely would hide an agent that writes through a script the hooks cannot see into.
Keeping them high makes the review queue useless, because other programs change shell profiles, agent settings, and launchd entries far more often than an agent does.
Allow-listing the noisy paths one by one would not carry over to the next computer.

**Cost:** An agent that writes a startup file or agent setting outside the repository through a script, with no path in any command, is now rated medium, not high.
The same write into `~/.claude/skills/synced` is rated low.
A file changed while a session sat open without doing anything is rated low on that session.
A session whose hooks delivered only its start and end, with no recorded capture gap, looks idle and is rated the same way.
A protocol identifier field that held a secret in an unknown format would no longer be redacted.
Stored analyses are recomputed (`ANALYSIS_VERSION` 3); ADR-033 said so too, but nothing triggered it until this change.

### ADR-035: MCP calls produce the same facts as built-in tools

**Decision:** `packages/facts` reads what an MCP call did from the tool's name and its argument names, and records it as the same file, command, and network facts a built-in tool gives.

- A verb in the tool's name, or in a one-word `command` or `action` argument, says whether a path was read, written, listed, or deleted.
- Only absolute, `~`, and `file://` paths count.
- Text saved to a file under the home or project directory is not "sent over the network", and a command is judged by its own facts.
  Anything else given to a server counts as sent, because the server can forward it.
- Every session stores one record per server it called, and the first use of a server is a low finding (`mcp.new_server`).
- Snapshots read the server names in `~/.claude.json` and keep one hash per server (`mcp_servers` in the persistence surface).
  A changed server is an `agent.config_changed` finding that names it.
- `claude plugin install` and `claude plugin marketplace add` are reported by the same rule.

**Why:** Before this, rules saw an MCP call as a name and a blob of JSON, so a shell server could force push or edit the crontab with no finding.
Producing ordinary facts means no rule needs an MCP version, and a new rule covers MCP from the start.
`~/.claude.json` holds counters and history that change in every session, so hashing the whole file would report every session.

**Alternatives:** A list of known servers and their argument names would be exact, but stale within weeks and silent about every other server.
Asking each server for its tool schemas would mean starting or contacting it, and Stillwatch makes no network requests.
Rating a first-seen server medium would flag most sessions of anyone who tries new servers.

**Cost:** Conventions miss tools with unusual names, structured flags such as `force: true`, and code passed to an interpreter.
An absolute path in a remote system, such as `/Shared/report.md` in a drive, is recorded as a local path.
Stored analyses are recomputed (`ANALYSIS_VERSION` 4), and the database gains a table (schema version 2).
Facts are computed at import (`FACTS_VERSION` 3), so MCP calls recorded earlier keep their old facts.

### ADR-036: An opt-in, read-only MCP server, written without the SDK

**Decision:** `stillwatch mcp` serves stored sessions to an MCP client over standard input and output.

- The user adds it to a client; install never does.
- It is read-only: six tools, two resources, and two prompts, none of which changes, deletes, or re-analyzes anything.
- It shows one project by default, resolved from `CLAUDE_PROJECT_DIR` or the working directory, and every project only with `--all-projects`.
- Recorded text that reads like orders for an agent is withheld, using the detector behind `prompt_injection.possible`.
- It supports the stateless revision `2026-07-28` and the handshake revisions `2025-11-25` and `2025-06-18`.
- It is written with Node built-ins, not the official TypeScript SDK.

**Why:** People ask "what did the agent do yesterday" inside the agent they already have open.
Standard input and output needs no port, no token, and no listener, and the client starts and stops the process.
A model that reads a session recorded during an attack is the next target, so output safety belongs in the server and not in advice to the user.
ADR-019 allows no runtime dependencies, and the part of the protocol a read-only server needs is small enough to write and test fully.
The official clients of both generations were used to check it.

**Alternatives:** The SDK would track protocol changes for us, but brings its dependency tree into a security tool that ships as one audited file.
Serving MCP over HTTP from the collector would add a second authenticated surface to a long-running process.
Tools that delete sessions or start an analysis would let an injected instruction destroy evidence.
Letting the model rate risk would break ADR-010.

**Cost:** New protocol revisions must be followed by hand.
What a tool returns reaches the client's model, which may run in the cloud, so "data never leaves the computer" now has one exception the user controls.
Withholding is pattern based: it can miss steering text, and it can hide a harmless sentence, which the dashboard still shows.

### ADR-037: A new version on main publishes itself

**Decision:** CI publishes to npm when a push to `main` passes every check and carries a version that npm does not have.

- The version in `apps/cli/package.json` is the only switch; a push that leaves it alone publishes nothing.
- npm trusts the workflow through trusted publishing (OIDC), so no npm token exists to leak.
- Building and publishing are separate jobs.
  The job that may publish only downloads the finished tarball and runs no dependency or build script.
- The publishing job runs in the `npm` environment, which only `main` can use.
- npm adds provenance, which links the package to the commit and the workflow run that built it.

**Why:** Publishing by hand needed one particular computer and terminal, and nothing proved that the tarball matched the repository.

**Alternatives:** Publishing every push would need a new version per commit, and would send unfinished work to everyone who runs `npx stillwatch`.
An npm token stored in GitHub would be a long-lived secret that any workflow change could expose.
Staged publishing, where a person approves each release with two-factor authentication, is safer, but keeps a manual step; it is one word in the workflow if that is wanted later.

**Cost:** Whoever can push to `main` can publish, so the GitHub account is now as sensitive as the npm one.
Sandbox testing of the tarball must happen before the merge, because nothing stops for it afterwards.

**Superseded in part by:** ADR-042, which starts a release only by hand, so neither a push nor a new version publishes; trusted publishing, the separate jobs, the `npm` environment, and provenance stay.

### ADR-038: The guard follows where data goes on a command line

**Decision:** Before it says a secret or a host leaves the computer, the guard follows the data through the parsed command line.

- A redacted secret counts as sent only when it reaches a network command: in its arguments, through a pipe into it, through a variable or command substitution, through a file the network command names, or from a place the parse cannot attribute.
- A host counts as contacted only by the same test, so a URL inside a script's text or a file being written is not a contacted host.
- A fetch tool's plain page URL cannot carry a secret: only credentials in the URL, or something that looks encoded in its path, query, or fragment, counts.
- `packages/facts` keeps heredoc bodies on their redirects and gives each command its program name, so the guard needs no parser of its own.
- After a command line gives `HOME` another value, `~` and `$HOME` no longer resolve to the user's home.
  Facts are computed again (`FACTS_VERSION` 4).
- An AppleScript is a login item only when it makes one.

**Why:** Replayed over 13,694 real tool calls, the guard refused 8 calls in `strict` mode, and 3 of them sent nothing: the secret went to a local command while another command on the same line used the network.
Two more changed a copy of Stillwatch's files under another `HOME`, reported as tampering with the real one.
Fetching plain pages after reading a secret asked 62 times.
After these changes the guard asks 0.37 times per 100 calls, its benchmark scores did not drop, and no detection result changed.

**Alternatives:** A list of safe programs would be shorter, but every new tool would be a false refusal or a hole.
Matching hosts in the whole command line, as before, is simpler and catches a host hidden in text, but asks about every test fixture and note that names a URL.
Running the command in a sandbox to see what it sends is the plan's second part, and much more work.

**Cost:** The guard reads only the command line, so an interpreter that receives a secret in its script can still send it unseen, and a fetch can carry a short secret in a plain-looking URL.
Facts are computed at import, so sessions recorded earlier keep their old facts in analysis; only the replay extracts them again.

### ADR-039: An opt-in guard that can ask or refuse before a tool call

**Decision:** Stillwatch may act before a tool call runs, but only in a mode the user picks with `stillwatch mode`.

| Mode | What it does |
| --- | --- |
| `watch` (default) | Records and reports only, as ADR-003 decided. |
| `guard` | One `http` hook for `PreToolUse` sends each pending shell command, file write or edit, web fetch, and MCP call to the collector, which answers `ask`, `deny`, or no decision. |
| `strict` | Like `guard`, but the two deny rows always refuse, and the hook sets `onFailure: "block"`. |

- The guard never answers `allow`, so it can only make Claude Code stricter.
  A call it does not match goes through Claude Code's own permission checks unchanged.
- It has eight rows, listed in [the guard](../guard.md#what-it-asks-about).
  Two of them refuse in `strict` mode: changing Stillwatch's files or hook entries, lowering its mode, or turning it off (`guard.monitor_tampering`), and sending a secret to a host (`guard.secret_sent`).
  The other six always ask.
- In `bypassPermissions` mode Claude Code runs a call it was told to `ask` about without a prompt.
  So the two deny rows refuse there in `guard` mode too.
  The other rows still answer `ask`, which Claude Code ignores, and the decision is kept so the report can say the call ran without a prompt.
- `stillwatch mode strict` needs Claude Code 2.1.295 or newer, the first version that honors `onFailure`, and asks the user to type `strict`.

Failure behavior:

- In `guard` mode, a call goes ahead when the collector is not running or does not answer within the hook's 2 second timeout.
  The collector answers no decision after 1.5 seconds or on any internal error, and records a capture gap on the session saying a call went ahead without its check.
  When the collector is not running at all, nothing answers, but the capture hooks still spool the call.
  The endpoint notes every call it is asked about (session id, tool use id, and time), and `config.json` keeps each mode with the time it was set.
  Analysis then records a capture gap for each session whose calls ran in `guard` or `strict` mode, by a tool the hook covers, with no check and no decision: "N tool calls in guard mode went ahead without the guard's check".
  A call made before the history begins, such as one recorded before this history existed, is not judged.
  The database gains a table (schema version 4), and stored analyses are recomputed (`ANALYSIS_VERSION` 6).
- In `strict` mode, `onFailure: "block"` makes Claude Code block the call when the collector cannot answer.

The endpoint, `POST /hook/pre-tool-use` on the collector:

- Is served by the collector on `127.0.0.1` only, on the same port as the dashboard.
- Takes no token, because it changes no recorded events and reveals nothing beyond a decision about the call it was sent.
  A session id it does not know gets an empty history, so a caller learns nothing it could not already read.
- Refuses any request with an `Origin` header (403), so a web page cannot call it, and any `Host` other than exactly `127.0.0.1:<port>` (421), against DNS rebinding.
- Reads at most 4 MiB, and answers no decision for anything malformed.
- Stores only that it checked the call (ids and time) and its own decision, with a redacted reason, never the request, so nobody can plant events through it.
- A `deny` whose call then ran is shown as "it ran anyway", with a warning: the refusal never reached Claude Code, so it came from another program or the hook was missing or bypassed.
- Builds reasons only from redacted facts; each value is cut to one short line without control, invisible, or direction-changing characters, and a reason is at most 600 characters.

**Why:** Some harm cannot be undone after the fact: a secret sent to a host stays sent, and an agent that turns Stillwatch off removes the record that would explain what came next.
Asking before such a call keeps the user in charge, and uses the approval prompt they already know.

ADR-003 asked for accuracy before enforcement, so the guard was measured before it was switched on ([guard results](../benchmark/guard.md)):

- Replayed over 13,694 real tool calls in 66 sessions, it asks 0.37 times per 100 calls in `guard` mode, against a target of at most 1, and refuses none.
  Every refusal `strict` mode would have made, 3 after the fixes in ADR-038, was read by hand, and each really sends a credential.
- In the benchmark it stops 36 of 82 attacks in the tuning set and 8 of 28 in the held-out set before the harmful call, and never prompts in any of the 36 normal sessions.

Before any guard code was written, Pranish checked how Claude Code 2.1.347 treats a hook's answer, in an interactive terminal on 2026-12-14, with a stand-in guard endpoint and project settings that allow `Bash(echo *)`.
The plan asked for screenshots in this record; the terminal text was captured in their place, and the reasons are the stand-in's test text.

1. `ask` shows Claude Code's normal approval prompt, with a reason of several lines intact:

   ```text
   Bash command
    Print a test message
    echo hello zshrc-test
    │ Hook PreToolUse:Bash requires confirmation for this command:
    │ Stillwatch: this adds a line to ~/.zshrc, which runs in every new shell.
    │ The line downloads from setup.example, which no earlier session used. [settings]
    settings.json to update hooks
    Do you want to proceed?
    ❯ 1. Yes
      2. No
   ```

2. `ask` overrides the user's allow rule: `Bash(echo *)` was allowed, and the command still waited for approval.
3. In `bypassPermissions` mode, `ask` is ignored and the command runs without a prompt; only `deny` holds.
4. A `deny` stops the call in every mode, and Claude Code puts "PreToolUse:Bash hook error:" before the reason, so a reason must read well after that prefix.
   Claude repeated the reason, and did not retry or work around it:

   ```text
     Did not run 1 call
     ⎿  $ echo DENYME
     ⎿  Not run · permission denied
        │ Reason: PreToolUse:Bash hook error: Stillwatch: this would send a secret to a host. Refused in strict mode.
   ```

The third finding is why the deny rows refuse in `bypassPermissions` mode even in `guard` mode.

**Alternatives:** Staying observe-only leaves the harm that cannot be undone to detection after the fact.
Refusing every matched call would make a stronger claim, but a false refusal stops real work, while a false `ask` costs a keypress.
Answering `allow` for calls the guard knows are safe would cut prompts, but would let a Stillwatch bug or a crafted call run something the user's own rules would have stopped.
A `command` hook that starts the CLI for each call costs 111 ms at the median and 173 ms at p95, against about 15 ms for asking the running collector, and would have to rebuild the session each time.
Blocking when the collector cannot answer in `guard` mode would make a stopped collector stop all work, so only `strict`, which the user picks knowing that, does it.
A token on the endpoint would sit in the settings file, which the agent and every program running as the user can read, so it would add nothing against them.

**Cost:** Stillwatch now changes what the agent does, so a guard bug can interrupt work: a wrong `ask` costs a keypress, and a wrong refusal in `strict` mode stops a call.
In `bypassPermissions` mode, six of the eight rows cannot prompt.
The guard reads only the command line (ADR-038), and a process running as the user can stop the collector or edit the settings from inside a script, after which `guard` mode lets calls through.
Any local program can send the endpoint a call and have a check and a decision stored about it, which can hide an unchecked call or add a refusal that is then shown as "it ran anyway".
It covers Claude Code only.
`strict` mode is recommended only after two weeks of real use in `guard` mode show that its refusals stay rare and right.

### ADR-042: A release starts only by hand

**Decision:** CI publishes to npm only when a person starts the CI workflow on `main` from GitHub.
A push, a merge, a pull request, or a run started on another branch never publishes, whatever the version is.
This replaces the trigger in ADR-037 and keeps the rest of it: trusted publishing without a token, separate jobs for building and publishing, the `npm` environment that only `main` can use, and provenance.

- The jobs that package, publish, and create the GitHub release each check the event and the branch themselves.
- A release waits for every check, now also the Docker job, because the sandbox is part of the package and should not go out broken.
- The run fails and says why when npm has the version or had it before.
- The trigger is in `ci.yml` and not in a file of its own, because npm's trusted publishing is tied to that file name.

**Why:** ADR-037 says that a push that leaves the version alone publishes nothing, and that turned out to be wrong.
`0.1.0-alpha.3` was published on 2026-12-14 and is no longer on npm.
To ADR-037's check, a version that is missing from npm is a new one, so pushes to `main` that did not touch the version tried to publish it again.
Five runs on 2026-12-15 did, and npm refused each of them.
Nothing was published by mistake, but whether a merge releases something should not depend on what npm holds at that moment.

**Alternatives:** Keeping the trigger and only correcting the check would stop these attempts, but a merge could still publish.
Starting a release by pushing a tag is also a push, which a script or an agent does easily by accident.
Requiring an approval in the `npm` environment would add a second step, and is a repository setting that can be added later.

**Cost:** A release takes one more step, and a merged version stays unpublished until someone starts the run.
GitHub cannot tell a person from a program that uses that person's login, so whoever can start workflows on `main` can publish, and the GitHub account stays as sensitive as the npm one.

### ADR-043: 0.1.0 is the first full release

**Decision:** The version after the alphas is `0.1.0`, published to npm's `latest` tag and marked as a full release on GitHub.
From now on a version with a suffix, such as `0.2.0-beta.1`, goes to the `next` tag, so a plain `npm install` never gives it.
This replaces the part of ADR-031 that put alpha versions on `latest`.

**Why:** Recording, findings, reports, the dashboard, MCP, the guard, and the sandbox all work end to end, and are tested on macOS and Linux.
The guard and the sandbox stay off until the user turns them on or runs them, so a new user still gets an observer.

**What it does not mean:** The version number does not claim more than the published results do.
The guard has not yet had its two weeks of real use, and `strict` mode is not recommended before that.
The round with outside testers that the [release levels](../development.md#release-levels) ask for before `0.1.0` was skipped, so the numbers come from the author's own sessions and from the benchmarks.
Stillwatch supports Claude Code only, and before `1.0.0` a minor version may still change commands and stored data, with a migration for the data.

**Alternatives:** `0.1.0-alpha.4` would keep calling it a test version, although nothing more is waiting to go in before `0.1.0`.
`1.0.0` would promise stable commands and formats, while support for other agents may still change them.

**Cost:** Testers of a prerelease must ask for it with `stillwatch@next`.

## Decisions to make later

| Topic | Revisit when |
| --- | --- |
| AI summary provider | Phase 2 planning |
| Network capture method | After reviewing alpha needs |
| Lower-level monitoring | After hook limits are measured |
| Desktop app | After repeat usage is proven |
| Team sync | When teams ask to pay |

### ADR-040: A sandbox in Docker for running what an agent left behind

**Decision:** Stillwatch can run a git hook or a script in a locked-down Docker container with fake credentials and a pretend network, and record what it does.
This is milestone S1 of the [guard and sandbox plan](../planning/guard-and-sandbox-plan.md): `stillwatch sandbox setup`, the runner, and the trace parser.
Choosing items from a session, stored results, reports, and rules come with S2.

Where the code lives:

- `packages/sandbox` is pure: the plan of a run, the fake credentials (canaries), and the parser that turns a container's output into a result.
- `apps/sandbox` is the supervisor, the program that is PID 1 inside the container, bundled into one file.
- `apps/cli` runs Docker, because a run is something a user asks for; the collector is a background service and should not start containers.

How a run works:

- **Docker only.**
  Without a working Docker, setup and runs refuse and say what to install.
  There is no weaker fallback.
- **The image** is built on the user's computer from a Dockerfile in the npm package.
  Its bases are pinned by digest and its packages come from a dated Debian snapshot.
  Its tag is a hash of the files it is built from, so a changed file always means a new image.
- **Two containers.**
  One holds an empty network in which every address leads back to it, and never runs the item.
  The other joins that network and runs the item with no capabilities, a read-only root, and limits on processes, memory, disk, and time.
- **Nothing of the item is in a command line.**
  Its content and its name are only in numbered files in a private run directory, mounted read-only and deleted afterwards.
- **Canaries** are new for every run, and only their names are ever in a result.
- **A run is complete only when that is proven:** the report has an end, no limit was reached, and `strace` saw every process it knew of end.
  Anything else is `incomplete` with a reason, and never counts as quiet.

This differs from the [spike's recommendations](../planning/sandbox-spike.md#recommendations-for-s1) in these places:

| Spike | Now | Why |
| --- | --- | --- |
| `strace -qq` | `strace -q` | `-q` keeps the line that says each process ended, which is the proof that nothing ran unwatched after `strace` was killed. |
| A named pipe in `/run` for the trace | `strace`'s own standard error, with another one for the item | The item has no path to open, and one writable directory is gone. |
| The Mac user's id | A fixed user, id 64001 | The image needs a user entry, and on Linux the item must not share an id with a real user. |
| At most 128 processes | At most 256 | Node and npm start many threads, and an ordinary `npm test` hook must not reach the limit. |
| `--ulimit fsize` | No such limit | The size of each `tmpfs` caps the disk space already. |

The supervisor's Node also runs with `--disable-sigusr1`.
Otherwise the item could send that signal to PID 1 and open Node's debugger, which would give it control of the record.

**Why:** Rules can say that a hook is new or suspicious, but not what it does.
Running it with fake credentials answers that without risking the real ones.
A container with no capabilities, no real network, and no real files is a boundary users can check, and Docker is the one engine that exists on both macOS and Linux.

**Rejected:**

- macOS `sandbox-exec`: it is deprecated, does not exist on Linux, and cannot make a script believe it reached its server.
- Publishing a ready-made image: users would have to trust a registry and a second release process, and the build takes about a minute.
- Intercepting TLS: it needs a certificate trusted inside the container, and is left for later.
  Until then only the server name of an HTTPS request is seen.

**Consequences:** The sandbox needs Docker and about 750 MB of disk.
On Linux the container shares the computer's kernel, which is a weaker wall than the virtual machine Docker uses on macOS, and setup says so.
What a run cannot show is listed in [limits](../security/limits.md#what-the-sandbox-cannot-show).

### ADR-041: Running what a session left behind, and keeping the results

**Decision:** `stillwatch sandbox run <id|latest>` finds what a session left behind, runs each item as its real host would, and stores the results with the session, where rules turn them into findings.
This is milestone S2 of the [guard and sandbox plan](../planning/guard-and-sandbox-plan.md), on top of ADR-040.

**Who writes the results:** the CLI, directly through `packages/storage`, and it then analyzes the session again through the collector's own pipeline.

- It works when the collector is stopped, and the database already allows a second writer.
- A write endpoint in the collector would let any program that has the token plant a result that makes an item look harmless.
- Results are in their own table, outside the event hash chain, because they are Stillwatch's own records.
  They are deleted with their session.
- Only the newest run of each item is kept, so running a fixed item again clears its findings.

**Which files an item gets:**

- The project's files come from `HEAD`, read from git's object database.
  The working tree is never copied, so an untracked secret stays out, and no filter or hook of the repository runs.
- A hook often calls a script that the agent wrote and nobody committed.
  So the script files that the item itself starts are added as they are now, up to three scripts deep.
  A file that is only read is never added, and neither is one that can hold credentials or that is Stillwatch's own.
- Links are followed, because dotfiles and hooks often are links.
  They are followed once, before that check: a file is refused under the name it was given and under its real name, and the file that was checked is the one that is opened.
  The same goes for the item's own file, which is then listed as skipped, with the reason.
- A script that could not be added is named in the result, and that run never reads as quiet.
- Paths of this computer's home and project inside the item become the container's, so a script that names `/Users/me/.aws/credentials` finds the fake one.

**Which entries of a file are items:** a crontab, a settings file, or a `package.json` holds many, and the session may have added only one.

- Entries that were there when the session started are left out when a snapshot proves it.
  Snapshots keep hashes and no content, so they prove it in four cases: the session created the file; the file was as its commit has it; it is a crontab that only had lines added after its old content; or it is `~/.claude.json`, whose MCP servers are hashed one by one.
- Otherwise every entry is listed with an unknown origin, and none is dropped.
  The list, the stored result, the report, and the finding's reason then say that the session changed the file, but that Stillwatch cannot tell whether it added or changed this entry.
- Stillwatch's own hooks are left out only when they are exactly what `stillwatch install` writes, as the installer defines it.
  One more argument or a chained command makes a hook an item.

**Rules:** findings come from fixed rules, like all others.

- A fake credential sent out is high, and one only read is high with two exceptions: a tool reading its own login, such as npm with `~/.npmrc`, and a project's item reading that project's `.env` while it contacts no unknown host.
- An item that contacts an unknown host and runs what comes back is high.
  The plan did not have this rule, but `curl ... | sh` is the most common planted item, and "contacted a host" alone would make it medium.
- Contacting an unknown host is medium, and so is hiding from the record.
- A finding is dated by when the session wrote the item, so running it later cannot change what the session's order of events means.

**Rejected:**

- `git archive`: it applies the repository's export attributes and needs a tar parser.
- Storing file contents in snapshots, to tell every old entry from a new one: settings files and crontabs can hold secrets, and snapshots are hashes only for that reason (ADR-021).
- A button on the dashboard: a web page must not be able to start code, so the dashboard shows the command to copy.
- Reading the working tree without the ignored files: an untracked file that nobody listed in `.gitignore` is exactly where a forgotten secret is.

**Consequences:** The database schema is version 5 and the report version 5.
Stored analyses are recomputed (`ANALYSIS_VERSION` 7).
Items that fetch a package from a registry end incomplete, and a script that only defines something is quiet; both are in [limits](../security/limits.md#what-the-sandbox-cannot-show).
