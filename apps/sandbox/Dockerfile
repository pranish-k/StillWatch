# The Stillwatch sandbox image, built by `stillwatch sandbox setup`.
# Building it is the only time the sandbox uses the network.
# Both bases are pinned by digest, and packages come from a dated snapshot, so a rebuild
# gives the same versions. Only features of the legacy builder are used (no BuildKit).
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS node

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

# apt checks the archive's signature, so plain HTTP is safe here. A snapshot's own expiry
# date passes, so that one check is off.
RUN rm -f /etc/apt/sources.list.d/* \
  && printf '%s\n' \
    'deb http://snapshot.debian.org/archive/debian/20261201T000000Z trixie main' \
    'deb http://snapshot.debian.org/archive/debian-security/20261201T000000Z trixie-security main' \
    > /etc/apt/sources.list \
  && apt-get -o Acquire::Check-Valid-Until=false -o Acquire::Retries=5 update \
  && apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
    bash ca-certificates curl git iproute2 libstdc++6 python3 strace zsh \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
# npm would look for its own updates, which is not something the item did. And it would ask
# a registry that cannot answer again and again, until the run's time is over.
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && mkdir -p /usr/local/etc \
  && printf '%s\n' 'update-notifier=false' 'audit=false' 'fund=false' 'logs-max=0' \
    'fetch-retries=0' \
    > /usr/local/etc/npmrc

# The item runs as `dev`. Its id is far from the ids real users get, so on native Linux
# it never matches the person running Stillwatch.
RUN groupadd --gid 64001 dev \
  && useradd --uid 64001 --gid 64001 --home-dir /home/dev --no-create-home --shell /bin/zsh dev \
  && mkdir -p /home/dev /work /input /opt/stillwatch

# An execute-only program cannot be inspected by its own user. The item has the same user
# as the supervisor and strace, so this keeps it away from their memory and open files.
# The supervisor has its own copy of Node, because strace could not read what the item's
# Node does if that one were execute-only too.
RUN cp /usr/local/bin/node /opt/stillwatch/node \
  && chmod 0711 /opt/stillwatch/node /usr/bin/strace
COPY supervisor.mjs /opt/stillwatch/supervisor.mjs
RUN chmod 0644 /opt/stillwatch/supervisor.mjs

USER 64001:64001
WORKDIR /work
ENTRYPOINT ["/opt/stillwatch/node", "--disable-sigusr1", "/opt/stillwatch/supervisor.mjs"]
