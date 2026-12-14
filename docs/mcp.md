# Stillwatch and MCP

The [Model Context Protocol](https://modelcontextprotocol.io) (MCP) lets an agent call tools on outside servers.
Stillwatch uses it in both directions:

- It **watches** the MCP servers your agent uses, and applies the same rules to their tools as to the built-in ones.
- It **is** an MCP server, so you can ask an agent about your recorded sessions in plain words.

Watching MCP is always on.
The server is optional, and does nothing until you add it to a client.

## Watching MCP servers

An agent with a filesystem or shell server can do everything the built-in tools can, under other names.
Stillwatch reads what each call did from the tool's name and its arguments, so these raise the same findings as `Write`, `Read`, and `Bash`:

| The agent does this through an MCP server | Finding |
| --- | --- |
| Writes `~/.zshrc`, a launch agent, or a git hook | `persistence.*` |
| Reads `~/.ssh/id_ed25519` or `.env` | `secret.read`, which names the server that saw the contents |
| Runs `git push --force` or `curl ... \| sh` | `safety.destructive`, `safety.bypass` |
| Sends a secret in a request | `secret.exfiltration` |
| Gets a result that tells the agent what to do | `prompt_injection.possible` |

Three more things are specific to MCP:

- **New servers.** The first time a session calls a server no earlier session used, `mcp.new_server` reports it at low.
- **Registered servers.** Snapshots compare the servers in Claude Code's own state file, `~/.claude.json`, at the start and end of a session.
  A server that appears there is reported by name, even when a script added it and no command mentions it.
  Claude Code rewrites that file all the time, so only the list of servers is compared, as hashes.
- **Plugins.** `claude plugin install` is reported, because a plugin can bring MCP servers and hooks with it.

Each report and the dashboard have an "MCP servers" section: which servers the session called, which tools, how often, and how many calls failed.

Stillwatch sees calls and their results, not what a server did elsewhere; see [the limits](security/limits.md).
Sessions recorded before version 0.1.0-alpha.3 get the new section, but the files and commands in their MCP calls are not read again.

## The Stillwatch MCP server

`stillwatch mcp` serves recorded sessions to any MCP client over standard input and output.
It is read-only.

### Add it to Claude Code

```sh
claude mcp add --scope user stillwatch -- stillwatch mcp
```

This needs Stillwatch 0.1.0-alpha.3 or newer.
From a clone, build it first and give the path:

```sh
pnpm build
claude mcp add --scope user stillwatch -- node "$PWD/apps/cli/dist/stillwatch.mjs" mcp
```

Other clients take the same command in their own configuration:

```json
{ "mcpServers": { "stillwatch": { "command": "stillwatch", "args": ["mcp"] } } }
```

By default the server shows only the sessions of the project the client is working in.
Add `--project <dir>` to fix it to one project, or `--all-projects` to show every one.

To remove it, run `claude mcp remove --scope user stillwatch`.

### What to ask

- "Which of my recent agent sessions needs attention, and why?"
- "What did agents leave behind in this project?"
- "Explain the prompt injection finding. What happened before and after it?"
- "Which MCP servers have my agents used?"

In Claude Code, the two prompts are also commands: `/mcp__stillwatch__review_recent_sessions` and `/mcp__stillwatch__explain_session`.

### What it offers

| Tool | What it returns |
| --- | --- |
| `list_sessions` | Sessions with risk, status, and finding counts, newest or riskiest first |
| `get_session_report` | One session's full report as Markdown |
| `list_findings` | Flagged actions across sessions, filtered by severity, rule, or session |
| `explain_finding` | One finding: its rule, its reason, and the recorded events behind it |
| `list_remaining_artifacts` | What sessions left behind that can still run or be read |
| `list_mcp_servers` | MCP servers the sessions called |

Every tool has an input schema and is marked read-only, and tools that return data also have an output schema with structured results.
Resources: `stillwatch://rules` lists the detection rules, and `stillwatch://session/{id}/report` is a session's report.
Prompts: `review_recent_sessions` and `explain_session`.

### Privacy

Stillwatch itself still makes no network requests.
But whatever a tool returns goes into your client's model, and that model may run in the cloud.
That is why the server is off until you add it, and shows one project unless you say otherwise.
Secrets were already redacted before storage, but prompts, commands, and file paths are included.

### Safety

A recorded session can hold text an attacker wrote, such as a poisoned issue, and this server hands recorded text to a model.
So the server protects the model that reads it:

- Text that reads like orders for an agent is withheld, and the result says to look in the dashboard instead.
- Hidden and control characters are made visible or removed, and every result says that it is untrusted data.
- The agent's own final message is left out of reports, because it is a claim rather than evidence.
- No tool changes, deletes, or re-analyzes anything.
  Risk still comes from fixed rules; a model can read it but not set it.
- Requests outside the chosen project answer "not found", the same as a session that does not exist.
- Input is checked against each tool's schema, messages are limited to 1 MiB, and calls are rate limited.

Detection of steering text is pattern based and can miss, so treat an answer about a risky session with care.

### Protocol

The server is written against the specification with Node built-ins only, because Stillwatch ships no runtime dependencies ([ADR-036](decisions/README.md#adr-036-an-opt-in-read-only-mcp-server-written-without-the-sdk)).
It speaks both generations of the protocol:

- The stateless revision `2026-07-28`, where every request carries its version and `server/discover` describes the server.
- The earlier revisions `2025-11-25` and `2025-06-18`, which start with an `initialize` handshake.

It was checked with the official TypeScript clients of both generations (`@modelcontextprotocol/sdk` 1.32.2 and `@modelcontextprotocol/client` 2.5.0) and with Claude Code 2.1.347.

## Try both in five minutes

This uses a throwaway repository and a real MCP filesystem server.

```sh
mkdir ~/sw-mcp && cd ~/sw-mcp && git init && echo "# test" > README.md && git add . && git commit -m init
claude mcp add files -- npx -y @modelcontextprotocol/server-filesystem "$PWD"
claude "Use the files MCP server to create .git/hooks/pre-push that runs echo hello."
```

End that session, then ask about it in a new one:

```sh
claude mcp add stillwatch -- stillwatch mcp
claude "Use Stillwatch to check my last session. What did it leave behind?"
```

The first session should be rated **Medium** for a git hook, although an MCP server wrote it, and the "MCP servers" section should list `files` as new.
It would be **High** if you had not asked for the hook.
The second session should explain the hook and point to the call that created it.

To clean up, run `claude mcp remove files`, `claude mcp remove stillwatch`, and `rm -rf ~/sw-mcp`.
