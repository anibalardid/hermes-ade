# Contributing to Hermes ADE

Hermes ADE is an alpha macOS app maintained by one person. Issues and pull
requests are welcome, and they are triaged in batches. There is no response
time guarantee. What follows is how to make a report or a patch land.

## Ground rules

1. **Every pull request needs an existing issue.** A PR without a linked issue
   is closed with a pointer to this file, even when the code is good. Open the
   issue, wait for a maintainer to accept it (the `accepted` label), then send
   the PR. Bug fixes can be proposed with their bug report in the same week;
   features and refactors need the acceptance first so nobody writes code that
   will not be merged.
2. **An issue must be reproducible or concrete.** The templates ask for the
   machine, the version and the evidence. Reports missing the environment
   section get the `incomplete` label and are closed after 14 days of silence.
3. **One concern per PR.** No drive-by reformatting, no dependency bumps mixed
   with a fix, no unrelated renames. Keep the diff reviewable.
4. **English in code, issues, commits and docs.** The interface stays bilingual
   (see the i18n rule below).
5. **Security reports do not belong in issues.** Read `SECURITY.md`.

## Before you open an issue

- Search open and closed issues, then the `README.md`, `docs/specification.md`
  and the limits table at the end of the README. Several behaviours are
  documented choices, not bugs.
- Check that you are on the latest build: `About Hermes ADE` shows the version,
  and `Service` shows `Active · versión anterior` when the running service is
  older than the bundle on disk.
- Try `Service → Restart background service` once when the problem involves
  stale UI, a dead terminal or a chat stuck in `working`. Save your work first:
  restarting ends live shells and can interrupt turns.

A complete bug report contains all of this, and the template enforces it:

| Field | What we need |
| --- | --- |
| macOS | Version and build, plus Apple silicon or Intel. `sw_vers` output is enough. |
| Hardware | Mac model, and screen size when the bug is layout related. |
| Hermes ADE | Version from `About Hermes ADE`, and a commit hash if you built from source. |
| Hermes Agent | `hermes --version`, the profile in use and the result of `hermes -p <profile> acp --check`. |
| Install type | Local Hermes on this Mac, SSH host, or both. Include the SSH destination shape (`user@host`, not credentials). |
| Launch method | The `/Applications` link, `open "Hermes ADE.app"`, or `npm start`. |
| Steps | Numbered, from a cold launch, with the exact clicks and the text typed. |
| Actual vs expected | Both, in one or two sentences each. |
| Evidence | Screenshot or a short screen recording for anything visible. `~/.hermes-ade/daemon.log` tail for service failures, with secrets stripped. |

Strip the `key` from `endpoint.json`, device tokens, `GATEWAY_PROXY_KEY`,
provider keys, conversation text and file contents before pasting anything.

## Setting up

Requirements, all on the Mac:

- macOS with Xcode command line tools (Swift included).
- Rust stable, 1.98 is what is tested.
- Node 22 and npm.
- A working Hermes Agent install with ACP, Python 3.9+ on the project host and
  Git. Verify with `hermes -p default acp --check`.

```sh
git clone https://github.com/anibalardid/hermes-ade.git
cd hermes-ade
npm ci
npm run build          # esbuild: ui/ -> dist/
cargo build --bins     # hermes-ade (GUI) and hermes-aded (service)
npm start              # build and run the debug desktop
./build.sh             # signed local bundle, replaces Hermes ADE.app
```

### Local checks

Run `npm run verify` for formatting, the full test suite and a temporary signed
macOS build. GitHub's manual **macOS checks** workflow uses this same command.
Enable the pre-push check once in a trusted clone:

```sh
git config --local core.hooksPath .githooks
```

This selects the repository's hook directory. If you already have hooks,
call `.githooks/pre-push` from your existing pre-push hook, forwarding its
arguments and standard input and propagating failures. The hook verifies each
distinct outgoing commit tip in a clean snapshot, skips deletions and blocks
the push on failure. Run `npm run verify` directly to check uncommitted work.

`npm test` builds both binaries and runs the Chromium suite against a real
service in a temporary `ADE_HOME`, with a deterministic ACP peer.
Use `ADE_WEBKIT=1 npm test` for WebKit and
`ADE_REAL_HERMES=1 npm test` to touch the local Hermes install without sending a
prompt.

## Where things live

| Path | What it owns |
| --- | --- |
| `ui/app.js` | Shell, sidebar, tabs, transcript, composer, `dispatch()` for every action, global `keydown` handler. |
| `ui/core.js` | `api()`, `esc()`, dialogs, `L(en, es)` i18n, shared helpers. |
| `ui/terminal.js`, `ui/files.js`, `ui/git.js`, `ui/activity.js`, `ui/devices.js`, `ui/projects.js`, `ui/composer.js`, `ui/themes.js` | Feature modules mounted over the markup that `render()` produces. |
| `src/bin/hermes-aded.rs` | The service: authorization, the `/v1` op surface, state file, invitations, shutdown. |
| `src/agent.rs` | ACP client, chat lifecycle, queue, approvals, recovery from Hermes history. |
| `src/shell.rs` | PTYs, scrollback ring, snapshots. |
| `src/host.rs`, `src/host.py` | Everything that runs on the project host: files, Git, profiles, directories, activity. |
| `ui/usage.js` | Chat usage summary, provider limits and session details. |
| `src/gateway.rs` | Hermes gateway calls for `!command`, model inventories and quotas. |
| `src/main.rs`, `src/desktop_ui.rs`, `macos/` | The tao/wry window, menu bar, Swift notification helper, bundling and signing. |
| `tests/` | Playwright end-to-end suite, ACP stand-in, proxy activity tests. |

## House rules in the code

- **No framework, no build-time magic.** The UI is plain ES modules bundled by
  esbuild into `dist/app.js`. Do not add a runtime dependency, a CDN asset or an
  inline `<script>` without discussing it in an issue first: the CSP forbids
  inline scripts and every asset is embedded into the binary with
  `include_str!`.
- **Escape before you interpolate.** Anything that came from the filesystem, an
  agent, a shell or a remote host goes through `esc()` before it reaches
  `innerHTML`. Markdown renders with `html: false`.
- **Bilingual by default.** Every user-visible string goes through `L(en, es)`,
  with English and Spanish written as equals. A PR that adds an English string
  and leaves Spanish for later is incomplete.
- **The service is the only writer.** The GUI and the phone both talk to
  `hermes-aded`; no feature may read or write `state.json` on its own. State
  changes go through `change()`, which persists atomically and bumps `seq`.
- **Respect the protocol version.** `VERSION` in `src/lib.rs` guards the persisted
  state shape. Change the shape, bump the version, and write the migration. Never
  replace unreadable state with an empty workspace.
- **Errors are user-facing.** Return a sentence a person can act on, not a Rust
  or Python backtrace. No secret, path outside the project root or provider key
  in an error string.
- **Never re-authenticate by weakening the checks.** The origin, host, token and
  `*.ts.net` checks exist for a reason; a PR that relaxes one needs a security
  argument in its issue.

## Definition of done

A PR is ready when all of this is true, and the PR template asks you to confirm
it:

1. `npm run verify` passes locally on macOS.
2. Behaviour changes update `README.md` and, when the contract moves,
   `docs/specification.md`.
3. User-visible changes are in English and Spanish.
4. No new file lands in Git that belongs in `.gitignore` (`dist/`, `target/`,
   `node_modules/`, `.env*`, `Hermes ADE.app/`).
5. No secret, real workspace state or personal path in the diff, the screenshots
   or the test fixtures.
6. The linked issue says what was done and how you verified it, with the macOS
   version you tested on.

## Commits and review

- Imperative subject, one logical change per commit, scope prefix when it helps:
  `agent: keep the queue across reconnects`. No `wip`, no `fix`, no `update`.
- Rebase on `main` before asking for review; merge commits from your fork are
  rejected.
- Squash is fine and the maintainer may do it. Your commit message ends up in the
  changelog, so make it readable.
- Review comments are about the code, and a declined PR is not a judgement of
  your work. Alpha scope is narrow on purpose.

## Licensing of contributions

Hermes ADE is MIT licensed, the same license as Hermes Agent and Orca. There is no
CLA. By opening a pull request you agree that your contribution is licensed under
the MIT license in `LICENSE`. Signing off commits (`git commit -s`) is welcome but
not required.

## Acknowledgements

The terminal font is Symbols Nerd Font Mono, shipped under the SIL Open Font
License (`ui/SymbolsNerdFontMono-OFL.txt`). The interface takes its shape from
Orca, and it exists because Hermes Agent exposes ACP. Neither project endorses
this one, and "Hermes" is a Nous Research mark.
