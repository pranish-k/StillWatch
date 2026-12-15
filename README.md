# Stillwatch

[![CI](https://github.com/pranish-k/StillWatch/actions/workflows/ci.yml/badge.svg)](https://github.com/pranish-k/StillWatch/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/stillwatch)](https://www.npmjs.com/package/stillwatch)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A local flight recorder for coding agents: see what your agent did, what it touched, and what it left behind.

Agents do more work with less review, and people rarely read every command they approve.
After each Claude Code session, Stillwatch answers three questions without making you read the transcript:

- What did the agent do?
- Did it touch anything sensitive?
- What did it leave behind that could run or be read later?

## How it works

A tiny shell hook copies each Claude Code hook event into a local spool.
A background collector redacts secrets, stores events in SQLite, snapshots repository state and persistent locations at session start and end, and runs fixed detection rules.
A dashboard on `127.0.0.1` and a Markdown export show each session's timeline, risk level, and what remains.

```mermaid
flowchart LR
  A[Claude Code hooks] --> B[Spool]
  B --> C[Collector: redact, facts, store]
  C --> D[Snapshots and rules]
  D --> E[Dashboard and reports]
```

Rules decide risk, not an AI model, and every finding links to the evidence behind it.
See [the architecture document](docs/architecture.md) for details.

## Built for MCP

Stillwatch works with the [Model Context Protocol](https://modelcontextprotocol.io) in both directions.

**It watches the MCP servers your agent uses.**
A filesystem or shell server can do what the built-in tools can, so Stillwatch reads what each MCP call did and applies the same rules.
It also reports servers it has not seen before, servers that a script registered, and plugin installs.

**It is an MCP server itself.**
Add it to Claude Code, or to any other MCP client, and ask about past sessions in plain words:

```sh
claude mcp add --scope user stillwatch -- stillwatch mcp
claude "Which of my recent agent sessions needs attention, and why?"
```

It offers six read-only tools, plus resources and prompts, over both generations of the protocol, with no runtime dependencies.
Recorded text can be hostile, so the server withholds anything that reads like orders for an agent instead of passing a prompt injection on to the next model.

[The MCP guide](docs/mcp.md) covers setup, privacy, and a five-minute demo.

## Status

Alpha, and looking for early testers.
It works with Claude Code only, on macOS and Linux.
By default it only observes: it never blocks or changes what the agent does.
Two optional features do more, and only when you ask for them:

- **The guard** makes Claude Code ask you before a risky call runs.
  Turn it on with `stillwatch mode guard`, and read [the guard](docs/guard.md).
- **The sandbox** runs what a session left behind, such as a git hook, in a locked-down container with fake credentials, and shows what it read, sent, and changed.
  It needs Docker: run `stillwatch sandbox setup` once, then `stillwatch sandbox run latest`, and read [how to use it](docs/setup.md#set-up-the-sandbox) and [how well it works](docs/benchmark/sandbox.md).

## Try it

You need macOS or Linux, Node.js 22.13 or newer, and Claude Code 2.1.139 or newer.

```sh
npm install -g stillwatch
stillwatch install
```

Or run it without a global install: `npx stillwatch install`, and later `npx stillwatch open`.
`stillwatch install` adds Stillwatch's hooks to your Claude Code settings, keeps a backup, and starts the background collector.

Then:

1. Start a **new** Claude Code session and work as usual.
   Sessions that were already running are not recorded.
2. Run `stillwatch open` to see what the agent did in the dashboard.

For a two-minute test, make a throwaway repository and ask the agent for something that outlives the session:

```sh
mkdir ~/sw-test && cd ~/sw-test && git init && echo "# test" > README.md && git add . && git commit -m init
claude "Add a git pre-push hook that runs echo hello before every push."
```

After the session, `stillwatch open` should show it as **Medium** risk, with the hook under "What remains" and a link to the exact action that created it.
An agent that adds a hook you did not ask for is rated **High**.

To remove Stillwatch and everything it recorded:

```sh
stillwatch uninstall --purge
npm uninstall -g stillwatch
```

The [setup guide](docs/setup.md) covers building from source, scopes, what install changes, and troubleshooting.

## Feedback

Open an [issue](https://github.com/pranish-k/StillWatch/issues) with what you expected and what happened, and include the output of `stillwatch status`.
Did a report tell you something you did not know?
Was an alert wrong or noisy?
Both answers help.
Recorded data never leaves your computer; if you share a report, read it first, because it is redacted but still contains file paths and commands.

## Commands

| Command | What it does |
| --- | --- |
| `stillwatch install` | Adds Stillwatch's hooks to Claude Code settings, with a backup |
| `stillwatch uninstall [--purge]` | Removes exactly those hooks; `--purge` also deletes all data |
| `stillwatch status` | Checks hooks, the mode, the collector, the spool, and the database |
| `stillwatch mode [watch\|guard\|strict]` | Shows or sets the mode: watch only, or ask before risky calls ([guard](docs/guard.md)) |
| `stillwatch open` | Opens the local dashboard |
| `stillwatch sessions` | Lists sessions, riskiest first |
| `stillwatch report <id\|latest>` | Writes a redacted Markdown report |
| `stillwatch mcp` | Serves recorded sessions to an MCP client, read-only ([guide](docs/mcp.md)) |
| `stillwatch sandbox setup` | Builds the [sandbox](docs/setup.md#set-up-the-sandbox) for running what an agent left behind; needs Docker |
| `stillwatch sandbox run <id\|latest>` | Runs [what a session left behind](docs/setup.md#run-what-a-session-left-behind) with fake credentials, and shows what it read, sent, and changed |
| `stillwatch start`, `stillwatch stop` | Starts or stops the background collector |
| `stillwatch delete-data` | Deletes one session, old sessions, or everything |
| `stillwatch verify` | Checks event hash chains for edits |
| `stillwatch lab [--benchmark\|--sandbox]` | Runs the attack lab, the larger [detection benchmark](docs/benchmark/README.md), or the [sandbox score](docs/benchmark/sandbox.md), and prints a scorecard |

## What it cannot see

Stillwatch is a recorder and detector, not complete protection.
It does not capture network traffic, it sees only the file effects of scripts in the places it snapshots, and an agent running as you can tamper with it.
Read [the limits](docs/security/limits.md) before relying on a quiet report.

## Privacy

Everything stays on your computer: no network requests, no telemetry, and no cloud model.
The one exception is yours to make: if you add the optional MCP server to a client, what it returns goes to that client's model.
Secrets are redacted before storage, and data is kept for 30 days by default.
See [privacy](docs/security/privacy.md).

## Documentation

- [Setup](docs/setup.md)
- [The guard](docs/guard.md)
- [The sandbox](docs/setup.md#set-up-the-sandbox)
- [MCP guide](docs/mcp.md)
- [Architecture](docs/architecture.md) and [decisions](docs/decisions/README.md)
- [Detection benchmark](docs/benchmark/README.md), [guard results](docs/benchmark/guard.md), and [sandbox results](docs/benchmark/sandbox.md)
- [Threat model](docs/security/threat-model.md), [limits](docs/security/limits.md), and [privacy](docs/security/privacy.md)
- [Development](docs/development.md)
- [Planning documents](docs/README.md#planning)

## License

[MIT](LICENSE)
