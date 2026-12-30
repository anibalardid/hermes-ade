# Security policy

Hermes ADE runs Hermes Agent sessions, terminals and file edits on the machine
where you install it. A paired phone gets the same workspace. Treat the app,
the workspace directory and any paired device as equivalent to a shell account
on that Mac.

## Supported versions

Hermes ADE is in alpha. Only the latest build from `main` receives security
fixes. There are no supported older releases yet and no automatic updates, so a
fix reaches you only when you rebuild or replace the bundle.

| Version | Supported |
| --- | --- |
| Latest `main` build | Yes |
| Any earlier build | No |

## Reporting a vulnerability

Do not open a public issue for a vulnerability. Use GitHub private
vulnerability reporting:

https://github.com/anibalardid/hermes-ade/security/advisories/new

Include, as far as you can:

1. Affected version (`About Hermes ADE`, or the commit you built).
2. macOS version and whether the app was running as a bundle or from source.
3. Whether mobile access was enabled and whether the attack path requires a
   paired device.
4. Reproduction steps against a throwaway `ADE_HOME` if possible
   (`ADE_HOME=$(mktemp -d) ADE_PORT=50999 ./target/debug/hermes-aded`).
5. Impact: what an attacker gains, and what they need first.

This is a single maintainer project with no security team and no SLA. Expect an
acknowledgement within a week, and a fix or a documented mitigation as soon as
the report is reproducible. If you plan to publish, coordinate a date first.
Credit is given in the advisory unless you ask otherwise.

Never paste into an issue, a screenshot or a log:

- the `key` field of `~/.hermes-ade/endpoint.json`,
- a device credential (`localStorage.ade-device` on a paired phone),
- `GATEWAY_PROXY_KEY` or any provider API key,
- conversation text, tool output or file contents from a real workspace.

## Design and threat model

What the code actually does today, so you can judge a report before sending it:

- **One endpoint.** The service exposes `POST /v1` plus static assets on
  `127.0.0.1:47838` (`ADE_PORT` overrides it). It binds IPv4 loopback only and
  never a routable interface.
- **Desktop authorization.** A request is treated as the desktop when the
  `Origin` header equals `http://127.0.0.1:<port>`, the `Host` header equals
  `127.0.0.1:<port>` and the bearer token equals the random per-run key written
  to `~/.hermes-ade/endpoint.json` in a `0700` directory. A fresh key is
  generated on every service start.
- **Mobile authorization.** A request is treated as mobile when its `Origin`
  exactly equals the configured Tailscale Serve origin (`https://*.ts.net`,
  validated at startup) and the bearer token matches an existing device ID.
  Pairing needs a single-use invitation code valid for 120 seconds, created from
  the desktop and verified against the live Tailscale Serve state.
- **Transport.** Loopback traffic is plain HTTP. Mobile traffic is HTTPS
  terminated by Tailscale Serve. The app never enables Tailscale Funnel.
- **Dictation.** The bundled Mac app starts a speech helper through desktop IPC.
  A paired browser uses its own microphone. ADE does not store audio. Apple or
  the browser's speech service may process it remotely. Transcribed text,
  including partial results, is saved like any other draft and is visible to
  paired devices. Starting dictation does not send a prompt to Hermes.
- **Web content.** The served page carries a `Content-Security-Policy` of
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src 'self' data: blob:; frame-src https: http:; frame-ancestors 'none';
  object-src 'none'; base-uri 'none'; form-action 'none'`, plus
  `referrer-policy: no-referrer`. Markdown from agents renders with raw HTML
  disabled. Embedded browsers use sandboxed frames without
  `allow-same-origin`.
- **Command execution.** Every command, file read, file write, Git operation
  and terminal runs on the project host: locally, or over OpenSSH with
  `BatchMode=yes`, `StrictHostKeyChecking=yes` and a validated destination.
  Arguments are single-quoted for the remote shell, and the SSH destination is
  restricted to an alias or `user@host` character set.
- **Local state.** `~/.hermes-ade` (or `ADE_HOME`), mode `0700`, holds
  conversations, queued prompts, drafts, up to 64 KiB of recent terminal output
  per pane and device IDs in plaintext JSON. `state.json` is rewritten
  atomically through `state.new` and `rename`.
- **Agent credentials.** Provider keys, profiles and the Hermes database never
  move into this state directory. The app talks to Hermes over ACP and, when
  configured, to the Hermes gateway proxy with `GATEWAY_PROXY_KEY` read from the
  project host's `.env`.

## In scope

- Authorization bypass of `/v1`, including header, origin or token handling.
- Pairing, invitation reuse, revocation and device credential handling.
- Path traversal, symlink escapes or writes outside the selected project root.
- Command or argument injection through paths, branch names, SSH destinations,
  group names or Git input.
- Cross-site scripting in the WebView through Markdown, tool output, file names,
  terminal escape sequences or embedded frames.
- Credential exposure through logs, state files, error messages or the proxy.
- Anything that lets a web page the user visits reach the local service.

## Out of scope

- Attacks that already require the user's macOS account, an unlocked session, a
  paired device token or an enabled `ADE_HOME` with real data.
- The absence of code signing, notarization, automatic updates, sandboxing or a
  Keychain-backed secret store. These are documented gaps, listed in
  `README.md`, not vulnerabilities. A malicious build you downloaded is your
  supply chain, not an ADE flaw: build from source or verify the publisher.
- Vulnerabilities in Hermes Agent, Tailscale, macOS, xterm.js, markdown-it,
  highlight.js, lucide or other dependencies. Report those upstream; tell us
  here if ADE's use of them makes the impact worse.
- Denial of service by the person already using the app, or by an agent they
  deliberately ran with full permissions.
- The product decisions that the app executes what it is told: a paired phone
  or an unlocked window is full workspace and shell access by design.

## Known weaknesses that are not yet fixed

Listed so a report can add to them instead of rediscovering them:

- The bearer token and device IDs are compared with string equality, not in
  constant time. Remote timing over Tailscale is not a practical attack, but the
  code is not hardened against it.
- Device credentials, conversation text and terminal snapshots live in plaintext
  JSON. Moving them to the Keychain is pending.
- `style-src` allows `'unsafe-inline'` because the UI writes inline styles. Script
  injection stays blocked by `script-src 'self'`.
- The service accepts requests from the desktop window without re-authenticating
  the user; whoever has the window has the service, by design.
- No rate limiting on `/v1` and a 16 MiB request body limit.
