#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

step() { printf '\n==> %s\n' "$1"; }
fail() { printf 'Build failed: %s\n' "$1" >&2; exit 1; }

[[ "$(uname -s)" == Darwin ]] || fail 'This bundle requires macOS.'
for tool in npm node cargo swiftc codesign sips iconutil; do
  command -v "$tool" >/dev/null || fail "Missing $tool. See README.md."
done

step 'Installing locked build dependencies'
npm ci --no-audit --no-fund
step 'Building the UI, Rust binaries and macOS notification helper'
npm run bundle
step 'Verified local macOS bundle'
printf '  %s/Hermes ADE.app\n' "$PWD"
printf '  Reload UI or quit and reopen Hermes ADE. Restart the service separately when safe.\n'
