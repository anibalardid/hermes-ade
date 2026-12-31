<img src="macos/Hermes.png" alt="" width="112">

# Hermes ADE for macOS

Hermes ADE is the long-awaited love child of [Hermes Agent](https://github.com/NousResearch/hermes-agent) and [Orca](https://github.com/stablyai/orca). It’s a macOS workspace for Hermes Agent fans who love the way Orca organizes their work.

Keep your Hermes profiles, permissions and conversations together with the files, Git changes and split terminals for each project. Work locally or over SSH, then respond to agents from a paired phone.

**macOS developer alpha.** Build from source on your Mac. The bundle is signed locally and has not been notarized. See the [product specification and acceptance checks](docs/specification.md) and the [comparison with Orca, Herdr, Sheprd, Gentle Shell and T3 Code](docs/product-references.md).

[Report a bug or propose a feature](https://github.com/anibalardid/hermes-ade/issues/new/choose) · [Contributing](CONTRIBUTING.md) · [Report a vulnerability privately](SECURITY.md) · [MIT license](LICENSE)

## Build and run

Use a Mac with Rust (stable 1.98 tested), Xcode command line tools including Swift, Node 22 and npm. The project host needs Python 3.9+, Git, and a Hermes installation with working ACP. Check it with `hermes -p default acp --check`. The live integration was developed against Hermes Agent 1.0.8.

```sh
git clone https://github.com/anibalardid/hermes-ade.git
cd hermes-ade
./build.sh
open "Hermes ADE.app"
```

`build.sh` installs locked dependencies and builds the current working tree, including uncommitted changes on disk. It compiles the UI, both Rust executables and the Swift notification and dictation helpers, then signs and verifies a staged bundle before replacing `Hermes ADE.app` in the repository. It never pulls from Git or stops a running workspace.

To launch from Applications, create a link **once** from the repository root if the destination is unused:

```sh
ln -s "$PWD/Hermes ADE.app" "/Applications/Hermes ADE.app"
```

Keep the project at that path and its volume mounted. After a rebuild, quit and reopen the app or choose **Hermes ADE → Reload UI**. The reload button next to Settings does the same thing. The link continues to point to the latest local build.

`npm start` builds and runs the debug desktop. Both executables embed `dist/app.js` and `dist/app.css`; run `npm run build` before standalone Cargo builds. The bundle uses ad hoc signing for local use. Distribution signing and notarization are outstanding.

## First launch

1. The window opens maximized. The startup screen shows the connection state. An empty workspace opens **Welcome to Hermes ADE**. Choose **Configure Hermes** there or open **Hermes ADE → Settings** with **⌘,**. The same application menu includes **About Hermes ADE** and **Quit Hermes ADE**.
2. In **Settings → Hermes**, add or edit an installation. Give it a name. Leave the SSH destination empty for this Mac. Enter `hermes` or an absolute path to the executable on that host.
3. Choose **Validate configuration** to discover profiles. Select the desired default profile and validate again if you changed it. Check the version, path, profile list, default model and ACP result. This runs `acp --check` without sending a model prompt. Provider credentials, quotas and billing still require separate verification.
4. Choose **Apply**, then **Save** in Settings. **Cancel** or **Esc** in a detail view returns to Settings and preserves other pending changes. Installation defaults apply to new projects. Existing projects keep their host and executable.
5. Choose **Add project** and select an installation. The profile selector shows loading progress, the number of profiles found or a failure. After changing the SSH host or executable, click **Load profiles** and select a profile.
6. Select an existing group or choose **New group…** and enter a name. The pencil beside a group renames it for all its projects and worktrees. On desktop, **Browse…** opens the Mac folder picker for local projects or a directory browser on the selected SSH host. You can also enter an absolute path or `~/…` directly. Choose **Add**, then press **⌘T** to open a chat, terminal, file or browser.

### Working in a project

- **Navigation:** **⌘1–9** or **⌥1–9** selects a tab in the current project. **⌃1–9** selects a visible project or worktree in sidebar order. Drag a tab to reorder it. Middle-click to close it.
- **History:** Press **⌘⇧H** to search conversations. Filter by last activity using either or both dates, inclusive in your local time zone. Choose newest or oldest first. **Clear dates** keeps the text search and sort order.
- **Tab menu:** Right-click a tab or focus it and press **Shift+F10**. Rename it, close it, close the others, close tabs to the right or close all tabs in this project. Renaming a chat updates its title in History. Closing a chat leaves its agent and queue running. ADE asks before stopping shells or closing unsaved files. **⌘⇧T** reopens the last closed tab with its draft. A reopened terminal starts a new shell.
- **Projects:** Click **+** next to a group's pencil to add a project. Click the project name to open its directory and expand the list of worktrees. The row marked **Project** shows the branch checked out in that directory. A worktree without a branch shows its folder name and commit ID. The chevron expands or collapses the list without switching directories.
- **Switch worktrees:** Select a worktree, including one created outside ADE, to restore its tabs, drafts and active tab. New terminals start in that directory. **Files** and **Git** follow the selection. Click the project name to return. Switching branches manually inside one directory keeps that directory's tabs.
- **New worktree:** Click the branch icon beside the project. Choose **New branch** or a local branch without a worktree. Review the proposed directory and choose **Create worktree**. Git leaves the original checkout and uncommitted edits in place.
- **Project actions:** Right-click a project or worktree, click **…** or press **Shift+F10** on its row to open the same menu. Choose **Copy path** to copy its directory or **Settings** to edit a saved project or worktree.
- **Remove worktree (desktop):** In a linked worktree's menu, choose **Remove worktree** and confirm the directory. This keeps the branch and chat history. Close terminals and resolve pending work first. ADE blocks removal while agents are connected or files have unsaved, untracked or ignored content.
- **Read indicators:** After two seconds in a visible, focused chat, its tab dot turns gray. A project still shows alerts from other chats and worktrees. The chat and Agent Activity continue to show ongoing work and requests that need a reply.
- **Questions from Hermes:** For structured questions, select one or more options as requested, then click **Confirm**. Choose **Other…** to write your own answer, or **Skip** to decline. Returning to the options keeps your text while you stay in this window. Your message draft returns when the question is resolved. After upgrading, restart the background service when your agents and terminals can be interrupted to enable this feature.
- **Send to queue:** Add follow-ups to the current chat, including during a turn or approval. Each message starts after the previous turn finishes and pending settings take effect. The first starts immediately when idle. Click **×** to remove a waiting message. The service continues the queue with the window closed. After a stop, error or service interruption, review pending messages, reconnect if needed and choose **Resume**.
- **Menu bar:** The winged H stays white. A green dot marks unread completions. An amber dot takes priority when a request needs attention. Open the next request, view a completed chat, mark completions as read, open Activity or Settings, reload the UI or quit. If the icon disappears, choose **Settings → General → Restore icon**. On smaller displays, check the menu bar overflow.
- **Notifications:** In **Settings → Notifications**, set **Agent notifications** and **Notification sound** independently. Sound defaults to on. On the Mac, choose **Send test notification** to preview the selected sound setting before saving. The test works even when automatic agent notifications are off. macOS also controls sound and banners for **Hermes ADE Alerts**. Choose **Request permission** or, if denied, **Open System Settings**. The background service sends alerts for requests and successful completions, including while the window is hidden. A queue that immediately starts the next prompt waits until the last prompt finishes.
- **Projects:** Drag a project within its group or focus it and press **⌥↑** or **⌥↓**. Worktrees move with their parent and can be reordered among siblings. Project and Agent Activity icons indicate idle (gray), working (yellow), attention (red) or completed (green). Attention takes priority over work in progress.
- **Files:** Press **⌘P** to search by name or path. Use the arrow keys and Enter to open a result. Git projects search tracked and non-ignored untracked files. Use **Open by path** for an exact path. Expand folders to see Git status, edit text in place and preview Markdown drafts before saving.
- **Editing:** **Undo** reverses an edit in the current editor. **View** keeps the draft. **Cancel** asks before discarding changes and restores the last saved text without writing to disk.
- **Git:** Switch between a tree and a flat list, filter paths and check recent commits. Select a file in **Changes** or **Staged** to compare revisions side by side or in one column. Toggle **Ignore whitespace** to focus on code. Click a new-side line number to append a reference and comment to a chat draft. Review the draft before sending.
- **Commit drafts:** Enter a message above **Commit** and review it with the staged paths before confirming. Recent commit hashes link to GitHub, GitLab, Bitbucket or Codeberg when the remote is recognized. Unpushed commits may not yet exist there.
- **Git actions:** Review and confirm each stage, unstage, discard, commit or push. Discard restores a tracked file from the index; untracked files are never deleted. Commit requires the repository root. Push targets the configured upstream or the same branch on `origin`.
- **Chat:** Press **⌘N** to use the current branch and working directory. For isolated changes, select **New worktree and branch** and review the suggested path. The branch button beside a project also creates a worktree without starting a chat.
- **Dictation:** Place the cursor or select text in your draft, then press the microphone. Press it again to finish and review the text before sending. Dictation uses the interface language (English or Spanish) and stops after one minute. Switching tabs or pressing **Esc** stops listening and keeps the text already inserted. On macOS 26 or later, builds with Swift 6.2 or later prefer installed on-device speech models. The fallback asks for speech recognition permission and may require **System Settings → Keyboard → Dictation**. Apple may process audio when local recognition is unavailable. In a browser, the browser’s speech service may process audio remotely. Avoid dictating secrets.
- **Reconnecting:** Open a saved chat to resume its Hermes session. After a service restart or a dropped connection, ADE retries the visible chat up to three times. If it still fails, check the host and profile, then choose **Reconnect**. ADE never resends the last prompt or command. Review any interrupted turn before resuming the queue.
- **Project context:** ADE sends the chat’s exact project or worktree path to Hermes with each ordinary prompt, including queued messages. The configured model or proxy can see the path. This does not give a remote agent access to local files. ADE keeps your original text in the chat and leaves slash commands unchanged.
- **Waiting for Hermes:** Activity appears below your message as Hermes reports it. Click a count to show or hide that category, or use **+** to see all actions in order. While the chat is visible and waiting, ADE checks for missing activity about every five seconds. Some agents share activity only after the answer arrives. Expand the timer above the composer for the host, profile and model.
- **Shell commands:** Type `!pwd` in an idle chat. Check the host and directory above the input before pressing **Enter**. Hermes runs the command under the session’s shell policy. A local project runs on the Mac even when a proxy forwards model requests. An SSH project runs on its server. Commands bypass the model and prompt queue. The window keeps the last 30 results per chat until you reload or quit.
- **Multiline messages:** On desktop, press **Shift+Enter** to add a line and **Enter** to send. The transcript preserves line breaks in your messages.
- **Prompt history:** Press **↑** on the first line to recall earlier messages in this chat. Press **↓** on the last line to move forward and return to your draft.
- **Code blocks:** Type three backticks to open an empty code field. Only the block uses a monospace font. **Enter** adds a line. Press **Esc** or choose **Exit block** to continue writing below it. **Remove block** keeps the text. ADE adds the Markdown fences when saving or sending. You can also paste a complete Markdown block.
- **Home and End:** In a text field, move to the start or end of the entire field. Hold **Shift** to select text. In the transcript, these keys scroll the chat.
- **Answers:** Read Markdown tables, lists, links, quotes and highlighted code. Use **Copy code** for one snippet or the copy icon on the message to keep the original Markdown. Raw HTML stays inert.
- **Files and links in chat:** Select a project file such as `Dockerfile`, `.env.local` or `src/schema.graphql` to open it in the editor. Use quotes or backticks for paths with spaces. If several files match, choose one in the search results. A bare name like `config.dev` opens the project file when it exists. Use `https://config.dev` to visit the website.
- **Browser:** Enter a host or URL and press Return or choose **Go**. ADE defaults to HTTPS, or HTTP for loopback addresses such as `localhost:3000`. The Mac uses a separate private web view. In browsers and the PWA, choose **Open externally** for sites that block embedded previews.
- **Activity:** Click **+** below your prompt to see commands and their output, edits, reads, searches and other tools in order. Click **−** to collapse the list. Each call counts once, including failed attempts. Use **Copy code** on a multiline command or its output to preserve indentation. When a command in recovered history references sensitive files or credentials, ADE shows the reason, recognized program names and any reported exit code while hiding arguments and combined output. Thoughts mark reasoning phases without showing their private text. The line above the composer shows live progress and approvals.
- **Activity history:** When you open a chat or a response finishes, ADE checks for missing activity on the project host using the selected Hermes profile. For forwarded chats it uses `GATEWAY_PROXY_KEY` and `GATEWAY_PROXY_URL` from `.env`, with `gateway.proxy_url` in `config.yaml` as the fallback URL. Use HTTPS, loopback or a Tailscale IP address. The proxy may omit live updates. Expanding a summary loads that turn’s details into the current view. ADE filters common credential patterns and hides sensitive file contents. Review tool output before sharing it. The saved chat stays unchanged.
- **Tools:** Check the gateway connection and the provider, terminal, MCP servers and tools reported by its profile. A local gateway can forward messages to a remote agent through `GATEWAY_PROXY_URL` or `gateway.proxy_url`. The remote agent can use different settings and tools, and the proxy may return only the answer. The direct tool list and full catalog overlap. **Check tools** shows calls from Hermes history only when the prompt sequence matches. Availability alone cannot confirm use.
- **Session IDs:** Click the copy icon on a chat tab for its stable `ade:` ID. Right-click the tab and select **Copy session ID** to see both the ADE ID and the native Hermes ID when available. Search for either ID in History or Agent Activity.
- **Permissions:** Use **Permissions** or **⌘⇧Y** to change the session mode. Enabling YOLO requires explicit desktop confirmation. An unconfirmed mode means the gateway has not verified the setting.
- **Terminal:** Use the two icons beside each pane’s close button to split that pane right or down. **⌘D** and **⌘⇧D** split the focused pane. **Ctrl+D** goes to the foreground process. Exiting a nested shell returns to its parent. When the original shell exits, the pane closes, along with its tab if it was the last pane.
- **Settings:** **Appearance** previews ten dark and ten light themes throughout the workspace. **Terminal** lets you select and preview the font family, size and prompt symbols. Under **Keyboard shortcuts**, use the pencil to record a combination or **×** to leave a command unbound. The refresh icon restores that command's default if available. Save once to apply preferences. Device access actions take effect on confirmation.

The app icon source is [ui/hermes.svg](ui/hermes.svg). The macOS build creates the icon set from its 1024 px [PNG](macos/Hermes.png). To refresh that PNG after editing the SVG, run `rsvg-convert ui/hermes.svg -o macos/Hermes.png` with librsvg installed. The terminal includes [Symbols Nerd Font Mono](https://github.com/stablyai/orca/tree/b9e7bfe565f56b3ac249b1af428191f74b20cbb0/src/renderer/src/assets/fonts) under the [SIL Open Font License](ui/SymbolsNerdFontMono-OFL.txt).

**SSH:** Use an existing OpenSSH alias or `user@host` with a trusted host key and noninteractive authentication. Test the destination in Terminal first. Enter the path on that machine. Use the absolute Hermes executable path if the noninteractive shell cannot find `hermes`. ACP and file operations run there. Gateway controls such as session YOLO require permission for SSH forwarding to the remote loopback gateway.

### Agent profiles and voice

On the Mac, open **Settings → Agent profiles** and choose a saved installation and profile. These controls require a Hermes launcher with `--print-runtime-command` and the profile and configuration APIs. Changes go directly to that host when you confirm them, even if you later cancel ADE preferences. A forwarding proxy can use different settings.

- Create a profile without copying credentials, or change its display name while keeping its ID and chats. Hermes can still share logins from the default profile. Inherited credentials can only be removed from their owning profile. In **Model and reasoning**, choose a provider to see its models. This sets defaults for new sessions. The chat picker checks the session’s current provider catalog each time you open it.
- **Providers and credentials** lists existing connections before the Hermes OAuth or key/token prompt. **Update** gives the new credential first priority. Test it before removing the previous one. Removing a credential may affect other profiles sharing it. ADE excludes the temporary terminal from pane snapshots.
- **Personality and memory** lets you select a personality, edit instructions, switch memory features on or off and inspect the profile's local Markdown files. External memory stores are not included.
- **Voice** offers provider-specific voices, models, languages and host devices. Choose **Custom** for an unlisted value. Click the speaker on a completed reply to send its text to that profile’s speech provider. This may incur charges. Stop interrupts playback; provider work already requested can continue. The composer uses device dictation and waits for you to send the draft.

### Usage and limits

Click **Usage** below the chat composer. ADE reads the current session on the project host, checks the profile’s gateway and, for forwarded chats, looks up the same session on the configured Hermes proxy. Use **Refresh** to check again. You can keep working while those requests run.

- **Context window** shows the current occupancy and remaining capacity when Hermes supplies both values. A session can process more tokens than fit in one window.
- **Session tokens** include input, cache reads, cache writes and output. Reasoning tokens are already part of output. ADE shows actual USD charges when available and labels estimates separately. A zero estimate may exclude a subscription.
- **Response time** runs from the start of a turn through completion, including tools and time waiting for your input. For older replies, **≈** marks a duration recovered from matching history. Each reply shows its token count when ADE can measure the change in the same session’s counters. Restart the background service when safe after upgrading to start recording these measurements.
- **Models and subagents** show individual counters when Hermes exposes them. The proxy may only return a session total and a limited list of recent children. ADE keeps these figures separate to avoid counting the same work twice.
- **Provider limits** shows reported, unexpired quotas for models used by the conversation and its subagents. Account limits can be shared with other chats. A dash means the data is missing.
- When Hermes streams public text, it appears in the chat. During a proxy turn, ADE also checks for a public update and shows recent tool activity with elapsed time. Some models send their first public text at the end. Private reasoning stays hidden.

### Read a conversation by ID

An agent with permission to read the same Mac's ADE workspace can use the installed app from a terminal. Replace `ade:…` with the full copied ID:

```sh
"/Applications/Hermes ADE.app/Contents/MacOS/hermes-ade" session 'ade:…'
```

The command prints one JSON snapshot with the conversation text, project, profile, Hermes ID and reported activity. It reads the saved workspace even when the service is offline. It accepts an exact native Hermes ID if it identifies one chat. The ID grants no access by itself. The command cannot attach to a running agent or send messages. Treat the output as private: text and tool titles may contain sensitive data.

## Manage the background service

After upgrading from an older service, restart it once when your jobs are finished to enable branch discovery in the sidebar, project-wide file search, Git statistics, recent commits and whitespace filtering. Reloading only the UI keeps the current service and sessions running.

With Hermes ADE active, open **Service** in the macOS menu bar. **Start** reconnects or starts the service. **Stop** leaves the window open with a start button. **Restart** reloads the service and workspace. Save your work first: confirming Stop or Restart ends live terminal sessions, disconnects phones and can interrupt agent turns.

Closing the window or quitting the desktop leaves `hermes-aded` running. Reopening the app reconnects to that process. The workspace automatically saves projects, tabs, their order, drafts, splits and preferences. Closing a terminal tab explicitly ends its shells.

After a temporary network failure, the terminal retries the same shell and continues from the last received output. The service keeps up to 1 MiB per pane in memory and saves the last 64 KiB to disk about once a second when output changes. After a service restart or reboot, opening a terminal tab automatically starts a fresh shell in the project directory for each disconnected pane. Saved output appears above the prompt. Previous processes and shell variables are lost. ADE never runs saved commands again. If the shell cannot start, choose **Retry** in the pane header.

- State lives in `~/.hermes-ade` or a private `ADE_HOME` directory (mode `0700`). Treat it as sensitive. It holds plaintext conversations, queued prompts, recent terminal output, file snapshots, drafts and device credentials. Keep it out of Git and shared storage.
- The service binds to `127.0.0.1:47838` by default (`ADE_PORT` changes it). The desktop reads the private endpoint file. Opening the port in an ordinary browser does not grant desktop access.
- **Reload UI** saves pending layout changes and reloads the web view in place. If a rebuild replaced the executable, it launches the new desktop process. Both paths leave the service running. Mobile clients still use the service’s interface. If **Service** shows a previous build, finish active work before using **Restart Background Service** to install service features.
- **Upgrading from the first build:** the legacy daemon has no shutdown endpoint. Finish active work, quit the GUI, stop the matching `hermes-aded` in Activity Monitor once, then reopen the application. Never stop unrelated Hermes processes.
- **Startup failure:** check `~/.hermes-ade/daemon.log`, directory permissions and port availability, then click **Start service**. Keep `endpoint.json` private. The launcher refuses incompatible service versions.

## Private web access and PWA installation

Web access is off by default. Pairing grants access to projects and interactive shells, including configured SSH hosts. Use trusted devices signed in to the same Tailscale network, restrict the tailnet policy to the intended users and keep the Mac awake. Tagged clients without a user identity cannot connect. Never use Funnel.

1. On the Mac, open **Settings → Web & devices**. If prompted to upgrade the service, finish your terminal sessions and agent jobs before choosing **Service → Restart Background Service**.
2. Check the detected HTTPS URL and choose **Enable**. With MagicDNS and HTTPS enabled, ADE can configure [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) on port 8443 after confirmation. Include `:8443` when opening the URL, even on the Mac itself. This avoids conflicts with local web servers on port 443. ADE also recognizes existing private routes on 443. Verify **Private HTTPS** and **Web access · On**.
3. Open the private URL on the other device. To install, choose **Share → Add to Home Screen** in Safari on iPhone or iPad, or **Menu → Add to Home screen → Install** in Chrome on Android. Open the installed app before pairing, as its storage may be separate from the browser.
4. On the Mac, choose **Pair device**. Paste the single-use link into the app within two minutes, or scan the QR code to open it in a browser. Name the device and confirm. Each client stores its own credential.

**Revoke** disconnects one device. **Disable** revokes all devices and invitations and leaves the Serve route in place. Signing out clears only the local credential. The web app requires a connection; its offline screen offers a retry without caching workspace data.

An existing `ADE_TAILNET_URL` environment variable overrides the stored access setting. Remove the variable from the service environment and restart it to manage access from Settings.

The phone uses the desktop’s layout and processes. Concurrent changes to a layout revision are rejected. Copy unsaved drafts before reloading after a conflict. A sleeping or disconnected Mac cannot serve the workspace.

## Verification and boundaries

On macOS, run the full check against your working directory:

```sh
npm ci
npm run verify
```

This checks formatting, builds the UI and service, runs Rust and Python tests, runs all browser tests in Chromium and WebKit, then builds and verifies a signed temporary app. Your installed app and running service stay in place. The first run may download browsers and dependencies. If `cargo fmt` is missing, run `rustup component add rustfmt`.

**Before pushing:** Enable the [pre-push hook](.githooks/pre-push) once per clone. If you already use Git hooks, see [Contributing](CONTRIBUTING.md) first.

```sh
git config --local core.hooksPath .githooks
```

Each push checks the outgoing commit in a temporary directory with locked dependencies. Uncommitted changes stay out of the check. A failure stops the push. Allow several minutes for a clean build. To run the same checks on another Mac, choose **Actions → macOS checks → Run workflow** on GitHub. Pushes and pull requests do not start automatic runs.

For a quicker browser run, use `npm test` (Chromium) or `ADE_WEBKIT=1 npm test` (WebKit). The suite creates temporary projects and a temporary service and runs real Git and shell operations. `ADE_REAL_HERMES=1 npm test` also creates an empty session in the local default Hermes profile, reads its options, lists sessions and reconnects after a service restart. It sends no prompts to a provider.

The default suite covers settings, keyboard shortcuts, tab menus, worktrees, file search, Git review, terminal and chat recovery, rich messages, approvals and queue persistence. SSH uses a local stand-in; the phone-sized browser uses an isolated proxy. A test ACP peer exercises progress and approval without a paid model request. Dictation tests simulate browser and native speech events. Verify microphone permissions and live transcription separately on each platform.

The signed bundle passed `codesign --verify --deep --strict` through the Applications link. In an isolated macOS workspace, the window opened maximized, About displayed the version, Settings opened the preferences, and the native folder picker returned a project path. Quit preserved the service. Stop removed the endpoint, Start reconnected WebKit, Cancel preserved the service PID and Restart created a new one.

### Remaining implementation work

- Enforce deletion protection on the execution host before enabling Auto edits.
- Move stored device credentials to protected storage, improve persistence for large workspaces and add state migrations.
- Add automatic updates, distribution signing and notarization. Windows, Ubuntu and standalone deployment are future targets.

### Current limits and outstanding live checks

| Area | Current behavior and limits |
| --- | --- |
| Desktop | English and Spanish interface, resizable sidebars, project groups, directories and worktrees, shortcuts and command palette. Raw host, provider and some service errors remain in their original language. |
| Chat | ACP text streaming, Markdown, code, embedded ACP images, links, tool details, permissions, usage and session controls. Live proxy counters and model lists have been checked. Numeric provider quotas and permission changes still need live verification. |
| Permissions | Session YOLO requires explicit desktop confirmation and gateway acknowledgment. Auto edits stays disabled until host-side deletion protection can be verified. |
| History | Rename and archive affect ADE’s catalog. Use History’s refresh button to import up to 1,000 matching ACP sessions per profile and directory. Missing external start times display as unknown. |
| Files and Git | Existing UTF-8 text files up to 2 MiB. Saves compare the last read contents and replace the file. Replacing files may affect extended metadata and hard links. Git output is limited to 2 MiB per request. Renames appear as deletion and addition. Resolve conflicts in the terminal. |
| Browser | Isolated macOS web view, sandboxed web previews and external opening. Some sites restrict embedding or require features outside the sandbox. Only URLs entered through ADE are recorded. |
| Notifications | The bundle includes a Swift notification helper to reopen the requesting chat. Debug builds use a basic system alert. Native delivery, permission denial and click routing need testing on a configured Mac. |
| Remote access | Origin checks, pairing and revocation are exercised against a local test service. Live VPS and physical phone tests over Tailscale remain outstanding. |
