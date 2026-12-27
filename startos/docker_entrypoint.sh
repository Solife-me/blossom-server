#!/bin/bash

set -euo pipefail

cd /app

CONFIG="/data/start9/blossom-config.yml"
if [[ "${1:-}" == "--apple-sandbox" ]]; then
  CONFIG="/data/start9/blossom-apple-sandbox.yml"
fi

if [[ ! -f "${CONFIG}" ]]; then
  echo "Missing rendered StartOS config at ${CONFIG}"
  echo "Open the Blossom Server actions in StartOS and save the configuration once."
  exit 1
fi

export BLOSSOM_REQUIRE_CONFIG=1
# StartOS renders this file from settings. Keep credentials out of console exports.
export BLOSSOM_STARTOS=1
exec deno run -P main.ts "${CONFIG}" "$@"
