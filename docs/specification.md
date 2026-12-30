# Hermes ADE — product and engineering specification

Hermes ADE is a workspace for running Hermes profiles against local and SSH projects. The first desktop target is macOS. The desktop continues working after the last window closes. A paired phone controls that same workspace, including remote projects.

This document defines the target. [Build and verification status](../README.md) records the implementation boundary. Never seed a real workspace with illustrative design data.

## Ownership and lifecycle

| Object | Identity and behavior |
| --- | --- |
| Installation | A named machine plus a Hermes executable. Several installations can be on one machine. A remote installation uses an OpenSSH destination with an existing trusted host key. |
| Agent | A profile on one installation. Discover profiles there; credentials and provider configuration stay there. |
| Group | User-defined collection of projects in the left sidebar. Rename the group and all its project and worktree memberships together. |
| Project | One installation, canonical absolute directory and default profile. Its files, Git commands, terminal and Hermes process all run on that host. |
| Worktree | A persistent Git checkout, including externally created and detached worktrees. Inherits the parent project’s host and group. It owns its own tabs, selection, file tree and Git view. Previously attached directories remain accessible. |
| Conversation | Installation, profile, exact directory and Hermes session ID. A provisional local ID lets the user start composing before Hermes responds. Multiple conversations can share a profile. |
| Tab | A view within one directory. Closing a chat leaves the session and worktree intact. Reopening a conversation focuses any existing tab instead of duplicating it. |
| Terminal | A split tree of independent PTYs. Its leaves own process IDs, dimensions and scrollback. Closing a pane explicitly ends that shell. Closing the graphical application leaves them running. |

Place **Add project** above the groups. Choose an existing group or create one, then select the installation, directory and profile. Start chats on the current branch by default. Allow a different profile and an optional worktree. Use a persistent `git worktree add` on the target. Never delete a worktree when its tab closes. Show connection errors and allow a retry without blindly replaying prompts, writes or commands.

Selecting the project name expands its worktrees and opens the same directory and tabs as the branch marked **Project**. Label other checkouts **Worktree**, including detached checkouts. Match them by directory on the same host and installation, including those created outside ADE. Restore the selected directory's tabs and focused tab, start new terminals there and scope Files and Git to it. Late responses must not override a newer selection. Offer local branches without a checkout in **New worktree** and confirm the new directory before creation. Never switch the branch of a running workspace to open another one.

Right-click, **Shift+F10** and **…** open the same contextual menu for the targeted project or worktree. Preserve the current selection until the user chooses **Open**. Open settings immediately with saved profiles and refresh the choices in the background without replacing edits.

On desktop, offer removal only for linked checkouts in that menu. Confirm the host and directory, recheck Git membership, branch and commit, and use `git worktree remove` without force. Protect the main checkout, the project directory, local changes, ignored files, unsaved edits, terminals, connected agents, pending work and detached commits without a reference. Retain the branch, history and per-directory layout.

Show sending, waiting, thinking, tool activity, approval and streaming feedback above the composer. Use ACP events for the current phase without storing private reasoning. Label the conversation’s permission mode in the composer, with a distinct unconfirmed state until Hermes acknowledges it.

Open a chat at the end of its rendered transcript. Preserve the reader’s position when new output arrives while they are reading earlier turns.

Handle Hermes `elicitation/create` questions separately from permissions and Markdown. Show the question, single or multiple choices, and **Other…** last. Keep the question visible while editing a custom answer. Require **Confirm** to submit a nonempty answer, or **Skip** to decline. Scope replies to the pending request and preserve the regular message draft and queue.

Group activity under the initiating user message. Count each tool call once per turn and coalesce streamed thought fragments into phases. Expand the summary to inspect tool status and available details. If a reply has no activity events, label the data as unavailable. Keep a stable, copyable `ade:` conversation ID across tab closures and expose the Hermes ID separately. Support exact read-only lookup from the same local workspace and search by ID in History and Agent Activity.

Give ACP events priority. Recover missing activity on the project host from the profile's Hermes history or configured proxy after completion and on reopening the chat. Match an unambiguous prompt and timestamp, then check the answer or completion time. Follow resets only within the same session key. Start collapsed (+), with counts based on deduplicated tool results and thinking markers. Expand (−) to show the source, commands, filtered inputs and outputs, grouped reads and searches, and available exit codes and durations. Fetch history details on demand for the selected turn. Keep them in the open view only. Never forward private reasoning or proxy credentials to the WebView. A missing or unreachable proxy must not block the chat.

A leading `!` selects direct command execution. Show the project host and directory before submission. Require a connected, idle session with an empty queue and matching working directory. Use the profile gateway's `shell.exec` once. Keep commands and results out of model turns and the automatic queue. Show stdout, stderr and the exit code in the current window.

## Desktop and service

`hermes-ade` is a Rust launcher and graphical client. `hermes-aded` is the single workspace owner. The service launches independently of the window, mediates all host access, holds ACP subprocesses and PTYs, and persists state in the user's private data directory. The client can reconnect without submitting work again.

1. Start or reconnect to a compatible service. Negotiate a versioned protocol. Refuse incompatible state; never overwrite unreadable state with an empty workspace.
2. Restore groups, projects, tabs and their order, active selection, splits, editor drafts, chat history, model choices, browser locations, sidebar sizes, preferences and shortcuts.
3. Reattach to live work. Distinguish a detached UI from a dead process. After host reboot or loss of the service, mark interrupted tasks and require an explicit action to restart. Never claim a command survived when it did not.
4. Update the GUI independently. Defer service replacement until live jobs can finish. No forced teardown for a version mismatch. Future Windows and Ubuntu desktops assume the same service role. Standalone headless deployment is deferred.

Serve the desktop assets from the running graphical client. Forward authenticated requests to the workspace service over loopback. Reload UI flushes pending edits, keeps the menu bar item visible and reloads the web view. Launch a fresh desktop process when the executable changes. Keep the service running and preserve up to 64 KiB of recent terminal output per pane on disk for read-only recovery.

Each conversation owns a persistent FIFO queue of prompts. Only advance after a successful turn, with approvals resolved and pending configuration applied. Remove individual waiting messages by ID. Pause after an error, cancellation or interruption until explicitly resumed.

Show startup progress and a retry action on failure. Reopening a hidden or minimized window restores it. Offer installation setup and project creation in the empty workspace. The macOS **Service** menu starts, stops or restarts the service. Require confirmation for explicit stop and restart. Paired devices cannot shut down the service through the API.

In **Settings → Hermes**, manage named installations, verify the host executable, discover profiles and check ACP for the selected profile without a model request. Display the version, resolved path, profiles and reported model. Apply changes to the pending settings form; save them for new projects only when the user saves Settings. Cancel or Escape in a detail view returns to the parent with its other edits intact.

**Settings → Agent profiles** targets saved installations on desktop. Create isolated profiles, change display names without moving directories, and delegate OAuth and key entry to a temporary Hermes prompt without terminal snapshots. Save only edited model, effort, personality, instruction, memory and voice settings against the version that was read. Open local profile documents read-only. Use the profile's speech provider only on explicit playback of a saved assistant reply.

Show friendly agent names while routing by installation and profile ID. List configured connections without exposing keys or account labels. Confirm removal against the selected credential ID and leave inherited entries under their owner's control. Filter model choices by provider and voice presets by speech backend. Preserve custom IDs and saved device names.

Use private, versioned requests authenticated independently for each client. Treat mobile pairing as granting control equivalent to an interactive shell. Desktop-only pairing and revocation, short-lived single-use invitations, explicit device names, private HTTPS through Tailscale Serve, and restrictive tailnet access rules are required. Never publish through Funnel. Phones communicate only with the desktop. Revoke new requests immediately and preserve other devices. Do not copy SSH keys or model credentials into UI storage. Never expose workspace APIs to browser tabs or rendered messages.

### First implementation contract

| Boundary | Contract |
| --- | --- |
| Window → service | A private endpoint file contains the origin, service PID, protocol version and per-launch key. Only the main WebView receives the key. `POST /v1` accepts JSON with `op` and action-specific arguments. Check origin and bearer credential before dispatch. |
| Clients → layout | Read `state` and retain `seq` to skip unchanged snapshots. A `layout` write includes its last `revision`. A stale revision leaves stored data intact and asks the user to recover local drafts before reload. |
| Service → disk | One owner lock per data directory. Serialize to a temporary file, sync and replace. Preserve unknown state versions for migration. Restrict directory access to the OS user. The current snapshot includes user content; an encrypted credential store and incremental persistence are release hardening work. |
| Service → Hermes | One ACP subprocess per live chat, pinned to the project host and profile. Initialize protocol 1, use `session/new` or verify ownership before `session/load`, and keep request IDs scoped to that process. Stream `session/update`; answer only options actually offered by `session/request_permission`. |
| Service → gateway | Use an ephemeral gateway ticket for session metadata, profile quota windows and session-scoped `config.get`/`config.set` for YOLO. Never log tickets. When disconnected, report permissions as unknown until reconfirmed. |
| Service → host | Host-side helpers receive JSON over stdin locally or through OpenSSH. Canonicalize paths on that host. PTYs, agent subprocesses and file/Git operations must agree on the canonical project directory. |
| Phone → desktop | Accept only the configured HTTPS origin. A one-use invitation expires after 120 seconds. Exchange it for a device-specific bearer token. Separate device IDs allow revocation without listing credentials. |
| Notification → chat | Send only the local chat identifier, localized generic text and sound preference to the notification helper. Sound defaults to on and can be disabled independently of banners. A click activates the app and the desktop consumes a focus request. A notification never authorizes an operation. |

## Workspace

Use the approved graphite surfaces, amber selection lines, compact typography and monospaced code. Both sidebars resize and collapse. The left holds global search, Agent Activity, groups, projects, nested directories, add controls and Settings. The right hosts independent Files, Git and History panels and should accept new panels without changing the tab model. On narrow displays use one main pane and dismissible drawers. Use English and Spanish, system language initially, manual override and local date/time formatting. Preserve user messages, command output and identifiers verbatim.

- **Chat:** Render Markdown, fenced code, expandable images, links, streaming answers, and collapsed tool/MCP details. Allow cancellation, review of pending commands, approval or refusal, and answers to clarification requests. Never infer approval from a notification click.
- **Usage and limits:** Show a compact summary below the composer. On demand, distinguish context occupancy from cumulative session tokens, cache reads and writes, actual and estimated cost, per-model usage and child sessions. Match reported, unexpired quotas to models used in this conversation, keeping host and proxy records separate. Keep missing metrics distinct from zero, and allow refresh without submitting a prompt.
- **Composer:** Typing three backticks opens an empty code field without changing the font of surrounding text. Keep fences out of the editable fields and serialize blocks as Markdown. Enter adds a line, Escape and Exit block move to the next field, and Remove block preserves the content as prose. Restore blocks from pasted Markdown and history. Home and End move to the boundaries of the focused text field. Preserve transcript scrolling and terminal key handling.
- **Tools:** Show the gateway profile's provider and terminal, direct tools from `session.info` and catalog from `tools.show` when supported. Explain that a proxy can forward work to a different agent and omit tool calls. Keep reported calls separate from availability.
- **Models:** A fresh chat uses the selected profile's model. Refresh the connected provider catalog when opening the picker. Retain session choices if the gateway is unavailable. Verify newly advertised models on the host before submitting them. Persist per-chat overrides. During execution show a queued change, send it before the next prompt, and show an effective change only after confirmation. Never alter another chat or global configuration.
- **Permissions:** Profile default honors Hermes policy. Auto edits allows creation and edits, blocks direct deletion and requests review of uncertain command/tool effects. Enable it only with verified host-side enforcement; a shell string filter cannot guarantee this. YOLO requires explicit consent, stays visible until reset, is scoped to the conversation and retains Hermes hard blocks and budget controls. Never silently fall back to a more permissive mode.
- **Files:** Open text read-only. Toggle View/Edit in place with the draft and cursor retained. Highlight by extension, otherwise use plain text. Show line numbers and unsaved status. Save explicitly, detect intervening changes, handle errors without losing drafts. Keep Git differences separate. Language servers and debugging are outside the initial scope.
- **Git:** Show the branch and collapsible trees for conflicts, staged and unstaged paths. Fetch a single diff on opening its tab. Confirm staging, unstaging, discarding tracked edits, committing and pushing. Keep operations within the selected directory and require the repository root for commits. Worktree paths must be checked independently from their parent.
- **Personalization:** Keep Graphite as the default and offer ten dark and ten light palettes across the workspace, terminal and code. Constrain Settings to the viewport. Disable automatic spelling corrections in workspace text fields. Preserve the order of projects within groups and worktrees within their project. Show the highest-priority active state on project and activity icons, ignoring archived sessions.
- **Web & devices:** Show the detected private HTTPS URL and distinguish it from an active connection. Require approval before configuring Tailscale Serve or enabling access. Require a Serve user identity and a paired device credential for workspace requests. Show the single-use invitation as a link and a locally generated QR code. Allow revocation by device or for the entire workspace.
- **Web app:** Share the responsive workspace with the desktop client. Support standalone installation on phones and tablets, with an offline retry screen. Keep invitations out of the launch URL and workspace data out of the service worker cache.
- **Terminal:** Show icon-only split controls immediately before each pane’s close button. Split the clicked pane or use the shortcuts on the focused pane, then focus the new shell. Each shell starts in its project's directory. Preserve the active session when switching projects. Retry interrupted connections from the last output offset. After a service restart, keep saved output above the new shell prompt without replaying input. Provide configurable font and size with bundled prompt symbols. Pass Ctrl+D through to the PTY. Remove the pane on shell exit and close the last pane’s tab.
- **Browser:** Accept URLs and hostnames via Go or Return. Show loading, validation and timeout feedback. Keep macOS pages in a separate private web view without workspace credentials or IPC handlers. Use sandboxed previews on the web and offer external navigation when a page refuses embedding. Resolve filenames mentioned in chat within the project before opening an editor.

## History, activity and alerts

History aggregates one project and its subprojects. Each row shows the title, profile, directory or branch, start and last activity date/time, and open state. Filter by inclusive local dates and sort by last activity in either direction, newest first by default. Apply these controls to archived conversations as well. Support search, rename, archive, restore and reopen. Include external Hermes sessions when an exact directory and profile match is verifiable. Never rely on a directory basename or substring. Keep unavailable metadata visibly unknown.

**Agent Activity / Actividad de agentes** lists one session per row across projects, with attention first. Show project, subproject, profile, host, summary and last activity. Combine text search with status, project, profile and host filters. Recompute counts and support resetting all filters.

| State | Transition |
| --- | --- |
| Idle / Inactivo | Session ready for input |
| Working / En curso | Turn submitted, awaiting or receiving output |
| Needs attention / Requiere atención | Blocking approval, question or error |
| Completed / Finalizado | Turn finished; conversation remains resumable |

Clear the tab's colored indicator after two continuous seconds of viewing that chat in the focused window. Pause reading while a dialog or mobile drawer covers it. Recompute project indicators across the remaining unread chats and linked worktrees. Keep actual session state and pending approvals visible inside the chat and Agent Activity.

Send a system notification on entry into attention or successful completion, including with the window closed. Skip cancelled turns and immediate transitions to another queued prompt. A click selects the exact workspace and chat. Track permissions and respect the alert preference. Denied OS permission does not remove in-app requests.

The desktop menu bar icon stays white. Show a green dot for unread successful completions and an amber dot for unresolved attention. Amber takes priority when both are present. Hide the dot when neither is present. Register the icon after the macOS event loop starts. Offer direct access to those conversations, activity, settings, reload and quit. Reading a completion does not dismiss a permission request. General settings can restore the icon.

Notification settings separate the saved agent alert preference from macOS authorization. Query the delivery helper’s permission when the section opens. A user action can request permission or open System Settings if the user previously declined. Opening the section alone must never trigger a permission prompt.

## macOS shortcuts

Defaults are searchable, reassignable with conflict feedback, clearable and resettable. Avoid consuming terminal control sequences and typing shortcuts outside their scope.

| Keys | Action |
| --- | --- |
| ⌘K / ⌘P / ⌘F | Command palette / open file / find in current view |
| ⌘⇧A / ⌘⇧J / ⌘⇧H | Agent Activity / next request / history |
| ⌘B / ⌘L | Toggle projects / inspector |
| ⌘⇧N / ⌘, / ⌘⇧/ | Worktree / settings / shortcuts |
| ⌘T | Same chooser as +: agent chat, terminal, file or browser. Arrows and Return select. |
| ⌘N / ⌘W / ⌘⇧T | Chat / close / reopen |
| ⌃Tab / ⌃⇧Tab | Next / previous tab in current directory |
| ⌘1–9 or ⌥1–9 | Select a tab in the current project by position |
| ⌃1–9 | Select a project or worktree in sidebar order |
| ⌘D / ⌘⇧D | Split active terminal right / down |
| ⌘⇧I / ⌘⇧M / ⌘⇧Y | Focus composer / model and reasoning / permissions |
| Return / ⇧Return / ⌘S | Send / newline / save file |

## Release checks

- Open two same-named directories on different hosts. Confirm history never crosses them. Create a worktree and a plain subfolder, open different tabs in all three and switch using history.
- Start simultaneous chats with one profile. Change model mid-turn, deny a tool, approve another once and verify isolation. Confirm a closed chat and an external session can be resumed without duplicated messages.
- Edit a file, toggle view twice, change it externally and verify save refuses a stale draft. Check symlink escapes, shell metacharacters in paths and SSH disconnects.
- Split a terminal twice. Quit and reopen the GUI during a long-running command and agent turn. Check identity, scrollback, input and resize. Exercise incompatible service upgrades and a reboot separately.
- In both languages, combine activity filters, open an attention notification, test duplicate shortcuts, restore defaults and deny OS notifications.
- Pair two devices over a restricted tailnet. Exercise local and SSH chats and terminal input; revoke one and confirm access fails. Reject replayed invites, untrusted origins, cross-frame access and unauthenticated requests.
