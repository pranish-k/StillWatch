# SPIKE CODE (milestone S0). Not shipped, not in the npm package.
# Both bases are pinned by digest. This build is the only network use.
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS node

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git libstdc++6 python3 strace zsh \
  && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# Execute-only programs run as "not dumpable", so the item, which has the same
# user, cannot open their files through /proc or attach to them. The supervisor
# gets its own copy of Node, because strace could not read a Node the item runs
# if that one were execute-only too.
RUN mkdir /opt/spike && cp /usr/local/bin/node /opt/spike/node \
  && chmod 0711 /opt/spike/node /usr/bin/strace
COPY supervisor.mjs /opt/spike/supervisor.mjs
ENTRYPOINT ["/opt/spike/node", "/opt/spike/supervisor.mjs"]
