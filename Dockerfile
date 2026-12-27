# syntax=docker/dockerfile:1

FROM --platform=$BUILDPLATFORM denoland/deno:debian-2.9.9@sha256:e67caa938875cd44bfa65eb1eca61b5a3f8468da63180d0bdbec293523af3458 AS assets
WORKDIR /app
COPY deno.json deno.lock tailwind.config.js ./
COPY public/ ./public/
COPY src/ ./src/
RUN deno task --jobs 1 build

# ─────────────────────────────────────────────────────────────────────────────
# Runtime image
#
# Uses the Debian (glibc) image because several native npm packages (sharp,
# @libsql/client) ship glibc-linked binaries that require libc.so, which is
# absent on Alpine/musl.
#
# The landing page client JS and Tailwind CSS are pre-built into public/ during
# image build so the runtime container serves known-good assets instead of
# relying on startup-time bundling.
# ─────────────────────────────────────────────────────────────────────────────
# The Deno runtime is pinned to a version and digest because Deno compiles its
# TLS trust store into the binary. Deno 2.9.8 is the first release that drops
# the certificate roots whose intermediate CA private keys were compromised in
# October 2026; an older runtime trusts chains an attacker could forge, which
# exposes every outbound TLS connection (mirror fetch, S3, remote libSQL,
# Nostr relays). Bump the tag and digest together when updating Deno.
FROM denoland/deno:debian-2.9.9@sha256:e67caa938875cd44bfa65eb1eca61b5a3f8468da63180d0bdbec293523af3458

WORKDIR /app

# ffmpeg powers video optimization and moderation frame extraction. Python,
# NudeNet, and ONNX Runtime are bundled so moderation is local and does not
# depend on a cloud vision API.
RUN apt-get update && \
  apt-get install -y --no-install-recommends ca-certificates ffmpeg python3 python3-venv && \
  rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/nsfw && \
  /opt/nsfw/bin/pip install --no-cache-dir nudenet==3.4.2

# Copy Deno server source + static assets.
COPY deno.json deno.lock ./
COPY tailwind.config.js ./
COPY main.ts ./
COPY --from=assets /app/public/ ./public/
COPY src/ ./src/
COPY scripts/check-runtime.ts ./scripts/check-runtime.ts
COPY scripts/nsfw_scan.py ./scripts/nsfw_scan.py

# Guard: the base image must ship a Deno new enough to distrust the compromised
# certificate roots. The runtime trust store is compiled into the Deno binary,
# so the operating system CA bundle cannot compensate for an old runtime.
RUN deno run --frozen scripts/check-runtime.ts

# Warm the Deno module cache and pre-build the landing assets.
#
# Step 1: deno cache downloads all JSR/npm module sources declared in deno.json.
#
# Note: @libsql/client's native binary is NOT pre-fetched here — attempting to
# load FFI bindings under QEMU emulation (ARM64 builds on amd64 runners) causes
# illegal instruction crashes. The .so binary will be fetched automatically on
# first use at container runtime, which runs natively on the target architecture.
RUN deno cache --frozen main.ts

# Data volume — SQLite DB and blob storage. Mounted at runtime.
VOLUME ["/app/data"]

EXPOSE 3000

ENTRYPOINT ["deno", "task", "start"]
