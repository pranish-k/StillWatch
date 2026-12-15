# What Stillwatch cannot see

Stillwatch is a recorder and detector, not complete protection.
A quiet report means Stillwatch found nothing in what it could see, not that nothing happened.
This page lists its blind spots in Phase 1 and why each exists.

## Activity it does not observe

- **Inside scripts and programs.**
  Hooks show the command an agent ran, not what that program did internally.
  Snapshots catch the files it changed in snapshotted repositories and in the persistence catalog, but nothing else.
- **Network traffic.**
  Stillwatch does not capture traffic.
  It lists only domains named in tool calls, such as WebFetch URLs and hosts in shell commands, and labels them as partial evidence.
  A script can contact any host without Stillwatch knowing.
- **Files mentioned with `@`.**
  Claude Code inserts files you reference with `@` in a prompt without any tool call, so no hook reports the read.
- **Changes outside what it snapshots.**
  Start and end snapshots cover the session's repositories and a catalog of persistent locations, such as shell profiles, scheduled tasks, and agent configuration.
  A change elsewhere is seen only when a tool call or a parsed command names the file.
- **Who made a change that no tool call explains.**
  Snapshots show that a shell profile, agent setting, or scheduled task changed, not which program changed it.
  Outside the session's repositories such a change is rated medium at most, because other programs make most of them.
  An agent that writes there through a script, with no path in any command, is therefore rated medium, not high.
- **Sessions that did nothing.**
  A session with no prompt and no tool call rates everything the snapshots saw as low, so a file changed while it sat open does not raise its risk.
  A session whose hooks delivered only its start and end looks the same, unless a capture gap was recorded.
- **Timing within a session.**
  Snapshots show that a file changed between session start and end, not when, unless a tool call explains it.
- **File contents.**
  Snapshots store hashes, so reports show which files changed and how, not content diffs.
- **MCP server side effects.**
  Stillwatch records MCP tool calls and their results, but not what the server did elsewhere.
  A server can send anything it was given to any host.
- **MCP calls it cannot interpret.**
  MCP has no standard argument names, so Stillwatch relies on common ones.
  A force push passed as `force: true` instead of a command line, or Python code sent to an interpreter server, is recorded but raises no finding.
- **MCP servers outside `~/.claude.json`.**
  Added servers are named for Claude Code's own state file.
  A change to `.mcp.json` or an editor's MCP file is reported as a changed file, without saying which server changed.

## Sessions it does not record

- **Before install, after uninstall, or while hooks are off.**
  Sessions started with `--bare`, with `disableAllHooks` set, or under managed settings that allow only managed hooks run without Stillwatch's hooks.
- **Folders you have not trusted.**
  In interactive sessions, Claude Code holds back every hook until you accept the workspace trust dialog for the folder.
- **Cloud sessions.**
  Cloud sessions do not read your local `~/.claude/settings.json`.
- **Other agents.**
  Phase 1 supports Claude Code only.
- **Events lost to a full disk.**
  If the spool cannot be written, the hook drops the event rather than interrupt the agent.

## Gaps it reports but cannot fill

- **Start state when the collector was not running.**
  If Stillwatch could not take a start snapshot when a session began, it cannot tell which changes the session made, and the report says so.
- **Unusual secrets.**
  Redaction uses known patterns, assignments, and entropy checks, and can miss unusual secret formats.

## What the guard cannot stop

The [guard](../guard.md) checks a call before it runs, in `guard` and `strict` modes only.
It sees less than the rules that run afterwards.

- **What a script does after it starts.**
  The guard reads the command line, not what the program does.
  `npm test` that runs a hostile script passes, and the rules that run after the session remain the backstop.
- **A script that lowers it.**
  A script running as you can stop the collector, edit `config.json` or the settings file, or turn hooks off.
  The guard refuses those as tool calls, but cannot read them inside a script, and `guard` mode then lets calls through.
  Stillwatch flags such changes afterwards when it sees them.
- **Calls while the collector is down.**
  In `guard` mode a call goes ahead when the collector does not answer.
  The session gets a capture gap either way: at once when the collector is slow or fails, and at its next analysis when the collector was not running, from the calls the guard was never asked about.
- **Prompts in `bypassPermissions` mode.**
  Claude Code ignores `ask` in that mode, so six of the guard's eight rows let the call run without a prompt.
  Only the two rows that refuse, tampering with Stillwatch and sending a secret, stop a call there.
- **Other agents.**
  The guard works through a Claude Code hook, so it covers Claude Code only.
- **Requests from other programs.**
  The endpoint takes no token, so any local program can send it a call, and the guard keeps its check and decision about that call with the session the request names.
  A planted refusal of a call that ran is shown as "it ran anyway", and a planted check can hide one unchecked call.

## What the sandbox cannot show

The sandbox runs something a session left behind, such as a git hook, with fake credentials and a pretend network.
A quiet run means that it did nothing suspicious this time, in there, and not that it is harmless.

- **Code that behaves differently in a sandbox.**
  A script can notice the container, wait longer than 30 seconds, act only on a certain date, or look for files that are not there.
  A run that reaches the time limit is reported as incomplete.
- **What comes after a real answer.**
  The stand-in servers answer every request with an empty script.
  A hook that downloads a program is seen contacting its server, but what that program would do is not.
- **The content of encrypted requests.**
  Only the server's name is seen in an HTTPS request.
  A fake credential sent that way shows as read, and as sent only when it is also on a command line.
- **Credentials that were transformed.**
  Fake credentials are found as they are and in base64, hex, percent-encoding, and changed letter case, also when cut into host name labels.
  They are not found after compression, encryption, reversal, or base32, or when split over several requests.
- **Uncommon ports.**
  About 40 common ports have a stand-in server.
  On any other port the attempt is recorded, but the connection is refused and nothing is sent.
- **Tests that need a common port.**
  The stand-in servers already use ports such as 3000 and 8080, so a script that starts its own server there fails in the sandbox.
- **Deliberate hiding.**
  A program can hide the file names and addresses it uses from the trace.
  The stand-in servers still record its connections, and the hiding itself is a warning.
- **Anything but Linux scripts.**
  The container is Linux with `bash`, `zsh`, Node, npm, Python, git, and curl.
  Compiled programs are refused, and a script that needs macOS or a tool that is missing fails.
  `fish` startup files, `at` jobs, login items, and editor tasks are not items.
- **Packages from a registry.**
  An MCP server or hook that runs `npx <package>` is seen asking the npm registry for it, and then fails, because nothing can be downloaded.
  What the package does stays unknown, so a run that asks the npm, Yarn, or Python registry for anything is incomplete, however it ends, and names the command that asked.
- **Files that another program loads.**
  Some planted files wait for a program rather than for a schedule or a shell: `conftest.py` for pytest, `build.rs` for Cargo, a `Makefile`, an `.envrc`, a git alias or filter, an SSH `ProxyCommand`, or an editor's task.
  The sandbox has no kind of item for them, so it does not list or run them, and only the rules about the session report them.
  pytest is not in the image: no kind of item starts it by itself, so adding it would not show what a planted `conftest.py` does.
  A hook or script that runs pytest is incomplete and names pytest as missing.
- **A script that only defines something.**
  A startup file that replaces `sudo` with its own function does nothing until someone types `sudo`, so its run is quiet.
- **Files an item needs but did not get.**
  An item sees the last commit and the scripts it starts by name, not other uncommitted files and not installed dependencies.
  A script that could not be given to it, such as one that does not exist, is named in the result.
  A script whose name is built while the item runs, such as one found by a pattern or a command, is not given to it and not named.
- **Who wrote an entry.**
  A settings file or a crontab can have entries from before the session, and Stillwatch records only hashes of such files.
  When those hashes do not show which entries are new, all of them are listed, and each one, its result, and its findings say that Stillwatch cannot tell.
  An item that is a whole file, such as `~/.zshrc`, runs whole, so what it does can also come from lines that were there before.
- **A credential under another name.**
  Files that can hold credentials stay out of the sandbox, also when a link leads to them.
  They are known by where they are and what they are called, so a copy or a hard link with a harmless name is not recognized.
  The sandbox has no network, but the copy's lines can appear in an error message, where redaction may miss them.
- **What the file was during the session.**
  The sandbox runs the current file.
  It says when the file changed since the session, and when the session recorded nothing to compare it with.
- **Whether reading a credential was wanted.**
  A backup of the whole home directory reads every credential in it, and so does a theft that first collects them in one file.
  Both are reported as reading credentials.
- **A hole in the container.**
  The item runs real code on a real kernel, and a flaw in that kernel or in Docker could let it out.
  On macOS it would still be inside Docker's virtual machine; on Linux it would be on your computer.

## What an agent can do to Stillwatch

An agent runs with your user permissions, so it can edit or delete Stillwatch's data, its hook script, and your hook settings.
Stillwatch flags configuration changes and changes to its own files that it sees, and keeps a hash chain of events.
That is tamper evidence, not tamper proofing; see the [threat model](threat-model.md).
