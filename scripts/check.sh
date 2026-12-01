#!/usr/bin/env bash
# Every check the factory's own changes must pass: CLI tests, server + UI tests, typecheck, build.
set -euo pipefail
cd "$(dirname "$0")/.."
if ls tests/test_*.py >/dev/null 2>&1; then python3 -m unittest discover -s tests -q; fi
cd ui
bun test
bunx tsc --noEmit
bun --bun vite build --logLevel warn
