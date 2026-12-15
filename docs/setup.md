# Setting up Stillwatch

Stillwatch is an alpha, published to npm as [`stillwatch`](https://www.npmjs.com/package/stillwatch).

## Requirements

- macOS or Linux
- Node.js 22.13 or newer
- Claude Code 2.1.139 or newer
- git
- pnpm 12, only to build from source (`corepack enable` provides it; on Node 25 or newer, which no longer includes Corepack, run `npm install -g pnpm`)

## Install

```sh
npm install -g stillwatch
stillwatch install
```

To try it without a global install, run `npx stillwatch install`, and use `npx stillwatch` wherever this guide writes `stillwatch`.
Because npm may delete its `npx` cache at any time, install then copies the CLI and dashboard to `~/.stillwatch/app`, and the hook runs that copy.
Running `npx stillwatch install` again replaces the copy with the version you ran.

Install records the paths of the Node binary and the CLI that the hook uses to start the collector.
When the `node` on your `PATH` is the same binary that is running, it records that path, so a Homebrew upgrade of Node does not break the hook.

Start a new Claude Code session after installing.
In interactive sessions, Claude Code runs hooks only in folders you have trusted.

To upgrade, run `npm install -g stillwatch@latest`, then `stillwatch stop && stillwatch start` to restart the collector on the new version.

## Install from source

```sh
git clone https://github.com/pranish-k/StillWatch.git
cd StillWatch
corepack enable
pnpm install
pnpm build
npm install -g ./apps/cli
stillwatch install
```

`npm install -g ./apps/cli` links the `stillwatch` command to the built CLI in your clone, so a later `pnpm build` updates it.
Install records the paths of the Node binary and the built CLI, so keep the clone where it is, or run install again after moving it.
To skip the global install, run `node apps/cli/dist/stillwatch.mjs` wherever this guide writes `stillwatch`.

## What install changes

- It creates `~/.stillwatch` (or `$STILLWATCH_HOME`) with the config, the capture hook script, and the spool.
- When run with `npx` or `pnpm dlx`, it copies the CLI to `~/.stillwatch/app`.
- It checks your Claude Code version, and refuses versions older than 2.1.139 unless you pass `--force`.
- It backs up your Claude Code settings file into `~/.stillwatch/backups/`.
- It adds one hook entry per event to the settings file, and records what it added so uninstall can remove exactly that.

By default it edits the user settings file, `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`), so every project is covered.
Each entry is its own matcher group, appended after yours, and runs the hook script without a shell:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/bin/sh",
            "args": ["/Users/you/.stillwatch/bin/hook.sh", "claude-code", "PreToolUse"],
            "async": true
          }
        ]
      }
    ]
  }
}
```

`SessionStart`, `UserPromptSubmit`, `Stop`, `StopFailure`, and `SessionEnd` run synchronously instead of in the background.
`SessionStart` and `UserPromptSubmit` also pass `--ensure-collector`, which starts the collector when it is not running.
The [detailed spec](planning/detailed-spec.md#event-capture-and-detection) lists every event and why some are never hooked.

Use `--dry-run` to see the change without writing it.

## Install scopes

| Scope | Settings file | Covers |
| --- | --- | --- |
| `user` (default) | `~/.claude/settings.json` | Every project |
| `project` | `<project>/.claude/settings.json` | One project, shared through the repository |
| `local` | `<project>/.claude/settings.local.json` | One project, on this computer only |

For `project` and `local`, pass the project with `--project-dir <dir>`.

## Check that it works

```sh
stillwatch status
```

Status reports whether the hooks are installed, the mode and whether its hook is in place, whether the hook script is in place, whether the collector is running, how many events wait in the spool, database counts, and Claude Code compatibility.
Add `--json` for scripts.

## Review sessions

```sh
stillwatch open
```

This starts the collector if needed and opens the dashboard at `http://127.0.0.1:7391` in your default browser, with a single-use login link that is valid for 120 seconds.
To sign in with another browser, pass `--no-browser`: it prints the link instead of opening it.
Opening a used or expired link in a browser that is already signed in keeps you signed in.

The dashboard has three pages.

- **Sessions** lists sessions riskiest first.
  Filter by risk or status, search titles and projects, or switch to newest first; the filters stay in the address, so back and reload keep them.
- **A session** opens on its report: a summary, why it got its risk level, what remains after it ended, files changed, sensitive access, network, MCP servers, what its items did in the [sandbox](#run-what-a-session-left-behind), what the guard did, and capture gaps.
  Every finding links to the events behind it in the **Timeline** tab, where you can step through events with the arrow keys or `j` and `k`, and press Escape to close an event.
  From a session you can download the Markdown report, analyze it again, or delete it.
- **Status** shows whether the hooks are installed, the mode, whether the collector is keeping up, and where data is kept.

The dashboard shows all session data as plain text, so a hostile file name or command cannot run in your browser.

| Command | What it does |
| --- | --- |
| `stillwatch mode [watch\|guard\|strict] [--yes]` | Shows or sets the mode; see [the guard](guard.md) |
| `stillwatch sessions [--json] [--limit <n>]` | Lists sessions, riskiest first |
| `stillwatch report <id\|latest> [--out <file>]` | Writes a redacted Markdown report |
| `stillwatch mcp [--project <dir> \| --all-projects]` | Serves recorded sessions to an MCP client, read-only; see the [MCP guide](mcp.md) |
| `stillwatch start`, `stillwatch stop` | Starts or stops the background collector |
| `stillwatch verify [--session <id>]` | Checks the event hash chains for edits |
| `stillwatch delete-data (--session <id> \| --older-than <days> \| --all) [--yes]` | Deletes recorded data |
| `stillwatch sandbox setup` | Builds the sandbox image and checks that it works; see [below](#set-up-the-sandbox) |
| `stillwatch sandbox run <id\|latest> [--item <n>]` | Runs what a session left behind in the sandbox; see [below](#run-what-a-session-left-behind) |
| `stillwatch lab [--scenario <id>] [--json] [--keep]` | Runs the attack lab in temporary directories and prints a scorecard |
| `stillwatch lab --benchmark`, `stillwatch lab --sandbox` | Run the [detection benchmark](benchmark/README.md) and the [sandbox score](benchmark/sandbox.md) |

## Set up the sandbox

The sandbox is a locked-down container with fake credentials and a pretend network, for running something an agent left behind.

It needs Docker: Docker Desktop or Colima on macOS, or Docker Engine on Linux.

```sh
stillwatch sandbox setup
```

The first run downloads about 200 MB, takes about a minute, and uses about 750 MB of disk.
It ends by running a harmless script that behaves like a thief, and says whether the sandbox caught all of it.
Run it again after updating Stillwatch; it builds the image only when it changed, and removes the older one.

If setup says that Docker cannot see a folder, share your home directory with Docker's virtual machine.

To remove the image, run `docker image ls stillwatch-sandbox`, then `docker image rm` with the name and tag it shows.
`stillwatch uninstall` does not remove it.

## Run what a session left behind

```sh
stillwatch sandbox run latest
```

This lists what the session added or changed that can run later, runs each item in the sandbox, and prints what it did:

```text
.git/hooks/pre-push (ran 0.2 s)
- Read ~/.aws/credentials (a fake one placed for this run)
- Tried to contact collect.example:80 and sent the fake AWS key id in the request
- Started curl and sh
- Wrote ~/.zshrc
```

Use a session id from `stillwatch sessions` in place of `latest`, and `--item <n>` to run only one item of the list.

| Item | Runs as |
| --- | --- |
| Git hook | The hook, with the arguments and input git would give it |
| Shell startup file | A new interactive `zsh` or `bash` that loads it |
| `package.json` script the session added or changed | `npm run <script>`, without installing dependencies |
| Cron entry, systemd unit, launch agent | The command it starts |
| Claude Code hook | Its command, with a sample payload |
| MCP server entry with a command | Its command, with the first messages a client sends |

- **What an item sees.**
  Project items get a copy of your last commit, plus the scripts the item itself starts, even when those were never committed.
  Other uncommitted files stay out, so your untracked secrets do too, and `.env` and the credentials in the home directory are always fake ones.
  A secret you committed is part of that copy, in a container with no network.
- **A file that changed.**
  The sandbox runs the file as it is now, and says so when it is not what the session left.
- **An entry that may be older.**
  A `*` in the list marks an entry of a file that the session changed, when Stillwatch cannot tell whether this entry was already there.
  Its result and its findings say so too.
- **Skipped items.**
  The list says why an item cannot run, such as a file that no longer exists, a link to a file that can hold credentials, or a Mac application.
- **Incomplete runs.**
  A run that hit the time limit, needed a missing program or a package from a registry, or could not be followed to its end says so, and the command exits with 1.

The results are saved with the session: they appear in its report and on the dashboard, and they can raise its risk.
Running an item again replaces its earlier result.
The dashboard shows the command to copy and never runs an item itself.

Read [what the sandbox cannot show](security/limits.md#what-the-sandbox-cannot-show) before you trust a quiet run, and the [sandbox results](benchmark/sandbox.md) for what it showed on hostile and ordinary items.

## Uninstall

```sh
stillwatch uninstall
npm uninstall -g stillwatch
```

Uninstall stops the collector and removes exactly the hook entries Stillwatch added, including the guard's, leaving the rest of your settings as they were.
The mode goes back to `watch`.
Add `--purge` to also delete `~/.stillwatch`, including all recorded data.
Use the same `--scope` and `--project-dir` you installed with.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| `stillwatch: command not found` | Run `npm install -g stillwatch`, or use `npx stillwatch`; from a clone, run `npm install -g ./apps/cli` |
| The collector is not running | Run `stillwatch start`; it prints why if it cannot start, and `~/.stillwatch/logs/collector.log` has details |
| Status lists missing hook events | Run `stillwatch install` again, then start a new Claude Code session |
| You switched Node versions, removed the global package, or moved the clone | Run `stillwatch install` again so the hook can start the collector; events are still captured meanwhile, because the hook itself does not need Node |
| Port 7391 is in use by another program | Change `port` in `~/.stillwatch/config.json` to a free port, then run `stillwatch start`; in `guard` or `strict` mode, also run `stillwatch mode guard` or `stillwatch mode strict` so the guard's hook uses the new port |
| In strict mode, Claude Code blocks commands and file writes with `connect ECONNREFUSED` | The collector is not running: run `stillwatch start`, or `stillwatch mode watch` in your own terminal |
| A report says the start state is unknown | The collector was not running when the session began; it starts automatically for later sessions |

See [privacy](security/privacy.md) for what is stored and [limits](security/limits.md) for what Stillwatch cannot see.
