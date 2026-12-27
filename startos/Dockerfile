# syntax=docker/dockerfile:1

FROM --platform=$BUILDPLATFORM denoland/deno:debian-2.9.9@sha256:e67caa938875cd44bfa65eb1eca61b5a3f8468da63180d0bdbec293523af3458 AS assets
WORKDIR /app
COPY deno.json deno.lock tailwind.config.js ./
COPY public/ ./public/
COPY src/ ./src/
RUN deno task --jobs 1 build

# The Deno runtime is pinned to a version and digest because Deno compiles its
# TLS trust store into the binary. Deno 2.9.8 is the first release that drops
# the certificate roots whose intermediate CA private keys were compromised in
# October 2026; an older runtime trusts chains an attacker could forge, which
# exposes every outbound TLS connection (mirror fetch, S3, remote libSQL,
# Nostr relays). Bump the tag and digest together when updating Deno.
FROM denoland/deno:debian-2.9.9@sha256:e67caa938875cd44bfa65eb1eca61b5a3f8468da63180d0bdbec293523af3458

WORKDIR /app

RUN apt-get update && \
  apt-get install -y --no-install-recommends ca-certificates ffmpeg python3 python3-venv && \
  rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/nsfw && \
  /opt/nsfw/bin/pip install --no-cache-dir nudenet==3.4.2

COPY deno.json deno.lock ./
COPY tailwind.config.js ./
COPY main.ts ./
COPY --from=assets /app/public/ ./public/
COPY src/ ./src/
COPY scripts/check-runtime.ts ./scripts/check-runtime.ts
COPY scripts/nsfw_scan.py ./scripts/nsfw_scan.py
COPY startos/docker_entrypoint.sh /usr/local/bin/docker_entrypoint.sh

RUN chmod +x /usr/local/bin/docker_entrypoint.sh

# Guard: the base image must ship a Deno new enough to distrust the compromised
# certificate roots. The runtime trust store is compiled into the Deno binary,
# so the operating system CA bundle cannot compensate for an old runtime.
RUN deno run --frozen scripts/check-runtime.ts

RUN deno cache --frozen main.ts

VOLUME ["/data"]

EXPOSE 3000

ENTRYPOINT ["/usr/local/bin/docker_entrypoint.sh"]
