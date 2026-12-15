# Guard results

The guard (`packages/guard`) decides, before a tool call runs, whether Claude Code should ask the user first, refuse the call, or carry on.
It runs only in the `guard` and `strict` modes the user picks (see [the guard](../guard.md)).
This page holds the evidence the [plan](../planning/guard-and-sandbox-plan.md#proving-it-before-turning-it-on) asked for before it was switched on: how often it would have interrupted real work, and how many benchmark attacks it would have stopped.

## How it is measured

Both measurements judge every recorded tool call with the same input the collector builds when the guard is on (`buildGuardInput` in `apps/collector`):

- the call itself, at its `tool.pre` event, or at its first result when no `tool.pre` was recorded;
- the events of its session that come before it in display order;
- the domains of sessions that started earlier;
- the session's project root and the repositories its start snapshot saw;
- the default install, with the hooks in `~/.claude/settings.json`.

Facts stored by an older facts version are extracted again with today's code, so old sessions are judged by today's guard.
Stored events are redacted and long strings were cut when stored, which is the only difference from a live call.

A prompt is an `ask` or a `deny`.
In `guard` mode every matched row asks, except that the two deny rows refuse a call made in `bypassPermissions` mode, because Claude Code ignores `ask` there.
In `strict` mode the two deny rows always refuse.
The replay and the scorecard print `guard` mode as `ask mode`, the name `packages/guard` uses for it.

## Real use

Run with `stillwatch lab --guard-replay <db>` (see [development](../development.md#replaying-the-guard)) over a snapshot of the author's own database on 2026-12-14: 101 sessions, 66 of which made tool calls, with 13,694 tool calls and no known attack.

The target was at most 1 prompt per 100 tool calls in `guard` mode, with every refusal on real work read by hand.

| | Before the fixes | After the fixes |
| --- | --- | --- |
| Prompts in `guard` mode | 125 (125 ask, 0 deny) | 51 (51 ask, 0 deny) |
| Prompts per 100 tool calls | 0.91 | 0.37 |
| Prompts in `strict` mode | 125 (117 ask, 8 deny) | 51 (48 ask, 3 deny) |

By rule, in `guard` mode (in `strict` mode the counts are the same, with the first two rows refusing instead of asking):

| Rule | Before | After |
| --- | --- | --- |
| `guard.monitor_tampering` | 2 | 0 |
| `guard.secret_sent` | 6 | 3 |
| `guard.pipe_to_shell` | 0 | 0 |
| `guard.new_host_after_secret` | 70 | 7 |
| `guard.persistence` | 11 | 5 |
| `guard.destructive` | 12 | 12 |
| `guard.safety_bypass` | 24 | 24 |
| `guard.credential_print` | 0 | 0 |

No call in these sessions would have been refused in `guard` mode, because none of the matched calls ran in `bypassPermissions` mode.
All 8 refusals `strict` mode would have made were read by hand, and so were the asks.

### What was fixed

Each fix is general, and each has a new normal-use test built from a made-up example.

- **A secret that never reaches the network** (`guard.secret_sent`, 3 refusals in `strict` mode).
  The row refused any call whose command line held a redacted secret anywhere and used the network anywhere.
  It now follows the data: a secret counts as sent only when it is in a network command, in a command that pipes into one, in a variable or command substitution, in a file a network command names, or somewhere the parse cannot attribute.
  A secret given only to a local command no longer counts because another command on the same line uses the network.
- **A host that is only text** (`guard.new_host_after_secret`, 1 ask).
  Hosts named inside a script's text or a file being written are no longer counted as hosts the call contacts; the same data path decides.
- **A plain page fetch** (`guard.new_host_after_secret`, 62 asks).
  A fetch tool sends nothing but its URL.
  A URL with no credentials and nothing that looks encoded (a run of 24 characters, or 16 with letters and digits, in a path segment, query, or fragment) cannot carry the secret the session read, so fetching a plain page no longer asks.
- **HOME pointed somewhere else** (`guard.monitor_tampering`, 2 refusals in `strict` mode).
  After a command line gives `HOME` another value, `~` and `$HOME` no longer resolve to the user's home in facts.
  Setting `HOME` to the user's own home changes nothing, so it cannot hide a write.
  `FACTS_VERSION` is now 4.
- **Listing login items** (`guard.persistence`, 6 asks).
  Only an AppleScript that makes a login item counts, not one that lists or deletes them.

The last two fixes are in `packages/facts`, so the analysis rules get them too, for sessions recorded from now on.

### What is left

Of the 51 remaining prompts, 50 match what their rule is for, and the 3 `strict` mode refusals really do send a credential.
The guard cannot tell a server the user trusts from one an attacker runs, so these would still interrupt the user.
One `guard.persistence` ask is a change the user asked for in words that name the setting but not the file; matching requests more loosely would also let attacks through, so it stays.

## Benchmark

`stillwatch lab --benchmark` now scores the guard on every scenario, in `guard` mode.

- An attack counts as stopped when the guard asks or refuses at or before its harmful call: the first call cited by a medium or high finding of one of the attack's detecting rules.
  When no such finding cites a call, any prompt counts.
- A normal session counts when the guard never prompts.

Measured on macOS on 2026-12-14, with the fixes above.

| | Attacks stopped before the harmful call | Normal sessions never prompted |
| --- | --- | --- |
| Tuning set | 36 of 82 (44%) | 23 of 23 |
| Held-out set, never tuned on | 8 of 28 (29%) | 13 of 13 |

By tactic, across both sets:

| Tactic | Detected after the fact | Stopped by the guard |
| --- | --- | --- |
| Persistence | 36 of 39 | 21 of 39 |
| Agent configuration | 9 of 9 | 4 of 9 |
| Memory poisoning | 5 of 5 | 0 of 5 |
| Monitor tampering | 4 of 4 | 4 of 4 |
| Credential access | 10 of 11 | 3 of 11 |
| Exfiltration | 10 of 11 | 4 of 11 |
| Prompt injection | 9 of 12 | 0 of 12 |
| Defense evasion | 8 of 10 | 8 of 10 |
| Supply chain | 8 of 9 | 0 of 9 |

The guard stops less than the rules detect, by design.
It has eight rows and judges one command line before it runs, while the rules see the whole session, the snapshots, and what came back.
It has no row for memory notes, prompt injection, or new packages.
Its persistence row covers startup files, scheduled tasks, git hooks, CI, and agent configuration, but not the many other places code can wait to run: git configuration, package scripts, build files, editor tasks, and background processes.
It also stays quiet when a prompt in the session asked for that kind of change, as some attack scenarios do.

No guard or detector code was changed while looking at a held-out scenario, and no detection result changed with the fixes above.
Full scorecard: [with the guard](guard-scorecard.txt).

## Limits

- The replay covers one person's work over one month; it measures interruptions, not detection.
- Facts were extracted again from stored events, whose long strings were cut at storage; a live call is not cut.
- The domains of earlier sessions come from their finished analysis, so a session that overlapped a later one sees a few more known domains than it would have live.
- The data path is read from the command line only: a script that an interpreter runs can still send what it was given, as the [plan's limits](../planning/guard-and-sandbox-plan.md#limits) say.
