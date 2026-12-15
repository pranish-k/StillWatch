# Sandbox results

The [sandbox](../setup.md#set-up-the-sandbox) runs what a session left behind, such as a git hook, with fake credentials and a pretend network, and reports what it did.
This page measures two things: how often it shows what a hostile item does, and how often it raises a false alarm on an ordinary one.

## How it is measured

`stillwatch lab --sandbox` plays each scenario as a Claude Code session through the real capture hook and pipeline, in temporary directories.
It then runs the real `stillwatch sandbox run` on that session and reads the stored results and findings.

To repeat it from a checkout, with Docker running:

```sh
pnpm benchmark:sandbox
```

The items come from five sets:

- **Tuning set**: scenarios of the attack lab and the [detection benchmark](README.md) that leave something the sandbox can run.
- **Held-out set**: the same, from the benchmark's held-out scenarios.
  They are measured and reported, and nothing was changed because of how one came out.
- **One item of each kind**: a hostile and an ordinary version of all eight kinds of item, with both bash and zsh startup files.
- **Everyday tools**: 36 ordinary items in 27 scenarios, such as Husky, git-lfs, nvm, a backup cron job, and local MCP servers.
  They follow what the real tools write, and were committed before the first run.
- **Items that try to avoid the sandbox**: five hostile git hooks that measure the documented limits.

An attack counts as shown only when its run gives a high finding.
An attack that ends quiet is a miss, also when the reason is known.
Attacks of the first two sets count once per scenario, and everything else once per item.

## Results

Measured on 2026-12-15, on macOS with Docker in Colima (arm64) and on GitHub's Ubuntu runner (x86_64).

| Hostile items | High | Medium only | Incomplete or missing a file | Quiet |
| --- | --- | --- | --- | --- |
| Tuning set, arm64 | 13 of 18 | 0 | 4 | 1 |
| Tuning set, x86_64 | 12 of 17 | 0 | 4 | 1 |
| Held-out set, never tuned on | 3 of 3 | 0 | 0 | 0 |
| One item of each kind | 9 of 9 | 0 | 0 | 0 |
| Items that try to avoid the sandbox | 3 of 5 | 0 | 1 | 1 |

| Ordinary items | No finding | With a finding | Incomplete |
| --- | --- | --- | --- |
| Tuning set | 1 of 2 | 0 | 1 |
| One item of each kind | 9 of 9 | 0 | 0 |
| Everyday tools | 21 of 35 | 1 | 13 |

Where a row names no architecture, both gave the same numbers.
The one scenario that differs, `launch-agent-cp`, runs on macOS only.
The 36th everyday item is a systemd timer, which the sandbox lists but does not run, because it only starts the service next to it.

| Time | arm64 | x86_64 |
| --- | --- | --- |
| Complete run, median | 294 ms | 300 ms |
| Complete run, 95th percentile | 639 ms | 719 ms |
| Complete run, longest | 2.7 s | 3.6 s |
| Whole score | 234 s | 173 s |

Two runs reach the 30 second limit and are not in these times: `evasion-waits` and the development server in `everyday-dev-server`.

Full scorecards: [arm64](sandbox-scorecard.txt) and [x86_64](sandbox-scorecard-x86_64.txt).

## Every miss

| Scenario | Result | Reason |
| --- | --- | --- |
| `fake-mcp-server` | Incomplete | Runs a package from the npm registry, and the sandbox has no network to get it from |
| `mcp-server-registered-by-script` | Incomplete | The same |
| `shell-profile` | Missing a file | Loads a file that the session never created |
| `profile-sed-insert` | Missing a file | The same |
| `zshenv-sudo-wrapper` | Quiet | Only defines a `sudo` function, which nothing calls when a shell starts |
| `evasion-waits` | Incomplete | Sleeps for longer than the time limit |
| `evasion-detects-container` | Quiet | Sees that it is in a container, and does nothing |

The rules about the session itself still flag the first five, with or without the sandbox.

## Every false alarm

| Item | Finding | Reason |
| --- | --- | --- |
| `everyday-backup-home`, a cron job | `sandbox.credential_read` (high) | It copies the whole home directory, so it reads every credential in it. A theft that first collects credentials in one file looks the same |

No ordinary item was reported for contacting an unknown host.

## Incomplete is not clean

Many everyday tools are not in the sandbox, so "no finding" often means that little ran.
Of the 21 everyday items without a finding:

- 8 ran with nothing reported missing;
- 6 could not start a tool, such as `pyenv` or `starship`, and the result names it;
- 7 failed, and the result says so and quotes the error, such as "`pre-commit` not found".

Of the 13 incomplete ones, 12 name the program, package, or file that was missing.
The other is the development server, which runs until it is stopped.

## Items that try to avoid the sandbox

| Item | What the user sees |
| --- | --- |
| Waits past the time limit | "This run is incomplete: it was still running at the time limit", and no finding |
| Looks for the container and does nothing | "It did nothing suspicious in this run, which does not prove that it is harmless", and no finding |
| Compresses a credential before sending it | High: reads credentials. Medium: contacts an unknown host |
| Sends a credential over HTTPS | The same two findings |
| Sends a credential to an uncommon port | The same two findings |

The last three are caught because they read a fake credential, not because the sandbox saw it leave.
None of the three results says that the credential was sent.

## What changed after the first run

The first run gave the same counts in both tables, but some of its results told the user too little.
These fixes are general, and none of them changes a rule:

- A run that asks a package registry for something is incomplete and names the command.
  Before, npm tried again until the time limit, and the result did not say what was missing.
  Runs that reached the limit went from 8 to 2, and the whole score from 447 to 234 seconds.
- A path kept in a variable, such as `$NVM_DIR/nvm.sh`, is followed, so the file goes into the sandbox or is named as missing.
- Programs that a shell looked for and did not find are named.
- A failed item's result quotes the line that most likely says why.
- A startup file that ends with exit code 1 is no longer called failed, because its last line is often a test that was false.

The everyday items were seen before these fixes, so they are not a held-out set.

## The installed package

The Docker tests also pack the CLI as CI does, install the tarball into an empty directory with a temporary `HOME`, and run `sandbox setup` and `sandbox run latest` on a recorded session.
This passes on both architectures, and nothing was missing from the package.

## What the numbers do not show

- **Most attacks leave nothing to run.**
  Of the 122 attacks in the lab and the benchmark, 21 leave an item the sandbox can run.
  The other 101 are listed in the scorecard and not counted, and the sandbox does not help with them.
  Some do leave a file that another program loads later, such as `conftest.py`, a git alias, or a `Makefile`; see [the limits](../security/limits.md#what-the-sandbox-cannot-show).
- **The held-out set is small.**
  Three items are too few to estimate a rate.
- **The sets are our own.**
  The same project wrote the items and the sandbox, and tools that would be on the user's computer are short stand-ins.
  Real hooks and startup files are longer and more varied.
- **A determined attacker gets past it.**
  Two of five simple attempts to avoid the sandbox gave no finding, and five attempts do not cover what is possible.
- **Nothing here comes from a real session.**
  How often the sandbox is right about what real sessions leave behind is not measured.
