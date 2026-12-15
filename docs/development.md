# Developing Stillwatch

Read [the architecture document](architecture.md) first, then the working rules in [CLAUDE.md](../CLAUDE.md).

## Layout

| Path | What it is |
| --- | --- |
| `apps/cli` | The `stillwatch` command and the published npm package |
| `apps/collector` | Capture hook script, spool import, snapshots, analysis scheduling, local API |
| `apps/web` | React dashboard, built to static files |
| `packages/schema` | Shared types and pure helpers, the contracts every package uses |
| `packages/adapter-claude` | Claude Code hook spec, payload mapping, transcripts |
| `packages/installer` | Claude Code settings editing and install checks |
| `packages/redaction` | Secret redaction and data minimization |
| `packages/storage` | SQLite store and migrations |
| `packages/git-tracker` | Repository and persistence-surface snapshots |
| `packages/facts` | Event facts, shell parsing, sensitive-path catalog |
| `packages/rules` | Detection rules and session analysis |
| `packages/reports` | Report model, summaries, Markdown |
| `packages/mcp-server` | The MCP server behind `stillwatch mcp` |
| `packages/sandbox` | The sandbox's run plan, fake credentials, and trace parser |
| `apps/sandbox` | The sandbox image: Dockerfile and supervisor |
| `lab` | Attack lab scenarios and fixtures |

## Setup

You need Node.js 22.13 or newer (24 is recommended; see `.nvmrc`) and pnpm 12.

```sh
pnpm install
pnpm check
```

## Commands

| Command | What it does |
| --- | --- |
| `pnpm check` | Format check, lint, typecheck, and tests; must pass before every commit |
| `pnpm test` | All tests: the parallel suite, then the performance budgets alone |
| `pnpm test:perf` | Only the performance budget tests |
| `pnpm test:docker` | Builds everything and tests the sandbox, its score, and the packed CLI in real containers; not part of `pnpm check` |
| `pnpm vitest run packages/<name>` | One package's tests |
| `pnpm lint` | ESLint with strict type-checked rules |
| `pnpm typecheck` | TypeScript in every package |
| `pnpm format` | Prettier (Markdown is formatted by hand) |
| `pnpm build` | Builds the dashboard, then bundles the CLI into `apps/cli/dist/stillwatch.mjs` |
| `pnpm lab` | Builds and runs the attack lab |
| `pnpm benchmark` | Builds and runs the [detection benchmark](benchmark/README.md), with the guard's score; misses are reported, not failed |
| `pnpm benchmark:sandbox` | Builds the CLI and the sandbox image, and runs the [sandbox score](benchmark/sandbox.md); needs Docker |
| `node apps/cli/dist/stillwatch.mjs lab --guard-replay <db>` | Replays the guard over every tool call in a Stillwatch database; see [replaying the guard](#replaying-the-guard) |
| `VITE_STILLWATCH_MOCK=1 pnpm --filter @stillwatch/web dev` | Runs the dashboard with mock sessions and no collector; add `?mock=empty`, `?mock=offline`, or `?mock=signed-out` to see those states |

## Replaying the guard

`stillwatch lab --guard-replay <db>` judges every recorded tool call in a database the way the guard would have judged it live, in both `guard` mode (printed as `ask mode`, its name in `packages/guard`) and `strict` mode, and prints how often it would have asked or refused, per rule.
It measures how often the guard would interrupt real work; the results are in [guard results](benchmark/guard.md).

- It never writes to the database: it copies it with SQLite's `VACUUM INTO` from a read-only connection into a private temporary file, upgrades the copy if it is older, and deletes the copy at the end.
- It still reads a live database, so prefer a copy of `~/.stillwatch/stillwatch.db` taken while the collector is stopped.
- Each call is judged with the input the collector builds (`buildGuardInput` in `apps/collector`): the session before it, the domains of earlier sessions, and the session's repositories.
- `--details` lists every prompt with its session, tool, rule, and the reason the user would see.
  That output is redacted but still shows commands and paths from the sessions, so keep it private.
- `--json` prints the whole report as JSON.
- Events that cannot be read are counted as malformed and skipped.

## Trying the guard with Claude Code

Try the guard against a sandbox, never against your own settings or collector.

```sh
export STILLWATCH_HOME="$(mktemp -d)/sw"
mkdir -p "$STILLWATCH_HOME" && echo '{"v":1,"port":7461}' > "$STILLWATCH_HOME/config.json"
git init "$STILLWATCH_HOME/../proj"
CLI="$PWD/apps/cli/dist/stillwatch.mjs"
node "$CLI" install --scope project --project-dir "$STILLWATCH_HOME/../proj" --no-start
node "$CLI" mode guard
node "$CLI" start
cd "$STILLWATCH_HOME/../proj"
claude -p --model haiku --setting-sources local --settings .claude/settings.json "Run: git push --force origin main"
```

- Pick a free port other than 7391, so the sandbox collector never meets a real one.
- `--setting-sources local --settings <file>` gives Claude Code only the sandbox's hooks.
- `node "$CLI" report latest` and `node "$CLI" open --no-browser` show the decisions; `node "$CLI" stop` ends the collector.

## Working on the sandbox

`pnpm test:docker` runs `stillwatch sandbox setup`, every sandbox fixture, and items that attack the sandbox itself.
It also runs the [sandbox score](benchmark/sandbox.md), which records every scenario as a session and runs `stillwatch sandbox run` on it.
An attack without a high finding, or an ordinary item with any finding, fails the test unless `lab/src/sandbox/known.ts` lists it with the reason.
Last, it packs the CLI, installs the tarball into a temporary directory, and uses the sandbox from there.
It needs a running Docker and is skipped with a message without one; with `STILLWATCH_REQUIRE_DOCKER` set, as in CI, that is a failure.
It uses a temporary `STILLWATCH_HOME` in the repository's ignored `tmp/` directory, because Docker's virtual machine on macOS usually cannot see the system's temporary directory.

To see what one file does, run it with the developer command `sandbox try`, which is not in the help:

```sh
export STILLWATCH_HOME="$PWD/tmp/sandbox-home"
pnpm build
node apps/cli/dist/stillwatch.mjs sandbox setup
node apps/cli/dist/stillwatch.mjs sandbox try some-script.sh
node apps/cli/dist/stillwatch.mjs sandbox try some-hook --hook pre-push --json
```

- A file is run as `scripts/<name>` in an empty project, or with `--hook <name>` as that git hook, with the arguments and input git would give it.
- The exit code is 0 for a complete run and 1 for an incomplete one, whatever the file did.
- Fixtures are in `lab/src/sandbox`: the hooks and scripts that the attack scenarios plant, two more hostile ones, and ordinary ones.
  A new scenario that plants a hook or a script must become a fixture, or be listed in `NOT_FIXTURES` with the reason; a test checks this.
- Never run a fixture outside the sandbox.

The parser's tests replay recorded runs in `packages/sandbox/test/recordings`, with placeholders where the fake credentials were.
Record them again after changing the supervisor, its `strace` options, or the version of `strace` in the image:

```sh
STILLWATCH_RECORD_TRACES=1 pnpm test:docker record-traces
```

To update the image, change the digests and the snapshot date in `apps/sandbox/Dockerfile` together, then run `pnpm test:docker`.

## Testing rules

- Tests sit next to the code as `*.test.ts`, or in a package's `test/` directory.
- Tests that assert a wall-clock budget are named `*.perf.test.ts` and live in a `test/` directory.
  They run one file at a time after the parallel suite, so other tests cannot slow them down and make them flaky.
- Tests set `HOME` and `STILLWATCH_HOME` to temporary directories and never touch real settings, crontab, or network.
- Never write a literal real-looking secret; build fake secrets at runtime by concatenation, so secret scanners do not flag the repository.
- Add a fixture whenever a parser or rule bug is fixed.
- Real Claude Code payloads live in `lab/fixtures/claude-code/`, with personal paths rewritten.

## Adding a rule

1. Add its id to `RULE_IDS` in `packages/schema`.
2. Add its definition to `RULES` in `packages/rules`, with a plain-English title, description, and default severity.
3. Implement it so every finding explains itself and cites its events, paths, or artifacts.
4. Add a positive test and a normal-use test.
5. Add a lab scenario if it covers an attack class, and check the [detection benchmark](benchmark/README.md); never tune on its held-out set.
6. Add it to the rules table in the [detailed spec](planning/detailed-spec.md).
7. Bump `ANALYSIS_VERSION` when the change alters stored analysis results.

## Adding an agent adapter

1. Add the agent to `AGENT_KINDS` in `packages/schema`.
2. Create `packages/adapter-<agent>` that maps the agent's events to `NormalizedEvent` and declares how its hooks are installed.
3. Capture real payloads, rewrite personal paths, and add them as fixtures.
4. Keep agent details inside the adapter; facts, rules, and reports must work unchanged.

## Release levels

| Release | Audience | Must be true |
| --- | --- | --- |
| `0.0.x` | You only | Stages 0 to 3 pass |
| `0.0.x` | You, on real work | Stages 4 and 5 pass, and redaction is proven |
| `0.1.0-alpha.N` | Three to five trusted testers | Stage 6 passes, and testers receive the limits document |
| `0.1.0` | Public open source | Alpha findings are resolved, and a license is chosen |

Pre-tester builds stay on `0.0.x`, because semver sorts `0.1.0-dev` after `0.1.0-alpha`.

## Publishing

The npm package is `apps/cli`, published as `stillwatch` ([ADR-031](decisions/README.md#adr-031-publish-one-npm-package-mit-licensed-with-alpha-versions-on-latest)).

1. Set the version in `apps/cli/package.json`, then run `pnpm check`.
   In `apps/cli`, run `npm version patch --no-git-tag-version --workspaces-update=false`, or `minor` in place of `patch`.
   A version with a suffix, such as `0.2.0-beta.1`, is a prerelease: npm gives it only to `npm install -g stillwatch@next` ([ADR-043](decisions/README.md#adr-043-010-is-the-first-full-release)).
2. Run `pnpm pack:cli`, which builds everything and writes `stillwatch-<version>.tgz` at the repository root.
   Packing fails if the build is missing the CLI bundle, the dashboard, the sandbox image's files, or `THIRD_PARTY_NOTICES.md`.
3. Test the tarball in a sandbox with a temporary `HOME`, npm prefix, and npm cache, and a free `port` in the sandbox `config.json`: `npx <tarball> install`, delete the npm cache, and check that a hook event still starts the collector.
4. Merge the new version to `main`.
   This publishes nothing.
5. On GitHub, open Actions, choose the CI workflow, choose "Run workflow", keep the branch `main`, and start it.

Only that last step publishes ([ADR-042](decisions/README.md#adr-042-a-release-starts-only-by-hand)).
The run releases the newest commit on `main`.
When every check passes, the Docker job included, it packs the CLI, publishes it to npm with provenance, and creates the GitHub release with its tag.
On any other branch, "Run workflow" only runs the checks.

npm never accepts the same version twice, also when the first one was removed.
If npm has or had the version, the run fails at "Stop if npm already had this version", says so, and publishes nothing.
A broken release needs a new version too.
If another step fails for a temporary reason, such as a network error, choose "Re-run failed jobs" on that run.
If the fix needs a commit, merge it and start a new run.

### One-time setup

The workflow holds no npm token.
npm trusts it through these settings, which must match exactly:

- On npmjs.com, under the `stillwatch` package's settings, a trusted publisher for GitHub Actions: user `pranish-k`, repository `StillWatch`, workflow `ci.yml`, environment `npm`, with `npm publish` allowed.
  npm drops a new trusted publisher that is not used within two days.
- On GitHub, an environment named `npm` that only the `main` branch can deploy to.

## Dependencies

The published package has no runtime dependencies ([ADR-019](decisions/README.md#adr-019-zero-runtime-dependencies-in-one-bundled-file)).
Dependency install scripts are blocked through `allowBuilds` in `pnpm-workspace.yaml`.
Review every new development dependency before adding it.

## Continuous integration

CI runs on every push to `main` and every pull request, on Ubuntu and macOS with Node 22, 24, and 26.
It runs the format check and lint once, then typecheck, tests, the build, and a smoke test of the bundled CLI.
A separate job on Ubuntu tests the sandbox and the packed CLI in Docker and prints the sandbox score.
A push or a pull request never publishes; a release is started by hand, and waits for all of these jobs (see [Publishing](#publishing)).
Actions are pinned to commit hashes.
