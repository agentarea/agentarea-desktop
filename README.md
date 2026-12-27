# AgentArea Desktop

Thin desktop client for AgentArea — a governed agent endpoint that employees run
on their machines. Built on **Tauri 2 (Rust core) + React + Tailwind v4**.

The visual language is intentionally close to [Orca](https://github.com/stablyai/orca)
(MIT) — same Tailwind v4 + shadcn "new-york" neutral theme and Geist font — because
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
asking: it has no stricter policy. "Allow for this session" is not offered.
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

**On this Mac, through AgentArea.** A thread can also run as a platform task done
by Claude Code or Codex on this Mac, so the same task is visible and can be
steered in the web app. It is off until turned on in the runner picker, per
deployment, workspace and account (`src/lib/machine.ts`, `src-tauri/src/machine.rs`).
Turning it on creates a personal join token as the signed-in user and starts the
platform's `agentarea dataplane --personal` as a child. The token goes in a 0600
file that is removed once the machine has joined; from then on the machine has a
key of its own. State, CLI profiles and `folders.json` are in `machine/<hash>/`
in the app data folder. The child starts with the app when left on, restarts
with a growing delay (1 s to 1 min), and stops on quit, sign-out, a switch of
deployment and when turned off. "Remove this Mac" also revokes it in the
workspace.

Such a thread is a cloud thread with `machine` set: `machine_folder` in its task
is a random key that `folders.json` maps to the path. The app never sends the path
itself, though the commands and output shown in the workspace can contain it.
Model and thinking level are fixed by the first message. The platform's approvals
apply, so there is no access mode, and no attachments.

The `agentarea` binary is not bundled (about 155 MB) and the platform's releases
don't carry it yet: set `AGENTAREA_BIN` to its path. A server that doesn't have
`personal` in its join-token schema (`/openapi.json`) leaves the option disabled,
since it would make a token that shares the Mac with the workspace.

**Connecting apps.** "Connect an app…" in the composer's Connectors menu adds a
connector to the workspace: sign in in the browser or enter its keys, and it is
switched on in the thread. MCP servers are set up in the web app, which it opens.

The AgentArea MCP endpoint reaches the CLI through a local proxy
(`/proxy/agentarea/<secret>` on the app's loopback server) that adds the
app's current access token to every request, so hours-long processes never
hold a token that expires; the CLI only sees a per-thread secret.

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
an app's sidebar entry or an app card from the Apps screen onto the main area
and drop it on a side of a pane (a plain click still opens it full-page).
Panes hold threads and apps side by side; drag a
pane's header to move it, drag a divider to resize (double-click resets).
⌘1–⌘4 focuses a pane, ⌘[ / ⌘] steps between panes, ⌘Enter zooms one, ⌘W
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

**Apps.** Anything with a UI is an app, whatever it is built from. The sidebar
only launches them: one **Apps** entry (with a count when something needs
review) and an entry per app shown in the sidebar; a click opens the app
full-width or, dragged, in a pane. The **Apps** screen is the catalog: a card
per app with its source ("This device" or "Workspace"), an on/off switch where
the app can be turned off, "Show in sidebar" and Open, filtered by All / This
device / Workspace. Backends waiting for review and servers that failed sit in
a "Needs review" group on top. Each app has a details page (permissions,
backend and its Review and allow flow, errors, the server it runs on, remove /
turn off). An app comes from one of three places:

- **MCP servers on this device**, run as stdio children
  (`src-tauri/src/local_mcp.rs`); no sign-in needed. What is installed is data
  in `~/AgentArea/mcp/servers.json` (seeded with two examples: system monitor
  and budget allocator). Installed servers start when the Apps screen opens;
  tools whose `_meta.ui.resourceUri` is a `ui://` resource are apps. Servers
  with no such tool are not apps: they are listed apart under "Tools for
  agents". **Add app** installs from a bundled Recommended list, the public MCP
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
on first use. It can be turned off (state in `~/AgentArea/plugins-state.json`);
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
signs each dev build with it so the grants stick.

## License

Apache-2.0 — see [LICENSE](LICENSE). Third-party notices (Orca theme, Geist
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
  lib/machine.ts       # this Mac as the user's machine in a workspace
  lib/cloudFiles.ts    # workspace files (/v1/files) for "cloud" plugins
  lib/cloudPaths.ts    # pure path checks + one-level views of the flat file list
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
