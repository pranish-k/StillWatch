# Stillwatch threat model

This is the first threat model for Stillwatch (task S0-07).
It covers Phase 1: one user, one computer running macOS or Linux, Claude Code only.
Stillwatch observes by default; the opt-in guard can ask or refuse before a tool call ([ADR-039](../decisions/README.md#adr-039-an-opt-in-guard-that-can-ask-or-refuse-before-a-tool-call)).
Revisit it at every stage gate and whenever a decision record changes the design.

## Scope

Stillwatch records agent activity, so it holds sensitive data and sits next to an agent that may be manipulated.
This model asks two questions: how could Stillwatch leak or corrupt what it holds, and how could it be used against the user?
The guard adds a third: how could its answers be planted, silenced, or turned against the user?
The sandbox adds a fourth: how could an item it runs get out, or make itself look harmless?
It does not try to defend the computer against someone who already controls the user's account.

## Assets

| Asset | Where | Why it matters |
| --- | --- | --- |
| Raw spool payloads | `~/.stillwatch/spool/` | Unredacted prompts, tool inputs, and tool output, possibly with secrets, until they are imported |
| Event database | `~/.stillwatch/stillwatch.db` | Redacted history of agent activity: prompts, commands, file paths, and findings |
| Config secrets | `~/.stillwatch/config.json` | The auth secret signs login links and tokens; the fingerprint key protects redaction fingerprints |
| Claude Code hook settings | `~/.claude/settings.json` and project settings | They decide whether capture happens at all |
| Dashboard token | Browser `localStorage` for `http://127.0.0.1:<port>` | It grants read and delete access to the local API |
| Settings backups | `~/.stillwatch/backups/` | Verbatim copies of settings files, which can hold environment values |
| Integrity of evidence | The per-session event hash chain | Users rely on the record being what happened |
| Guard endpoint | `POST /hook/pre-tool-use` on `127.0.0.1:<port>` | Its answers decide whether Claude Code asks first or refuses a call |
| Mode setting | `mode` in `~/.stillwatch/config.json` | It decides whether the guard answers at all, and whether it refuses |
| Guard hook entry | The `PreToolUse` `http` entry in the settings file that holds the capture hooks | Without it Claude Code never asks the guard; in `strict` mode it carries `onFailure: "block"` |
| Guard checks, decisions, and session modes | The `guard_checks`, `guard_decisions`, and `session_modes` tables | Reports rely on them to say what the guard did, which calls it never checked, and in which mode a session ran |
| Mode history | `modeHistory` in `~/.stillwatch/config.json` | Analysis reads it to know the mode in force when a call was made |
| Sandbox run directory | `~/.stillwatch/sandbox/run-<id>/` | It holds the item and fake credentials during a run; a change to it would change what is tested |

## Actors

| Actor | Capability |
| --- | --- |
| Prompt injection in repository or web content | Text the agent reads, such as a README, a web page, or a tool result, that tries to steer the agent or Stillwatch |
| A misbehaving agent running as the user | Everything the user can do: edit files, settings, and Stillwatch's own data, run any program |
| An item run in the sandbox | Any code, as an ordinary user without capabilities in a container whose files and network are all fake |
| Malicious local web pages | JavaScript in the user's browser that tries to reach the local API through DNS rebinding or cross-site requests |
| An MCP server the agent uses | Runs as the user, sees what it is given, and returns text straight into the agent's context |
| Other local users | Read access to world-readable files, and network access to `127.0.0.1` |
| A malicious dependency | Code that runs at build or install time, or ships inside the package |
| Someone with access to the user's account | Full control of the computer; out of scope to defend against |

## Trust boundaries

1. **Agent to hook.** Claude Code passes each payload to `hook.sh` on stdin.
   The payload is untrusted, so the hook never parses it, never prints to stdout, and always exits 0 ([ADR-016](../decisions/README.md#adr-016-the-capture-hook-is-a-posix-shell-script-that-only-spools-raw-payloads)).
2. **Spool to collector.** Spool files and their names are untrusted.
   The adapter parses defensively, records above the size limit are rejected, and corrupt records become capture gaps.
3. **Collector to browser.** The local API serves only authenticated requests on `127.0.0.1`, and the dashboard renders session data as text ([ADR-022](../decisions/README.md#adr-022-login-link-and-bearer-token-for-the-dashboard-not-cookies)).
4. **Collector to git.** Snapshots run git inside repositories an agent may have tampered with, so every git call disables configuration that runs programs ([ADR-021](../decisions/README.md#adr-021-start-and-end-snapshots-instead-of-a-live-file-watcher)).
5. **Stillwatch to Claude Code settings.** Install and uninstall edit a file the user owns ([ADR-028](../decisions/README.md#adr-028-user-scope-install-by-default)).

6. **Database to MCP client.** `stillwatch mcp` hands recorded, untrusted text to a model the user chose ([ADR-036](../decisions/README.md#adr-036-an-opt-in-read-only-mcp-server-written-without-the-sdk)).
   The client's requests are untrusted too, because the model writing them may have been steered.
7. **Claude Code to the guard endpoint.** Each request is untrusted, and may not come from Claude Code at all, because any local program can reach `127.0.0.1`.
   The collector normalizes, redacts, and extracts facts from it exactly as at import, stores only that it checked the call and its own decision, and answers no decision to anything unexpected ([ADR-039](../decisions/README.md#adr-039-an-opt-in-guard-that-can-ask-or-refuse-before-a-tool-call)).
8. **Guard to the user and the agent.** A reason quotes paths, hosts, and commands from the session, which are untrusted.
   The user reads it in an approval prompt, and the agent reads it when a call is refused.
9. **Sandbox to Stillwatch.** Everything a container prints is untrusted, because the item controls every name and argument in the trace.
   The parser never throws on it, the result is redacted, and text is cleaned before it is displayed ([ADR-040](../decisions/README.md#adr-040-a-sandbox-in-docker-for-running-what-an-agent-left-behind)).

## Threats and mitigations

| ID | Threat | Mitigation | Reference |
| --- | --- | --- | --- |
| T1 | Stillwatch becomes a second copy of the secrets it sees | Redaction before storage, logs, and display; fingerprints instead of values; truncation only after redaction; raw spool files deleted after import; files 0600 and directories 0700 | ADR-009, ADR-027 |
| T2 | Prompt injection steers Stillwatch's judgment | Fixed rules decide risk, and no model takes part in the decision; injection-like text becomes a signal, not an instruction | ADR-010, ADR-023 |
| T3 | Script injection in the dashboard through file names, commands, or tool output | Text-only rendering, a lint rule against `dangerouslySetInnerHTML`, a strict Content Security Policy, and escaped Markdown export | ADR-022 |
| T4 | A web page reads the local API through DNS rebinding | Listen on `127.0.0.1` only; reject any `Host` other than `127.0.0.1:<port>` or `localhost:<port>`; require a bearer token | ADR-013, ADR-022 |
| T5 | Cross-site requests or cookie leakage across local ports | No cookies; the token lives in `localStorage`, scoped to origin and port; `Origin` checked on state-changing requests | ADR-022 |
| T6 | Command injection through session data | No shell anywhere: processes start with `execFile` or `spawn` and argument arrays; hooks run in exec form; the hook never interprets the payload | ADR-016 |
| T7 | Repository configuration runs code when Stillwatch runs git (fsmonitor, filters, textconv, external diff, signature checks) | Every git call disables configuration-driven program execution and ignores in-tree attributes for filters | ADR-021 |
| T8 | An agent disables capture by editing hook settings or Stillwatch's files | `ConfigChange` events, snapshots of agent configuration and Stillwatch's files, the `agent.config_changed` and `monitor.tampering` rules, and `stillwatch status` hook checks | Residual risk R2 |
| T9 | An agent rewrites recorded history | Per-session hash chain checked by `stillwatch verify` | ADR-014 |
| T10 | The hook breaks or slows the agent | The hook never writes to stdout, always exits 0, runs async for frequent events, and costs about 9 ms | ADR-016, ADR-020 |
| T11 | Huge or endless payloads exhaust disk or memory | Per-record size limit, truncation limits, and retention | ADR-027 |
| T12 | Crafted content makes redaction regular expressions run for a very long time | Linear-time patterns and a 1 MiB cap on each string before redaction | ADR-027 |
| T13 | Other local users read Stillwatch's data | Directories 0700 and files 0600; the API requires a token | Security invariants in [the architecture document](../architecture.md#security-invariants) |
| T14 | A malicious dependency | Zero runtime dependencies, blocked install scripts, a lockfile, and CI actions pinned to commit hashes | ADR-015, ADR-019, ADR-029 |
| T15 | Install damages the user's settings | Settings are parsed, never edited as text; invalid JSON is refused; a backup is taken; writes are atomic; uninstall removes exactly Stillwatch's entries | ADR-028 |
| T16 | False confidence from a quiet dashboard | Capture gaps appear in every report, the [limits document](limits.md) lists blind spots, and Stillwatch never claims full protection | Detailed spec principles |
| T17 | An injection recorded in one session steers the model that reads it later through the MCP server | Text that reads like orders for an agent is withheld; hidden characters are removed or made visible; results are labeled untrusted; the agent's own final message is left out; there is no tool that changes anything | ADR-036 |
| T18 | A steered model uses the MCP server to collect private data from other projects | The server is opt-in and shows one project by default; an id outside it answers like one that does not exist; secrets were redacted before storage | ADR-036 |
| T19 | A hostile or broken client exhausts the MCP server | 1 MiB message limit, schema checks with bounded lengths and counts, a rate limit, and answers in order with backpressure | ADR-036 |
| T20 | An agent avoids the rules by working through an MCP server instead of built-in tools | MCP calls produce the same facts as built-in tools; new and newly registered servers are reported | ADR-035, residual risk R8 |
| T21 | A local process plants guard checks or decisions, or probes the endpoint for what Stillwatch knows | The guard computes every decision and reason itself, so a caller cannot choose them; only the check's ids and time and that redacted decision are stored, apart from events and outside the hash chain; a session id the collector does not know gets an empty history, so a probe learns nothing it could not already read; a decision changes analysis only for a call with no result, so a call that ran keeps its effects; a refusal whose call then ran is shown as "it ran anyway", with a warning that it did not come from a working guard; checks and decisions for unknown sessions are deleted with retention | ADR-039, residual risk R10 |
| T22 | A web page calls the guard endpoint, directly or through DNS rebinding | Listen on `127.0.0.1` only; refuse any request with an `Origin` header (403) and any `Host` other than exactly `127.0.0.1:<port>` (421); read at most 4 MiB | ADR-039 |
| T23 | An agent lowers the mode or removes the guard's hook through a tool call | The `guard.monitor_tampering` row asks in `guard` mode and refuses in `strict` and `bypassPermissions` modes; it covers `stillwatch mode watch`, `stillwatch mode guard` from `strict`, `uninstall`, `stop`, and `delete-data` however Stillwatch is started, and edits to Stillwatch's files and the settings file that holds its hooks; `stillwatch status` and the dashboard warn when the hook entry does not match the mode | ADR-039 |
| T24 | An agent lowers the guard from inside a script: stops the collector, edits `config.json` or the settings file, or sets `disableAllHooks` | Nothing before the fact; afterwards the snapshots, the `agent.config_changed` and `monitor.tampering` rules, and the status hook check; `strict` mode blocks calls while the collector is stopped | Residual risk R11 |
| T25 | A stopped or stuck collector stops work, or lets calls through unseen | The collector answers within 1.5 seconds, inside the hook's 2 second timeout, with no decision when it runs out of time or fails, and records a capture gap; in `guard` mode a call goes ahead when nothing answers, and analysis later records a capture gap for every guarded call that ran in `guard` or `strict` mode with no check, using the mode history in `config.json`; in `strict` mode it is blocked, and `stillwatch mode watch` still works because it only edits the settings file and `config.json`; the capture hooks start the collector again | ADR-039, residual risk R12 |
| T26 | A reason crafted from session data misleads the user in an approval prompt, or steers the agent that reads a refusal | Reasons are fixed sentences that always start with "Stillwatch: "; values come from redacted facts, each cut to one line of at most 80 characters with control, invisible, and direction-changing characters removed, and a reason is at most 600 characters; the guard never approves, so a misleading prompt cannot make Claude Code looser than without Stillwatch | ADR-039, residual risk R14 |
| T27 | Claude Code ignores `ask` in `bypassPermissions` mode, so a risky call runs without a prompt | The two deny rows refuse in `bypassPermissions` mode in `guard` mode too; the other decisions are kept, and the report says the call ran without a prompt | ADR-039, residual risk R13 |
| T28 | The guard slows or breaks the agent | A pure decision function that never throws, a 20 ms p95 budget checked by a performance test, and no decision on any error | ADR-039 |
| T29 | An item run in the sandbox reaches the computer's files, network, or credentials | No real file is mounted but a read-only copy of the item and its project, without `.env`; no network; no capabilities, no new privileges, a read-only root, Docker's seccomp profile, and limits on processes, memory, disk, and time; the Docker socket is never mounted | ADR-040, residual risk R15 |
| T30 | An item forges, stops, or escapes its own record | The supervisor and `strace` are execute-only, so the item cannot open their files or memory; the debugger signal is off; a process that leaves the trace loses the traced calls; a run whose processes were not all seen to end is incomplete | ADR-040 |
| T31 | A crafted item name or content becomes part of a command | Names and content are only in numbered files in a mounted directory, never in an argument or a variable | ADR-040 |
| T32 | An item leaves a link to a real file for Stillwatch to read | The writable directories exist only inside the container, and the comparison never follows links | ADR-040 |
| T33 | A fake credential in a result looks like a leaked real one | Canaries are new for every run and replaced by their names in the parser's output; only a short hash is kept | ADR-040 |
| T34 | A run of a session's item carries the user's real secrets into the sandbox or into the stored result | The project is copied from its last commit, so untracked secrets stay out; the scripts an item starts are added by name, never a file that can hold credentials or Stillwatch's own data, and links, also of the item itself, are resolved before that check; `.env` and the home directory's credentials are fake; a secret that was committed, written into the item itself, or copied or hard-linked to a harmless name does go in; secret-looking values of configured variables are replaced; the sandbox has no network; results are redacted before they are printed or stored | ADR-041 |
| T35 | Another program plants a sandbox result that makes an item look harmless | The collector has no endpoint that accepts results; only the CLI writes them, straight into the database, which is as open to the user's own processes as before (R1) | ADR-041 |
| T36 | An item hides from the list by looking like Stillwatch's own hook, or an old entry is blamed on the session | A hook is Stillwatch's own only when it is exactly what the installer writes for that event; an entry that the snapshots cannot place is listed, and everything said of it says so | ADR-041 |

## Residual risks

These risks are accepted for Phase 1 and must be stated to testers.

- **R1: Same-user tampering.** An agent running as the user can change or delete Stillwatch's data, config, and hook script.
  Stillwatch detects some of this after the fact but cannot prevent it.
- **R2: Hook settings edits.** An agent can remove Stillwatch's hooks or set `disableAllHooks`.
  Stillwatch flags configuration changes it sees, but events after the change are not captured.
- **R3: Redaction misses.** Unusual secret formats can pass the detectors and reach storage.
- **R4: Rebuildable hash chain.** The hash chain is tamper evidence, not tamper proofing, because an agent running as the user can rebuild it.
- **R5: No network visibility.** Stillwatch sees only domains named in tool calls, not traffic.
- **R6: Dropped events.** If the spool cannot be written, for example on a full disk, the hook drops the event rather than interrupt the agent.
- **R7: Raw payloads on disk.** Unredacted payloads exist in the spool until the collector imports them, protected only by file permissions.

- **R8: MCP tools with unusual names or arguments.** Stillwatch reads conventions, so a tool that hides its purpose, takes structured flags instead of a command line, or runs code in another language is recorded but not understood.
- **R9: Missed injection in MCP results.** Withholding uses the same patterns as detection, so steering text in unusual wording can reach the reading model.

- **R10: Planted guard checks and decisions.** The endpoint takes no token, so any local program can send it a call and have a check and a decision stored for the session id and tool use id it names.
  A planted decision appears in that session's Guard section; a planted refusal of a call that ran is shown as "it ran anyway", with a warning, and its effects are still analyzed.
  A planted check for a call's tool use id hides that call from the unchecked-calls gap (R12).
- **R11: Lowering the guard from a script.** The guard reads command lines, so a script running as the user can stop the collector or change the settings unseen, after which `guard` mode lets calls through.
  This is R1 and R2 again, with the guard as one more thing to switch off.
- **R12: Unchecked calls are found only afterwards.** In `guard` mode a call goes ahead when the collector is not running; the capture gap that counts it appears only when the collector is back and analyzes the session.
  The gap rests on the mode history in `config.json`, which a process running as the user can edit, and on the capture hooks having recorded the call.
- **R13: No prompts in `bypassPermissions` mode.** Six of the guard's eight rows can only ask, which Claude Code ignores in that mode.
- **R14: Session text in reasons.** Short values from the session, such as a file name, reach the user and, in a refusal, the agent.
  They are cleaned and cut, but a few words chosen by an attacker can still be read as part of the reason.
- **R15: A container is not a perfect wall.** A flaw in the kernel or in Docker could let an item out of the sandbox.
  On macOS it would reach Docker's virtual machine, which usually can see the user's home directory; on Linux it would reach the computer itself.
- **R16: An item can behave.** Code that recognizes the sandbox can do nothing there, so a quiet run is not proof that an item is harmless.

## Revisit in Phase 2

- Collect events as a separate system user or service, so the agent cannot change them.
- Anchor the hash chain outside the computer.
- Capture network activity through a proxy.
- Defend AI summaries against prompt injection and keep cloud models opt-in.
- Recommend `strict` mode only after two weeks of real use in `guard` mode.
- Let the guard endpoint tell Claude Code's requests from other local programs' requests.
- Publish with two-factor authentication and package provenance.
