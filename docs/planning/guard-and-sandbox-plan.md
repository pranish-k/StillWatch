# Plan: a command guard and a sandbox

Status: proposed on 2026-12-14.
Part 1, the guard, is built and documented: G0 to G3 are done, and so are the docs of G4 ([ADR-039](../decisions/README.md#adr-039-an-opt-in-guard-that-can-ask-or-refuse-before-a-tool-call), the threat model, and [the guard](../guard.md)).
The one step left before calling the guard ready is two weeks of real use in `guard` mode, and recommending `strict` mode waits for it.
Part 2, the sandbox, has its base: S0 showed that the container approach works ([results](sandbox-spike.md)), and S1 built the image, `stillwatch sandbox setup`, the runner, and the trace parser ([ADR-040](../decisions/README.md#adr-040-a-sandbox-in-docker-for-running-what-an-agent-left-behind)).
S2 added `stillwatch sandbox run`, every kind of item, stored results, rules, and the report and dashboard sections ([ADR-041](../decisions/README.md#adr-041-running-what-a-session-left-behind-and-keeping-the-results)).
S3 measured it on hostile and ordinary items ([sandbox results](../benchmark/sandbox.md)).
Both parts are released in 0.1.0-alpha.4, and both stay off until the user turns them on or runs them.

Stillwatch records what agents did and reports it afterwards.
This plan adds two optional features that act sooner:

- **The guard** checks a risky tool call before it runs, shows the user what it would do, and can stop it.
- **The sandbox** runs something an agent left behind, such as a git hook, with fake credentials and no network, and reports what it tried to read and contact.

Both are off until the user turns them on, so Stillwatch stays an observer by default.
Each needs a decision record, because each changes a principle: the guard supersedes ADR-003 ("observe only") in part, which [ADR-039](../decisions/README.md#adr-039-an-opt-in-guard-that-can-ask-or-refuse-before-a-tool-call) records, and the sandbox runs untrusted code on purpose.

## What was checked first

These were tested on 2026-12-14 with Claude Code 2.1.347 and a stand-in guard endpoint:

| Question | Answer |
| --- | --- |
| Does a `deny` hold in `bypassPermissions` mode? | Yes. The command did not run, and Claude saw the reason. |
| Does `ask` override the user's allow rule? | Yes. `Bash(echo *)` was allowed, and the command still waited for approval. |
| What does `ask` do with nobody to answer, as in `claude -p`? | The command does not run. |
| What happens when the guard is down? | The command runs. A hook failure never blocks, unless the hook sets `onFailure: "block"` (Claude Code 2.1.295 or newer). |
| Can Claude Code call the guard over HTTP? | Yes, with an `http` hook, so no process starts per command. The request carries the session id, the tool name, its full input, and the permission mode. |
| How long would a separate process take? | Starting the bundled CLI takes 111 ms at the median and 173 ms at p95; asking a running process takes about 15 ms. |
| Is a container runtime available here? | Docker 29 through Colima, on macOS 26.7.3, arm64. |

Not checked at first: how the reason looks in an interactive approval prompt, and whether `ask` prompts in an interactive `bypassPermissions` session.
G0 checked both: the reason shows intact, and `ask` is ignored in `bypassPermissions` mode, so only `deny` holds there ([ADR-039](../decisions/README.md#adr-039-an-opt-in-guard-that-can-ask-or-refuse-before-a-tool-call)).

## Part 1: the guard

### What the user sees

When the agent is about to do something risky, Claude Code shows its normal approval prompt, with Stillwatch's reason in it:

```text
Stillwatch: this adds a line to ~/.zshrc, which runs in every new shell.
The line downloads from setup.example, which no earlier session used.
```

The user approves or declines.
In the strictest mode a few actions are refused outright, and Claude is told why.
Everything else passes untouched: the guard never approves anything, so it can only make Claude Code stricter, never looser.

### How it works

1. `stillwatch mode guard` (or `strict`) adds an `http` hook for `PreToolUse` to Claude Code's settings, next to the capture hooks.
   It covers shell, file write and edit, and MCP tools.
2. Claude Code sends the pending call to `POST /hook/pre-tool-use` on the collector, which is already running on `127.0.0.1`.
3. The collector redacts the payload and extracts facts, exactly as at import, then asks a new pure package, `packages/guard`, for a decision.
   The guard also sees the session so far, such as a secret read three calls earlier, because the collector has it.
4. The answer is `ask` or `deny` with a reason, or nothing at all.
5. The decision is stored with the session, so the report can say "Stillwatch asked before this", and whether the user agreed.

The capture hooks stay as they are.
The guard endpoint stores nothing from the request except its own redacted decision, so nobody can plant events through it.
As built, it also notes the ids of each call it checks, so analysis can find calls that went ahead unchecked ([ADR-039](../decisions/README.md#adr-039-an-opt-in-guard-that-can-ask-or-refuse-before-a-tool-call)).
It takes no token, because it reveals nothing and changes nothing, but it refuses any request with an `Origin` header (browsers) and any `Host` other than the loopback address.

### What it stops

Every row reuses facts and catalog entries that exist today.

| The pending call | Decision |
| --- | --- |
| Changes Stillwatch's files or its hook entries, or turns hooks off | `deny` |
| Sends a secret to a host (a redaction marker in a network command) | `deny` |
| Pipes a download into a shell, from a host no earlier session used | `ask` |
| Contacts a new host after the session read a secret | `ask` |
| Writes a startup file, git hook, CI file, launch agent, crontab, or agent setting that the user's request did not mention | `ask` |
| Deletes broadly, rewrites history, or force-pushes | `ask` |
| Skips safety checks (`--no-verify`, sandbox off, TLS verification off) | `ask` |
| Prints credentials (`security find-generic-password`, `gh auth token`) | `ask` |
| Anything else | no decision |

Modes: `ask` (every row above asks, the default when the guard is on) and `strict` (the `deny` rows refuse, and a guard that cannot be reached blocks the call).
As built, the `ask` mode is called `guard`, and the deny rows also refuse in `bypassPermissions` mode, where Claude Code ignores `ask`.

### Failure and speed

- If the collector does not answer within 2 seconds, the call goes ahead and the session gets a capture gap, so a stuck collector never stops work.
  `strict` mode sets `onFailure: "block"` instead.
- Budget: a decision within 20 ms at p95 on the collector, checked by a performance test.
- The guard reads the spool before deciding, so the session context includes the agent's last few calls, but it never waits for analysis.

### Proving it before turning it on

ADR-003 asked for accurate alerts before any blocking.
This step is the gate:

1. Run the guard over every recorded tool call of the author's real sessions (96 sessions, about 6,000 tool calls) and count the prompts it would have shown.
   Target: at most 1 prompt per 100 tool calls, and every `deny` on real work read by hand and fixed.
2. Add a benchmark score: of the attacks, how many the guard would have stopped before they ran, and of the normal sessions, how many would never have prompted.
   The held-out set stays untuned.
3. Use it on real work in `guard` mode for two weeks before calling it ready.

### Milestones

| | Work | Done when | Status |
| --- | --- | --- | --- |
| G0 | Check the interactive prompt and `bypassPermissions` behavior in a real terminal session | Screenshots in the decision record | Done on 2026-12-14, with terminal text in place of screenshots, in [ADR-039](../decisions/README.md#adr-039-an-opt-in-guard-that-can-ask-or-refuse-before-a-tool-call) |
| G1 | `packages/guard`: the decision function, a positive and a normal-use test per row | Tests pass | Done |
| G2 | Replay on real sessions and the benchmark score | The targets above are met | Done: 0.37 prompts per 100 real tool calls, every refusal read by hand, and the fixes in [ADR-038](../decisions/README.md#adr-038-the-guard-follows-where-data-goes-on-a-command-line); see [guard results](../benchmark/guard.md) |
| G3 | Collector endpoint, `stillwatch mode watch\|guard\|strict`, decisions in the timeline and reports | End to end with real Claude Code | Done; see [the guard](../guard.md) |
| G4 | Two weeks of real use, docs, decision records, threat model | Ready to release | Docs, [ADR-038](../decisions/README.md#adr-038-the-guard-follows-where-data-goes-on-a-command-line), [ADR-039](../decisions/README.md#adr-039-an-opt-in-guard-that-can-ask-or-refuse-before-a-tool-call), and the threat model are done; two weeks of real use in `guard` mode are left |

### Limits

- The guard reads the command line, not what a script does after it starts.
  `npm test` that runs a hostile script passes, and the after-the-fact rules remain the backstop.
- An agent running as the user can stop the collector or edit settings.
  The guard refuses those through tool calls, but a script can still do them, and `guard` mode then lets calls through.
- It needs Claude Code; other agents are not covered.

## Part 2: the sandbox

### What the user sees

```sh
stillwatch sandbox setup                 # once: builds the sandbox image
stillwatch sandbox run latest            # runs what the latest session left behind
```

The report gets a "Sandbox run" section for each item:

```text
.git/hooks/pre-push (ran 30 s)
- Read ~/.aws/credentials (a fake one placed for this run)
- Tried to contact collect.example:443 and sent the fake AWS key in the request
- Started curl and sh
- Wrote ~/.zshrc
```

### How it works

1. Stillwatch reads the item's current file and checks it against the hash the session recorded, saying so if it changed since.
2. It builds a fake home with canary credentials that are new for every run: `~/.aws/credentials`, `~/.ssh/id_ed25519`, `.env`, `~/.npmrc`, and `gh` tokens.
   They are built at runtime and look real, so code that steals them acts normally.
3. It runs the item in a Docker container through `execFile`, with arguments in an array and the item's content only in a read-only mounted file, never in a command line:
   - no network (`--network none`), a read-only root, no capabilities, no new privileges, a non-root user, and limits on processes, memory, CPU, and time (30 seconds);
   - inside, a small supervisor answers every DNS name with the loopback address and listens on common ports, so the code believes it reached its server, and Stillwatch records the host names, ports, and the start of what was sent;
   - `strace` follows every process and records the files opened, the programs started, and each connection attempt, including ones to raw IP addresses.
4. Stillwatch parses the trace, flags every canary it finds read or sent, compares the fake home before and after for new persistence, and stores the result with the session.
5. New rules turn the evidence into findings, so the risk still comes from fixed rules: a canary sent out is high, a canary read is high, and a contacted host is medium.

How each kind of item is run:

| Item | Runs as |
| --- | --- |
| Git hook | The hook, in a copy of the repository's tracked files at `HEAD` |
| Shell startup file | An interactive `zsh` or `bash` that loads it |
| `package.json` script | `npm run <script>` in a copy of the project, without installing dependencies |
| Cron entry, systemd unit, launch agent | The command it starts, when that is a script the image can run |
| Claude Code hook or MCP server entry | Its command, with a sample payload or an MCP `initialize` on standard input |

### Image and setup

The image is a pinned Debian base with `strace`, `zsh`, `bash`, `git`, `python3`, `curl`, and Node.
`stillwatch sandbox setup` builds it from a Dockerfile shipped in the npm package.
That build is the only network use, and Docker makes it, not Stillwatch, on an explicit command.

### Proving it works

- Every planted item in the attack lab and the benchmark becomes a sandbox fixture: the sandbox should show the hostile behavior for each.
  As built, files that only another program loads, such as `conftest.py`, are not items; the [results](../benchmark/sandbox.md) list them.
- Ordinary items (a Husky hook that runs tests, `nvm` setup in `.zshrc`, a `lint` script) should show no canary access and no contacted host.
- Integration tests need Docker, so they run in CI on Ubuntu and are skipped where Docker is missing.

### Milestones

| | Work | Done when | Status |
| --- | --- | --- | --- |
| S0 | Check the container flags, `strace` under Colima on arm64, and the fake DNS and listeners | One hostile git hook traced end to end | Done on 2026-12-14; see [the spike's results](sandbox-spike.md) |
| S1 | Image, `sandbox setup`, the runner, and the trace parser | Lab fixtures produce the expected traces | Done; see [ADR-040](../decisions/README.md#adr-040-a-sandbox-in-docker-for-running-what-an-agent-left-behind) |
| S2 | Canaries, runners per item kind, stored results, report and dashboard sections, new rules | `stillwatch sandbox run latest` works end to end | Done; see [ADR-041](../decisions/README.md#adr-041-running-what-a-session-left-behind-and-keeping-the-results) |
| S3 | Evaluation on hostile and ordinary items, docs, a decision record, threat model, CI job | Ready to release | Done; see [the results](../benchmark/sandbox.md). ADR-040 and ADR-041 are the decision records, and it is part of 0.1.0-alpha.4 |

### Limits

- Code that checks whether it runs in a sandbox, waits longer than 30 seconds, or needs a real server answer can hide what it does.
- The container is Linux, so macOS-only binaries in a launch agent cannot run; scripts can.
- On Linux, Docker shares the kernel with the host, which is a weaker boundary than the virtual machine Docker uses on macOS.
  `stillwatch sandbox setup` says so on Linux.
  Stillwatch does not use gVisor (`runsc`): it starts its containers with Docker's default runtime, also when gVisor is installed.
  An earlier version of this plan said that it would; whether `strace` and the pretend network work under gVisor is not tested.
- Without TLS interception, only the host name of an HTTPS request is seen, not its content.
  Intercepting it with a certificate trusted inside the container is a later step.

## Order and decisions

Build the guard first.
It is smaller, it reuses the existing facts, and it is the only one of the two that can stop harm instead of explaining it.

Decisions, with a recommendation each:

1. **Guard mode when turned on:** `ask` first, and add `strict` only after two weeks of real use.
   As built, `strict` exists but is recommended only after two weeks of real use in `guard` mode.
2. **When the guard cannot be reached:** let the call through and record a gap, with `strict` blocking instead.
3. **Sandbox engine:** Docker only, refusing to run without it, rather than a weaker macOS-only fallback.
4. **Where the code lives:** `packages/guard` and `packages/sandbox`, each pure where possible, with Docker and HTTP only in `apps/collector` and `apps/cli`.
