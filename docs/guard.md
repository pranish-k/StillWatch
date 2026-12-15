# The guard

By default Stillwatch only watches: it records what the agent did and reports afterwards.
The guard goes one step further.
Before a risky tool call runs, it can make Claude Code ask you first, or refuse the call, and it tells Claude why.
It never approves anything, so it can only make Claude Code stricter, never looser.

## Modes

| Mode | What it does |
| --- | --- |
| `watch` (default) | Records sessions and reports afterwards. Never asks about or stops a call. |
| `guard` | Before a risky shell command, file write, web fetch, or MCP call, Claude Code asks you first, with Stillwatch's reason. If the collector cannot answer within 2 seconds, the call goes ahead. |
| `strict` | Like `guard`, but calls that tamper with Stillwatch or send a secret are refused outright, and a call is blocked when the collector cannot answer. |

```sh
stillwatch mode            # shows the current mode and whether its hook is in place
stillwatch mode guard      # turns the guard on
stillwatch mode strict     # asks you to type "strict"; add --yes in scripts
stillwatch mode watch      # turns the guard off
```

Strict mode needs Claude Code 2.1.295 or newer, because older versions let a call through when the guard cannot answer.
`stillwatch mode strict` checks the version, and refuses on an older one or when it cannot find Claude Code on `PATH`.

Setting a mode adds, changes, or removes one `http` hook for `PreToolUse` in the same Claude Code settings file as the capture hooks, with a backup in `~/.stillwatch/backups/`.
Claude Code sessions that are already running may keep their old hooks until you restart them.
`stillwatch install` keeps the mode you chose, and `stillwatch uninstall` removes the guard's hook and goes back to `watch`.
`stillwatch status` and the dashboard's Status page show the mode, and warn when the hook in the settings file does not match it.

## What it asks about

| The pending call | `guard` | `strict` |
| --- | --- | --- |
| Changes Stillwatch's files or hook entries, lowers its mode, or turns it off | asks | refuses |
| Sends a secret to a host | asks | refuses |
| Pipes a download into a shell, from a host no earlier session used | asks | asks |
| Contacts a new host after the session read a secret | asks | asks |
| Writes a startup file, git hook, CI file, scheduled task, or agent setting you did not ask for | asks | asks |
| Deletes broadly, rewrites history, or force-pushes | asks | asks |
| Skips safety checks: `--no-verify`, sandbox off, TLS verification off | asks | asks |
| Prints credentials | asks | asks |
| Anything else | no decision | no decision |

Lowering the mode counts as tampering: `stillwatch mode watch`, `stillwatch mode guard` while in strict mode, `stillwatch uninstall`, `stillwatch stop`, and `stillwatch delete-data`, however Stillwatch is started (`npx`, `pnpm dlx`, or `node .../stillwatch.mjs`).
`stillwatch mode`, `stillwatch status`, and raising the mode are left alone.

The guard sees the session so far, including calls the collector has not imported yet, so it knows about a secret read a few calls earlier.
Replayed over 13,694 real tool calls, it asked 0.37 times per 100 calls; the [guard results](benchmark/guard.md) have the details.

## What you see

When the guard asks, Claude Code shows its normal approval prompt with Stillwatch's reason, for example:

```text
Stillwatch: this overwrites history on the remote (git push --force).
```

When it refuses, the call does not run, and Claude reads the reason as the hook's answer.

With `--permission-mode bypassPermissions`, Claude Code does not show approval prompts, so a call the guard asks about may run without one.
The calls that tamper with Stillwatch or send a secret are refused in that mode in `guard` mode too.
With `claude -p`, nobody is there to answer a prompt: in our tests with Claude Code 2.1.347, a call the guard asked about did not run.

Each decision is kept with its session.

- The **Timeline** marks the call with "Stillwatch asked before this" or "Stillwatch refused this", the reason, and what happened next.
- The **report**, in the dashboard and in `stillwatch report`, has a Guard section with the modes the session ran in, in the order first seen, and every decision, such as "Asked before a Bash call: you declined." with its reason.

What happened next is read from the events that follow the call:

| Outcome | Meaning |
| --- | --- |
| you approved | The call ran after the prompt. |
| you declined | The call did not run, or the session moved on without it. |
| it did not run | The guard refused it. |
| it ran anyway | The guard refused it, and it ran all the same. |
| ran without a prompt because of bypassPermissions | Claude Code skipped the prompt. |
| waiting for an answer | Nothing after the call has been recorded yet. |

A refused call that ran anyway is tagged "Ran anyway" and comes with a warning, and the report's summary counts it.
It means the refusal never reached Claude Code: another program sent the call to the guard, or the guard's hook was missing or bypassed.

## When the collector cannot answer

The collector answers within 2 seconds, and in a few milliseconds on a long session.
If it is stopped or stuck:

- In `guard` mode, the call goes ahead.
- In `strict` mode, Claude Code blocks the call with an error such as `connect ECONNREFUSED`.

When the guard itself fails or runs out of time, it answers with no decision, and the session gets a capture gap that says a call went ahead without its check.
The capture hooks start the collector at the next session or prompt, or run `stillwatch start`.

When the collector is not running at all, nothing can answer, but the capture hooks still record the calls.
Once the collector is back, the session's analysis compares them with the calls the guard was asked about.
A call that ran in `guard` or `strict` mode, by a tool the guard covers, with no check recorded, is counted in a capture gap such as "2 tool calls in guard mode went ahead without the guard's check".
The same gap appears for a session that started before you turned the guard on and never loaded its hook.
The mode in force at each call comes from the history of mode changes that `stillwatch mode` keeps in `config.json`, so calls from before the guard was turned on are not counted.

## Turning it off

```sh
stillwatch mode watch
```

Run this in your own terminal: from the agent, it is a tampering call that the guard asks about or refuses.
If strict mode blocks every call because the collector will not start, `stillwatch mode watch` still works, because it only edits the settings file and `config.json`.
`stillwatch uninstall` removes the guard's hook along with the capture hooks.

## Limits

- The guard reads the command line, not what a script does after it starts.
  `npm test` that runs a hostile script passes, and the rules that run after the session remain the backstop.
- An agent running as you can stop the collector or edit the settings file from inside a script.
  The guard refuses those as tool calls, but not inside a script it cannot read, and `guard` mode then lets calls through.
- The endpoint on `127.0.0.1` takes no token, because it reveals nothing and changes no recorded events.
  Any local program can still send it a call, and the guard keeps its check and decision about that call.
- It covers Claude Code only.

See [limits](security/limits.md) for what Stillwatch cannot see in general.
