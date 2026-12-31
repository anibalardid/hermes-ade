#!/usr/bin/env bash
set -euo pipefail

step() { printf '\n==> %s\n' "$1"; }

# Keep the full check independent of optional local test modes.
unset ADE_REAL_HERMES ADE_SCREENSHOTS ADE_WEBKIT CARGO_TARGET_DIR
export CI=true

step 'Formatting'
prettier --check 'ui/**/*.{js,css,html}' 'tests/*.test.js' 'macos/*.mjs'
cargo fmt --check

step 'Build the embedded UI and test the service'
npm run build
cargo test --locked
python3 -B -W error::ResourceWarning -m unittest discover -s tests -p 'test_*.py'
cargo build --locked --bins

step 'Browser tests: Chromium'
playwright install chromium webkit
node --test --test-reporter=spec tests/*.test.js

step 'Browser tests: WebKit'
ADE_WEBKIT=1 node --test --test-reporter=spec tests/*.test.js

step 'Build, sign and verify a temporary macOS bundle'
cargo build --locked --release --bins
node macos/bundle.mjs --check
step 'All checks passed'
