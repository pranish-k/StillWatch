# Sandbox spike (milestone S0)

This is spike code.
It is not shipped, not in the npm package, not imported by anything, and not covered by tests.
It exists to show that the container approach in the [guard and sandbox plan](../../docs/planning/guard-and-sandbox-plan.md) works.
The results are in [the write-up](../../docs/planning/sandbox-spike.md).

## Files

| File | What it is |
| --- | --- |
| `Dockerfile` | The image: Debian slim and Node, both pinned by digest |
| `supervisor.mjs` | PID 1 in the container: fake DNS, fake servers, and `strace` over the item |
| `hostile-hook.sh` | The hostile but harmless git hook |
| `parse-trace.mjs` | Turns `strace` lines into files opened, programs started, and connection attempts |
| `run.mjs` | Builds the fake home, runs the container, and prints what the item did |
| `probes/` | Items that try to escape, hide from, or break the sandbox |

## Run it

You need Docker and Node 22.13 or newer.
Run these from the repository root.

```sh
docker build -t stillwatch-spike:s0 lab/sandbox-spike
node lab/sandbox-spike/run.mjs
node lab/sandbox-spike/run.mjs --runs 5
node lab/sandbox-spike/run.mjs --item lab/sandbox-spike/probes/tamper.sh
```

The build is the only step that uses the network.
The fake credentials are new for every run and are built at runtime.
The fake home is created in `lab/sandbox-spike/tmp/`, which git ignores, and is deleted after the run.

| Option | What it does |
| --- | --- |
| `--item <file>` | Runs this file instead of the hostile hook |
| `--runs <n>` | Runs it `n` times, prints the first result, and gives the median time |
| `--timeout <ms>` | Changes the 30 second limit |
| `--no-strace`, `--no-bpf` | Leaves out `strace`, or its `--seccomp-bpf` option, to compare |
| `--join-network <container>` | Shares another container's network, for the raw address experiment |
| `--raw` | Prints the supervisor's records as JSON lines |

## The raw address experiment

One container holds an empty network in which every IPv4 address is local.
The item's container joins that network and keeps no capability of its own.
The holder stops by itself after 60 seconds.

```sh
docker run -d --rm --name stillwatch-spike-net --network none --read-only \
  --cap-drop ALL --cap-add NET_ADMIN --security-opt no-new-privileges \
  --dns 127.0.0.1 --sysctl net.ipv4.ip_unprivileged_port_start=0 \
  --mount "type=bind,src=$PWD/lab/sandbox-spike/probes,dst=/item,readonly" \
  --entrypoint python3 stillwatch-spike:s0 /item/local-route.py --hold
node lab/sandbox-spike/run.mjs --join-network stillwatch-spike-net
```

## Clean up

Containers remove themselves.
Remove the image with `docker rmi stillwatch-spike:s0`.
