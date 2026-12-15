# Privacy

Stillwatch keeps everything on your computer.
It makes no network requests, sends no telemetry, and uses no cloud model in Phase 1.
One command makes Docker use the network: `stillwatch sandbox setup` downloads the parts of the sandbox image from Docker Hub and `snapshot.debian.org`, and sends nothing about you or your projects.
Its local server listens on `127.0.0.1` only.
The [guard](../guard.md), when you turn it on, receives each pending tool call from Claude Code on that same server, and nothing leaves the computer.

The optional [MCP server](../mcp.md) is the one way recorded data reaches a model.
It is off until you add it to a client, it shows one project unless you ask for all, and what it returns goes wherever that client's model runs, which may be the cloud.

## Where data lives

Everything is under `~/.stillwatch`, or the directory in `STILLWATCH_HOME`.
Directories are mode 0700 and files are mode 0600, so other users on the computer cannot read them.

| Path | What it holds |
| --- | --- |
| `config.json` | Port, retention period, mode and when each mode was set, the auth secret, the redaction fingerprint key, and a record of what install changed |
| `stillwatch.db` | Redacted events, facts, findings, snapshots, session reports, guard checks and decisions, session modes, and sandbox results |
| `spool/tmp/`, `spool/new/` | Raw hook payloads waiting for import |
| `bin/hook.sh` | The capture hook |
| `backups/` | Copies of your Claude Code settings file taken before install and before a mode change edits it |
| `sandbox/` | During a sandbox run only, the item, its project's files, and fake credentials; deleted when the run ends |
| `logs/collector.log` | Collector log lines with metadata only, never payload content |

## What is stored

- **Events**, after redaction and minimization: prompts, tool inputs, short previews of tool results, file paths, commands, and URLs.
- **Facts** about each event: files touched, commands, domains, packages, and suspicious signals.
- **Snapshots** of repository state and persistent locations, as hashes only, never file contents.
- **Findings and reports** derived from the above.
- **Guard decisions**, one per call the guard asked about or refused: the session id, the tool use id and tool name, the rule, `ask` or `deny`, the redacted reason, the Stillwatch mode, Claude Code's permission mode, and the time.
- **Guard checks**, one per call the guard was asked about: the session id, the tool use id, and the time, and nothing from the call itself.
- **Session modes**: each Stillwatch mode a session ran in, and when it was first seen.
- **Sandbox results**, one per item you ran, after redaction: the item's path and name, when and how long it ran, the files it read and wrote, the programs it started with their arguments, the servers it contacted with the start of what it sent, the text it added to files, and the start of what it printed.
  The item's own content is not stored, only its hash, and whether the session is known to have added it.
  Fake credentials are stored by name, never by value.
- **Mode history** in `config.json`: each mode you set and when, for as long as sessions are kept.

`stillwatch sandbox run` reads the current files of the items it runs, and your crontab when the session changed it.
A shell startup file can hold real secrets: it is copied into a private directory for the run, the sandbox has no network to send it to, and what is stored or printed is redacted.

The guard's endpoint stores nothing else.
The pending call it receives is redacted and given facts in memory to reach a decision, then dropped; it is never written to the spool or the database.
The call reaches the database only through the capture hooks, redacted like every other event.

Raw spool payloads are not redacted, because the hook never parses them.
The collector deletes each spool file as soon as its event is stored, and deletes corrupt records instead of keeping them.

Settings backups are verbatim copies of your Claude Code settings file, which can include environment values, so they keep the same 0600 protection.

Stillwatch does not copy agent transcripts; it may read them where Claude Code keeps them.

## Redaction and minimization

Secrets are replaced before anything is stored, logged, or displayed.
Each one becomes a marker such as `[REDACTED:aws-access-key-id:1a2b3c4d]`, where the last part is a fingerprint from HMAC-SHA256 with a local key.
Equal fingerprints mean the same secret, so Stillwatch can tell that a secret it saw being read was later sent somewhere, without storing the secret.

After redaction, stored data is cut to fixed limits: 8 KiB for tool result strings, 16 KiB for prompts, and 64 KiB for each event ([ADR-027](../decisions/README.md#adr-027-redaction-fingerprints-and-data-minimization-limits)).
Redaction can miss unusual secret formats; see [limits](limits.md).

## Retention and deletion

Sessions are kept for 30 days by default, set by `retentionDays` in `config.json`.
Guard checks, decisions, session modes, and sandbox results are deleted with their session.
Guard checks, decisions, and session modes for a session whose events never arrived are deleted after the same period.

| To delete | Run |
| --- | --- |
| One session, with its guard checks, decisions, and sandbox results | `stillwatch delete-data --session <id>`, or delete it from the dashboard |
| Sessions older than a number of days | `stillwatch delete-data --older-than <days>` |
| All recorded data | `stillwatch delete-data --all` |
| Everything, including hooks | `stillwatch uninstall --purge` |
