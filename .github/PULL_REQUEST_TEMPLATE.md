<!--
Every pull request needs an existing issue. A PR with an empty "Issue" field is
closed without review, whatever the size. Read CONTRIBUTING.md before filling
this in.
-->

## Issue

Closes #

<!-- Only issues that exist and, for features or refactors, carry the `accepted`
label. Write "fixes #123" or "refs #123" if the PR does not close it. -->

## What this changes

<!-- Two or three sentences. What behaviour is different after this PR. -->

## Why

<!-- The reason from the issue, not a restatement of the diff. -->

## How it was verified

<!--
Commands you ran and what they returned. The macOS version and the install type
(local Hermes or SSH) matter here. Paste the actual output, not "tests pass".
-->

```sh
npm run build
npm test
cargo test
```

## Screenshots

<!-- Required for any visible change: before and after, or a short recording.
Write "not visible" for backend-only changes. -->

## Checklist

- [ ] The linked issue exists and, for a feature or refactor, is labelled `accepted`.
- [ ] The diff is one concern: no reformatting, no unrelated renames, no bundled dependency bumps.
- [ ] `npm run build`, `npm test` and `cargo test` pass on macOS.
- [ ] `cargo fmt --check` and `npx prettier --check 'ui/**/*.{js,css,html}'` pass.
- [ ] Behaviour changes update `README.md` and, when the contract moves, `docs/specification.md`.
- [ ] New user-visible strings go through `L(en, es)`, in English and Spanish.
- [ ] Any change to the persisted state shape bumps `VERSION` in `src/lib.rs` and includes a migration.
- [ ] No secret, no real workspace state and no personal path in the diff, the fixtures or the screenshots.
- [ ] New files belong in the repository (`dist/`, `target/`, `node_modules/`, `.env*` and `Hermes ADE.app/` stay ignored).

## Notes for the reviewer

<!--
Anything that needs a decision, a trade-off you chose, a known gap you left
open, or a follow-up issue you want to file.
-->
