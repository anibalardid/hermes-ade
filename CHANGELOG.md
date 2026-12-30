# Changelog

All notable changes to Hermes ADE are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html), and dates are ISO
8601 (`YYYY-MM-DD`).

The app is in alpha. Until 1.0, a minor bump may change the persisted workspace
shape; when it does, the release notes say so and the service refuses to guess.
Anything not listed under a released version is unreleased work.

## [0.1.1] - 2026-12-30

First public alpha. macOS only, source build, ad hoc signing, no notarization.

### Added

- Tab context menu with session IDs, renaming, bulk closing and reopening.
  ADE asks before stopping shells or closing unsaved files.
- Editable dictation in the chat composer on macOS and supported browsers.
- Aligned chat controls and grouped model and permission settings separately
  from microphone, queue and send actions.
- Chat usage panel with context, token and cache counters, actual or estimated
  cost, subagent usage, model catalogs and reported provider limits.
- Workspace for local and SSH projects: groups, projects, persistent Git
  worktrees, per-project tabs, remembered order, selection and expanded state.
- ACP chat against a selected Hermes installation and profile, with streaming
  text, Markdown, highlighted code, embedded images, relative link opening and
  usage reporting.
- Approval handling for permission requests, session mode changes behind an
  explicit desktop confirmation, and a prompt queue that keeps running while the
  window is closed.
- Agent Activity: tool calls grouped under the message that started them, with
  commands, output, edits, reads, searches, exit codes and durations, plus
  recovery of missing activity from Hermes history or the gateway proxy.
- File viewer and editor with in-place editing, Markdown preview, draft
  recovery, last-read comparison before saving and a 2 MiB text limit.
- Project-wide file search (`⌘P`), directory browser on the project host and
  open-by-path.
- Git review: tree and flat views, path filter, recent commits, side-by-side and
  single-column diffs, whitespace toggle, line references into a chat draft, and
  confirmed stage, unstage, discard, commit and push.
- Split terminals: PTY trees, `⌘D` and `⌘⇧D`, per-pane scrollback up to 1 MiB in
  memory, 64 KiB snapshots on disk about once a second when output changes,
  read-only recovery after a service restart, and no automatic replay.
- Direct shell commands with a leading `!`, shown with the project host and
  working directory before sending.
- Desktop shell: maximized window over WKWebView, menu bar item with unread and
  attention indicators, native notifications through a bundled Swift helper,
  native folder picker, reload UI in place, and About.
- Settings for installations, notifications, appearance (ten dark and ten light
  themes), terminal font and prompt symbols, and recordable keyboard shortcuts.
- Optional mobile access: pairing by single-use invitation or QR over Tailscale
  Serve, device list, revocation, and layout conflict detection between devices.
- Bilingual interface, English and Spanish, with per-string runtime selection.
- Read-only conversation lookup by `ade:` ID from the terminal, with no access to
  a running agent.
- Test suite: Playwright end-to-end cases against a real service in a temporary
  `ADE_HOME`, a deterministic ACP peer, a local SSH stand-in, an isolated proxy
  for the phone-sized browser, plus Rust unit tests and Python tests for the host
  and proxy helpers.

### Known limits

See the limits table at the end of `README.md`. Highlights: no auto edits until
deletion protection is enforced on the host, no automatic updates, no
distribution signing or notarization, Windows and Linux are future targets,
device credentials stay in plaintext JSON, and large workspaces have no state
migrations yet.
