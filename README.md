# AgentArea Desktop

Thin desktop client for AgentArea — a governed agent endpoint that employees run
on their machines. Built on **Tauri 2 (Rust core) + React + Tailwind v4**.

The visual language is intentionally close to [Orca](https://github.com/stablyai/orca)
(MIT) — same Tailwind v4 + shadcn "new-york" neutral theme, with AgentArea's colours and the Inter font — because
we liked their design. We did **not** fork Orca: it's an Electron coding tool welded
to git/worktrees, whereas we need a light, governed, non-coding client. We borrow the
look (and may later borrow specific modules like the terminal view) rather than the shell.

## What it is (for now)

A Codex-style thread app: threads in the sidebar, a composer with a "where it
runs" picker under it. A thread runs either

- **locally** — Claude Code or Codex, one long-lived process per thread
  (`src-tauri/src/runners.rs`), or
- **in the cloud** — delegated to an AgentArea agent (`src/lib/cloud.ts`): the
  first message creates a task, follow-ups are `queue_message` commands to it.

For local threads you pick which **MCP servers** and **skills** from AgentArea the
agent gets. The pick is stored on the control plane as an AgentArea **client**
(one per thread, created on the first pick), which serves its MCP servers *and*
skills through one endpoint, `{API}/client-mcp/{client_id}` — the only MCP server
the local CLI sees. Either CLI runs isolated from the user's own setup: Claude
with user settings/hooks ignored and a strict MCP config; Codex with a private
`CODEX_HOME` (only `auth.json` linked in) and apps/plugins/hooks disabled.
Cloud agents use their own tools.

**Local runners.** Each local thread keeps its CLI process alive between turns,
speaking the CLI's own protocol over stdio:

- **Codex** — `codex app-server` (JSON-RPC: `thread/start|resume`,
  `turn/start`, `turn/interrupt`, approval requests as server requests).
- **Claude Code** — `claude -p --input-format stream-json`, one user message
  per turn on stdin; permission prompts come back over the same pipe
  (`--permission-prompt-tool stdio`), Stop is an `interrupt` control request.

Text streams as it is generated, and a running turn can be stopped. By default
the approval policy matches Codex's "Auto": reads, edits inside the
thread's folder and shell commands inside the OS sandbox (writes confined to
the folder, no network) run without asking; stepping outside the sandbox,
edits elsewhere and other tools ask. Asks show up as Allow / Deny cards in the
thread, its grid tile and the unified inbox. The AgentArea MCP servers are
pre-approved — they are governed on the platform side. A process that dies is
restarted (resuming its session) on the next turn; idle ones are reaped after
30 minutes; all of them exit with the app.

**Access modes.** Each local thread has a mode, picked next to the model. A
change applies from the next turn (the process restarts and resumes). Rust maps
it to flags where the process is started (`Access` in `runners.rs`) and refuses
any other value.

| Mode | Claude Code | Codex |
|---|---|---|
| Ask | `--permission-mode default`, `ask` rules for commands and edits, sandboxed Bash not auto-allowed | `approvalPolicy: untrusted`, `workspace-write`, approvals answered by the user, the folder's own `.codex` not loaded |
| Auto (default) | `--permission-mode acceptEdits`, sandboxed Bash auto-allowed | `approvalPolicy: on-request`, `workspace-write` |
| Full access | `--dangerously-skip-permissions`, sandbox off | `approvalPolicy: never`, `danger-full-access` |

In Ask, Codex still runs the read-only commands it knows (`ls`, `cat`) without
asking: it has no stricter policy. Secrets and plugin tools ask in this mode;
reading data sources and AgentArea tools (governed by the platform) do not. "Allow for this session" is not offered.
Full access has to be confirmed, covers that one thread, stays marked in the
composer, and is never what a new thread starts with; plugins can't write to
such a thread. `cap_access` is the place for an organization's limit; the
platform has no such setting yet, so nothing is capped today.

**While the agent works.** Messages sent during a turn are queued above the
composer and go out one by one as turns end. After a stop, an error or a cloud
task that needs you the queue waits: "Send queued" continues it, and a new
message goes out alone. Images pasted into a local thread are saved in the
thread's own folder (`~/AgentArea/<id>`) and attached. When the app is in the
background, a system notification tells you about an approval, a finished reply
or a failed turn (`src/lib/notify.ts`).

**Connecting apps.** "Connect an app…" in the composer's Connectors menu adds a
connector to the workspace: sign in in the browser or enter its keys, and it is
switched on in the thread. MCP servers are set up in the web app, which it opens.

**Catalog.** Everything agents can be given, in sections: Bundles (ready-made
agents with their skills and connectors), Connectors, Skills and Plugins. "All"
is an overview with what is installed first; "Installed" narrows any section to
it. A card opens its details with the one thing to do: connect, install, add to
the workspace, use in a new thread. Signed in, the platform pages and searches
the catalog (`/registries/catalog/browse`); signed out or offline, the same
published files are read directly (`src/lib/catalog.ts`), and signing in is
asked for only by an action.

**Back and Forward.** Beside the sidebar toggle, ⌘[ / ⌘] (Alt+arrows elsewhere) or
a mouse's side buttons. One history for the app, in memory (`src/lib/history.ts`,
its pure part in `historyStack.ts`): the view, what is open in it, the workspace,
the panes and the scroll. A view keeps what is open in it there: `usePlaceIn` reads
it, `goTo` is the user's click and records a step, `stayAt` doesn't; other ways of
getting somewhere go through `navigate`. Text typed and not sent outlives its view
with `useKept` (`src/lib/kept.ts`).

**Inbox.** One for every workspace: with several it sits on top of the rail, with
one in the sidebar. "Waiting for you" holds what an agent can't go on without:
local approvals and unanswered questions (`src/lib/inbox.ts`), and from
`/v1/me/inbox` tasks waiting for an approval, an answer or a higher limit,
blocked ones, and connector calls held for approval. A chosen item opens at the
side (`InboxDetail`): its conversation is read, answered and followed there, and
the open workspace stays as it is. A task without a thread here gets one that is
saved, in its own workspace, only once you write in it (`openBeside`, `peek` in
`src/store.ts`). Answers go to the task's `/input` (`src/lib/cloud.ts`); forms
and secrets open in the web app. "Open in workspace" goes to the thread itself.
"Working" lists your running tasks of every workspace (`/v1/me/tasks`) and local
threads at work (`src/lib/working.ts`). The command field (⌘K) starts a task with
any agent of any workspace, or Claude or Codex here with a chosen model and folder.
Its menu (`src/components/AgentPicker.tsx`) switches between Local and Cloud, with
CLIs or workspaces on the left; typing searches both. The last choice is kept.
Events are kept per workspace (`feeds` in `src/lib/events.ts`).
Local threads of other workspaces stay in memory (`away` in `src/store.ts`) while
their agent works or needs the user. A cloud thread catches up with its task's
log each time it is opened.

**Files.** The sidebar's Files screen shows the workspace files every agent can
read (`agentarea_data`) as a tree with a search, the open file beside it, and
puts one into a thread. The
Context panel on the right is only about the open thread.

The AgentArea MCP endpoint reaches the CLI through a local proxy
(`/proxy/agentarea/<secret>` on the app's loopback server) that adds the
app's current access token to every request, so hours-long processes never
hold a token that expires; the CLI only sees a per-thread secret.

**Events.** The inbox also lists open events of every workspace's streams
(`src/lib/events.ts`): alerts by default, or the streams you choose. Repeats of
one alert are one row, and a resolved one leaves the list. "Look into it"
starts a local agent on one event or on all of a stream's, in a folder asked for
once per stream. The thread asks before it acts, because event data comes from
outside.

**Workspaces and inbox.** A Slack-style rail switches between AgentArea
workspaces (orgs). The inbox merges the workspace's `/v1/inbox` (approvals,
escalations, questions from cloud agents) with local threads that need you:
pending approvals and replies you haven't read.

A thread keeps its runner once the first message is sent (the next turn resumes
that runner's own session).

**Storage and search.** Threads and messages are in SQLite, `threads.db` in the
app data folder (mode 0600), kept per deployment and workspace
(`src-tauri/src/threads_db.rs`, `src/lib/threads.ts`). Only changed rows are
written: within 400 ms, and at once when a turn ends or the window closes.
Streamed text is saved when it lands as a message. Vault values are replaced
with `[secret:NAME]` before writing. Threads from `localStorage` are imported
once per workspace, which counts only after the rows were read back and match;
the old copy stays as a backup. If the file can't be read, the sidebar says so
and nothing is written. The sidebar's search covers titles and message text
(FTS5; every word matches as a prefix), not tool calls.

**Views.** One pane, or up to four split like Claude desktop: drag a thread,
an app's sidebar entry or a plugin's card from the Catalog onto the main area
and drop it on a side of a pane (a plain click still opens it full-page).
Panes hold threads and apps side by side; drag a
pane's header to move it, drag a divider to resize (double-click resets).
⌘1–⌘4 focuses a pane, ⌘⇧[ / ⌘⇧] steps between panes, ⌘Enter zooms one, ⌘W
closes it, ⌘\\ splits with a new thread, ⌘T opens a new thread, ⌃1–⌃9
switches workspace. **Groups:** with two or more panes open, "Save group" (⌘S)
names the split; it appears under Groups in the sidebar and a click restores
it exactly (contents and sizes). While a group is open, layout changes save to
it; "Close group" goes back to one pane. Groups are kept per workspace in
`localStorage`, and a pane whose thread or app is gone shows a
placeholder with Remove.
Each local thread works in a folder: a picked one, or its own `~/AgentArea/<id>`;
files dropped on a thread are copied there (or read in place when a folder is
picked). Replies render as markdown; local file links become chips that open
the file (⌘-click reveals it in Finder); file edits show as "Created / Edited
file +N −M" rows with an inline diff; other tool calls expand to show input and
result.

**Plugins.** Anything with a UI is an app, whatever it is built from. The sidebar
only launches them: an entry per app shown in the sidebar (the Catalog's own
entry has a count when something needs review); a click opens the app
full-width or, dragged, in a pane. The Catalog's **Plugins** section has a card
per app with its source ("This device" or "Workspace"), an on/off switch where
the app can be turned off, "Show in sidebar" and Open, filtered by This
device / Workspace. Backends waiting for review and servers that failed sit in
a "Needs review" group on top. Each app has a details page (permissions,
backend and its Review and allow flow, errors, the server it runs on, remove /
turn off). An app comes from one of three places:

- **MCP servers on this device**, run as stdio children
  (`src-tauri/src/local_mcp.rs`); no sign-in needed. What is installed is data
  in `~/AgentArea/mcp/servers.json` (seeded with two examples: system monitor
  and budget allocator). Installed servers start when the Plugins section opens;
  tools whose `_meta.ui.resourceUri` is a `ui://` resource are apps. Servers
  with no such tool are not apps: they are listed apart under "Tools for
  agents". The bundled examples are listed below them;
  **Add plugin** installs one of those, or from the public MCP
  registry (npm → `npx -y`, PyPI → `uvx`; remote-only servers aren't
  installable yet), your own `/v0/servers` registry, or a manual command.
- **The AgentArea workspace** — its MCP Apps (`/v1/mcp-apps/`), shown once
  connected.
- **A folder in `~/AgentArea/plugins/`** — see below.

MCP Apps render like the web app's Apps page (`AppBridge` in a sandbox served
from the `aa-sandbox://` scheme, a separate origin from the main window).

**Building an app (`plugin.json`).** A folder `~/AgentArea/plugins/<id>/` with
`plugin.json` + an HTML entry, served from `aa-plugin://` into a sandboxed
iframe. A postMessage bridge gives it `threads.list` / `threads.send` /
`threads.create`. An agent can write one; an example `threads-board` is seeded
on first use. A message `threads.send` puts into a thread of Claude or Codex
gets a first line naming the plugin, and an invisible character after `@` and
after `$` before a word: it can't attach files with `@path`, call a skill with
`$name` or run a `/command`. Name files by their path instead. From then on
that thread can read its folder and the connected data; for the user's other
files it has to ask, unless it has Full access. Cloud threads get the
text as it is. A plugin can be turned off (state in `~/AgentArea/plugins-state.json`);
a turned-off app is not served at all. An optional `sidebar` page shows inline
under its sidebar entry. Remove it by deleting its folder.

**Secrets.** A vault for API keys that local agents can *use* without *seeing*
(`src-tauri/src/vault.rs`, `secrets_mcp.rs`, UI in `SecretsView`). Values live in
the OS keychain (service "AgentArea Desktop Secrets"); `~/AgentArea/secrets.json`
holds only name, description, allowed hosts and last use. The UI can set or
replace a value, never read it back.

- **Handles, not values.** At launch the app starts a local MCP server
  (streamable HTTP on `127.0.0.1:<random port>/mcp`). When the vault has
  secrets, each turn's CLI gets it as `agentarea_secrets` with a per-turn bearer
  token bound to the thread. Tools: `list_secrets`, `request_secret(name,
  purpose)` → a one-time handle `aas_…` (single use, 10 min, this thread only),
  and `http_request`. The handle can go in a header value, the URL query or the
  body. The server swaps in the value only for an allowed host (exact or
  `*.domain`, https only, http just for localhost), sends the request itself
  without following redirects, and redacts every vault value (raw, base64,
  URL-encoded) from the response as `[secret:NAME]`.
- **Pre-check.** Before a prompt goes to the CLI, any registered value in it
  (6+ chars) is replaced with `[secret:NAME]`, and a short note tells the agent
  what the markers mean. Every stdout/stderr line from the CLI is redacted the
  same way before it reaches the UI.
- **Not covered in v1.** Files the CLI's own tools read (for example Claude's
  `Read` on a `.env` holding a secret) go to the model without passing through
  us. Running commands with a secret in env is left out on purpose, because
  `echo`/`base64` would leak it.

**Data sources.** Data can be local or in the AgentArea cloud. The UI shows
which is which, and a local agent can see both.

- **What the agent sees.** Every local turn gets a second local MCP server,
  `agentarea_data` (`src-tauri/src/data_mcp.rs`). It runs at `/data` on the
  vault's loopback server and has its own per-turn bearer token. Tools:
  `list_sources`, `cloud_list({prefix})`, `cloud_read({path})` (text only,
  ≤1 MiB, passed through the vault redactor).
  - Local sources: each enabled `fs` plugin's granted folder, plus the
    thread's folder. The agent reads them with its own file tools. Claude gets
    each plugin folder as `--add-dir`, with `Edit`/`Write` there denied, so
    it can read but not edit. Codex's workspace-write sandbox already reads
    anywhere and writes only in the thread folder.
  - Cloud source: the workspace library (`/v1/files`). The access token, API
    base and workspace go to Rust per turn and live only in that turn's
    memory. They are never put in args or in files the agent can read.
  - A short note added to each prompt lists the sources and explains that
    `agentarea://files/<path>` means a workspace file readable with
    `cloud_read`.
- **What the user sees.** A read-only chip in the composer ("Data · 1 local ·
  1 cloud") lists the same sources.
- **Plugins.** A plugin that declares `"permissions": ["fs", "cloud"]` gets
  `cloud.info`, `cloud.list({prefix})`, `cloud.read({path})` and
  `cloud.setRoot({prefix})`. Paths are relative to the plugin's cloud root
  (default `wiki/`, stored as `cloudRoots` in `~/AgentArea/plugins-state.json`)
  and can't leave it. Requests go through `apiRequest`, so the plugin never
  sees a token. `threads.attachCloud({path})` attaches an
  `agentarea://files/…` reference.
- **Plugin backends.** A plugin can declare an MCP server in `plugin.json`
  (`"server": {"local": {...}, "cloud": {"instance": "plugin:<id>"}}`). It runs
  locally (a stdio child) or as the workspace's MCP instance `plugin:<id>`,
  only after the user reviews and allows it. The approved version runs from
  a read-only copy, and later folder changes wait for another review. It is
  reachable at one local URL either way:
  `/plugins/<id>/mcp` on the loopback server. Local agents get it as
  `plugin_<id>`; the plugin's page uses `plugin.tools()` / `plugin.call()`.
  Design: [docs/plugin-backends.md](docs/plugin-backends.md); example:
  `examples/plugins/backend-demo/`.
- **LLM Wiki.** The example plugin (`examples/plugins/llm-wiki/`) shows
  "Local · folder" and "Cloud · AgentArea · workspace / root" trees side by
  side, with one filter across both. The viewer shows a source badge; hashes
  look like `#local:…` and `#cloud:…`.

Later the desktop also becomes the gate for launching agents; that is not
built yet.

## Develop

```bash
pnpm install
pnpm tauri dev      # native window + Vite HMR
pnpm build          # typecheck + frontend build
cd src-tauri && cargo test            # unit tests
cargo test -- --ignored e2e_ --nocapture   # against the real claude / codex CLIs
```

Dev builds are ad-hoc signed, so macOS forgets Keychain and privacy grants on
every rebuild. Run `scripts/dev-signing-setup.sh` once: it creates a local
self-signed code-signing identity, and a cargo runner (`scripts/dev-run.sh`)
signs each dev build with it so the grants stick. The runner also starts the app
from a small bundle, `target/debug/AgentArea Dev.app`: without one macOS gives it
no name, no icon and no notifications that can be clicked or answered.

## License

Apache-2.0 — see [LICENSE](LICENSE). Third-party notices (Orca theme, Inter
font) are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Layout

```
src/
  App.tsx              # shell: top bar, sessions sidebar, chat + MCP/skill pickers
  store.ts             # sessions, catalog, auth (zustand)
  data.ts              # session types + offline mock catalog
  lib/api.ts           # AgentArea REST: catalog + per-session client
  lib/local.ts         # thread processes: run/approve/stop + claude/codex event parsing
  lib/threads.ts       # threads on disk: load/import, write what changed, search
  lib/vault.ts         # vault secrets: list/create/update/delete (no reads of values)
  lib/localMcp.ts      # local MCP servers: install/start, tools/list → apps
  lib/registry.ts      # Recommended list + MCP registry search → servers.json specs
  lib/cloud.ts         # delegate a thread to a cloud agent (tasks + SSE)
  lib/cloudFiles.ts    # workspace files (/v1/files) for "cloud" plugins
  lib/cloudPaths.ts    # pure path checks + one-level views of the flat file list
  lib/fileTree.ts      # the flat file list as a tree, and its rows on screen
  lib/utils.ts         # cn()
  styles.css           # Orca-derived Tailwind v4 theme tokens (light/dark)
src-tauri/             # Rust core: OAuth loopback, runners (persistent CLI
                       # processes), threads database (threads_db.rs), local
                       # MCP runtime,
                       # vault (keychain) + secrets MCP server, data MCP
                       # server (data_mcp.rs: local + cloud data sources),
                       # AgentArea MCP proxy (secrets_mcp.rs), plugin
                       # backends + their gateway (plugin_backends.rs)
```
