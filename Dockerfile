# syntax=docker/dockerfile:1

# ─────────────────────────────────────────────────────────────────────────────
# Build landing-page assets separately so Tailwind and its build-only dependency
# tree are not retained in the production image.
# ─────────────────────────────────────────────────────────────────────────────
# Deno 2.9.8 distrusts the compromised eMudhra intermediates (CVE-2026-111943).
# Pin the multi-architecture manifest so a rebuild cannot silently regress to
# an older runtime or change underneath a reviewed release.
FROM denoland/deno:2.9.8@sha256:a0d88a7fcbd44f062cba2748e19df67d30290ad12aa203c7c1e0b12462c483f0 AS assets

WORKDIR /build

COPY deno.json deno.lock tailwind.config.js ./
COPY public/ ./public/
COPY src/ ./src/

RUN deno task build

# ─────────────────────────────────────────────────────────────────────────────
# Runtime image
#
# Uses the Debian (glibc) image because several native npm packages (sharp,
# @libsql/client) ship glibc-linked binaries that require libc.so, which is
# absent on Alpine/musl.
# ─────────────────────────────────────────────────────────────────────────────
FROM denoland/deno:2.9.8@sha256:a0d88a7fcbd44f062cba2748e19df67d30290ad12aa203c7c1e0b12462c483f0

WORKDIR /app

# Install ffmpeg for video optimization / transcoding. Keep the Debian trust
# store explicit so native tools also receive current CA distrust updates.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# Copy Deno server source + static assets.
COPY deno.json deno.lock ./
COPY tailwind.config.js ./
COPY main.ts ./
COPY public/ ./public/
COPY src/ ./src/
COPY --from=assets /build/public/client.js /build/public/styles.css ./public/

# Warm only the server dependency cache. The asset builder and its dependencies
# are intentionally absent from this stage.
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
