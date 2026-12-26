use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

mod capabilities;
mod claude_models;
mod data_mcp;
mod keychain;
mod local_mcp;
mod mcp_sandbox;
mod notifications;
mod open_local;
mod reach;
mod plugin_exec;
mod tools_off;
mod usage;
mod plugin_backends;
mod plugin_trust;
mod plugins;
mod repo;
mod runners;
mod secrets;
mod secrets_mcp;
mod share_link;
pub mod state_db;
mod thread_files;
mod threads_db;
mod vault;
mod web;

/// What the browser shows once it comes back: whether the sign-in went through.
fn callback_page(query: &str) -> String {
    let (title, text) = if query.split('&').any(|p| p.starts_with("code=")) {
        ("You're signed in", "You can close this tab and go back to AgentArea.")
    } else {
        ("You're not signed in", "Close this tab and go back to AgentArea to try again.")
    };
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>AgentArea</title><style>\
         :root{{color-scheme:light dark}}\
         body{{font-family:-apple-system,system-ui,sans-serif;display:grid;place-content:center;min-height:90vh;margin:0;text-align:center}}\
         h1{{font-size:28px;font-weight:600;letter-spacing:-.02em;margin:0 0 8px}}p{{margin:0;opacity:.7}}\
         </style></head><body><h1>{title}</h1><p>{text}</p></body></html>"
    )
}

/// Run a one-shot loopback HTTP server on 127.0.0.1:`port`, wait for the OAuth
/// redirect (`GET /callback?code=…&state=…`), reply with a small "you can close
/// this" page, and return the raw query string to the frontend.
///
/// The frontend invokes this (it starts listening immediately), then opens the
/// system browser at Hydra's authorize URL. When the user finishes signing in,
/// Hydra redirects here, the server captures the code, and the promise resolves.
#[tauri::command]
async fn await_oauth_redirect(port: u16) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let listener = TcpListener::bind(("127.0.0.1", port))
            .map_err(|e| format!("loopback bind on :{port} failed: {e}"))?;
        // Give up if the browser never comes back (e.g. the auth server showed an
        // error page), so the port is freed and the user can try again.
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("loopback setup failed: {e}"))?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if std::time::Instant::now() > deadline {
                        return Err("Sign-in didn't come back to the app. Try again.".to_string());
                    }
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
                Err(e) => return Err(format!("loopback accept failed: {e}")),
            }
        };
        stream
            .set_nonblocking(false)
            .map_err(|e| format!("loopback setup failed: {e}"))?;

        let mut buf = [0u8; 4096];
        let n = stream
            .read(&mut buf)
            .map_err(|e| format!("loopback read failed: {e}"))?;
        let req = String::from_utf8_lossy(&buf[..n]);

        // First request line: "GET /callback?code=...&state=... HTTP/1.1"
        let target = req
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .unwrap_or("");
        let query = target.splitn(2, '?').nth(1).unwrap_or("").to_string();

        let body = callback_page(&query);
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();

        if query.is_empty() {
            Err("no query string in redirect".to_string())
        } else {
            Ok(query)
        }
    })
    .await
    .map_err(|e| format!("loopback task join error: {e}"))?
}

#[derive(Clone, Serialize)]
struct AgentLine {
    session_id: String,
    line: String,
    #[serde(flatten)]
    stamp: runners::Stamp,
}

#[derive(Clone, Serialize)]
struct AgentApproval {
    session_id: String,
    #[serde(flatten)]
    approval: runners::Approval,
    #[serde(flatten)]
    stamp: runners::Stamp,
}

#[derive(Clone, Serialize)]
struct AgentResolved {
    session_id: String,
    id: String,
    #[serde(flatten)]
    stamp: runners::Stamp,
}

#[derive(Clone, Serialize)]
struct AgentTurnEnd {
    session_id: String,
    error: Option<String>,
    interrupted: bool,
    #[serde(flatten)]
    stamp: runners::Stamp,
}

/// What the thread processes tell the UI, as Tauri events.
fn emit_agent(app: &AppHandle, session_id: &str, stamp: runners::Stamp, event: runners::Event) {
    let session_id = session_id.to_string();
    let _ = match event {
        runners::Event::Line(line) => app.emit("agent-line", AgentLine { session_id, line, stamp }),
        runners::Event::Approval(approval) => app.emit("agent-approval", AgentApproval { session_id, approval, stamp }),
        runners::Event::Resolved(id) => app.emit("agent-approval-resolved", AgentResolved { session_id, id, stamp }),
        runners::Event::TurnEnd { error, interrupted } => {
            app.emit("agent-turn-end", AgentTurnEnd { session_id, error, interrupted, stamp })
        }
    };
}

/// A GUI app on macOS doesn't inherit the shell PATH, so look where the CLI
/// installers put the binaries before falling back to PATH.
fn cli_bin(name: &str) -> PathBuf {
    if let Ok(p) = std::env::var(format!("{}_BIN", name.to_uppercase())) {
        return PathBuf::from(p);
    }
    let home = std::env::var("HOME").unwrap_or_default();
    [
        format!("{home}/.local/bin/{name}"),
        format!("/opt/homebrew/bin/{name}"),
        format!("/usr/local/bin/{name}"),
    ]
    .into_iter()
    .map(PathBuf::from)
    .find(|p| p.exists())
    .unwrap_or_else(|| PathBuf::from(name))
}

/// Whether this Claude Code has an option. One that doesn't say so in time counts
/// as one that hasn't, and is asked again next time.
fn claude_knows(bin: &std::path::Path, option: &str, patience: Duration) -> bool {
    /// By file, its size and time: an update changes them.
    type Asked = HashMap<(PathBuf, u64, Option<std::time::SystemTime>), String>;
    static ASKED: std::sync::LazyLock<Mutex<Asked>> = std::sync::LazyLock::new(Mutex::default);
    let file = bin.canonicalize().ok().and_then(|p| p.metadata().ok().map(|m| (p, m.len(), m.modified().ok())));
    if let Some(help) = file.as_ref().and_then(|f| ASKED.lock().ok()?.get(f).cloned()) {
        return help.contains(option);
    }
    let Some(help) = claude_help(bin, patience) else { return false };
    let knows = help.contains(option);
    if let (Some(f), Ok(mut asked)) = (file, ASKED.lock()) {
        asked.insert(f, help);
    }
    knows
}

fn claude_help(bin: &std::path::Path, patience: Duration) -> Option<String> {
    use std::process::Stdio;
    let mut child = Command::new(bin).arg("--help").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut help = String::new();
        let _ = tx.send(stdout.read_to_string(&mut help).is_ok().then_some(help));
    });
    let help = rx.recv_timeout(patience).ok().flatten();
    let _ = child.kill();
    let _ = child.wait();
    help.filter(|h| !h.is_empty())
}

/// Model names and effort levels go into CLI args and a TOML value: keep them plain.
fn check_name(v: &str) -> Result<(), String> {
    if v.is_empty() || v.len() > 64 || !v.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
        return Err(format!("invalid model or effort: {v}"));
    }
    Ok(())
}

/// A private CODEX_HOME holding only the user's login: no user config, hooks,
/// skills or plugins, and session files stay inside the app.
fn codex_home(data_dir: &std::path::Path) -> Result<PathBuf, String> {
    let home = data_dir.join("codex-home");
    std::fs::create_dir_all(&home).map_err(|e| format!("codex home: {e}"))?;
    let auth = PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".codex/auth.json");
    let link = home.join("auth.json");
    if auth.exists() && !link.exists() {
        #[cfg(unix)]
        std::os::unix::fs::symlink(&auth, &link).map_err(|e| format!("codex auth: {e}"))?;
    }
    Ok(home)
}

#[derive(Serialize)]
struct CodexModel {
    slug: String,
    name: String,
    default_effort: Option<String>,
    efforts: Vec<String>,
    /// what a thread without a model of its own runs with
    default: bool,
}

/// Models the user's Codex account offers: `model/list` from `codex app-server`,
/// else the CLI's own cache (our private CODEX_HOME first, then ~/.codex).
/// Empty if neither works.
#[tauri::command]
async fn codex_models(app: AppHandle) -> Vec<CodexModel> {
    let data_dir = app.path().app_data_dir().ok();
    tauri::async_runtime::spawn_blocking(move || {
        let listed = data_dir
            .as_deref()
            .and_then(|d| codex_home(d).ok())
            .and_then(|home| runners::codex_model_list(&cli_bin("codex"), &home).ok())
            .unwrap_or_default();
        let models: Vec<CodexModel> = listed
            .iter()
            .filter(|m| m["hidden"] != true)
            .filter_map(|m| {
                let slug = m["model"].as_str().or(m["id"].as_str())?.to_string();
                Some(CodexModel {
                    name: m["displayName"].as_str().unwrap_or(&slug).to_string(),
                    slug,
                    default: m["isDefault"] == true,
                    default_effort: m["defaultReasoningEffort"].as_str().map(String::from),
                    efforts: m["supportedReasoningEfforts"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|e| e["reasoningEffort"].as_str().map(String::from))
                        .collect(),
                })
            })
            .collect();
        if models.is_empty() {
            cached_codex_models(data_dir.as_deref())
        } else {
            models
        }
    })
    .await
    .unwrap_or_default()
}

/// The user's Codex (ChatGPT) subscription windows, from the private CODEX_HOME.
#[tauri::command]
async fn codex_limits(app: AppHandle) -> usage::Limits {
    let data_dir = app.path().app_data_dir().ok();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(home) = data_dir.as_deref().and_then(|d| codex_home(d).ok()) else {
            return usage::Limits { state: "error", plan: None, windows: Vec::new(), message: Some("no app data folder".into()) };
        };
        usage::codex_limits_blocking(&cli_bin("codex"), &home)
    })
    .await
    .unwrap_or_else(|e| usage::Limits { state: "error", plan: None, windows: Vec::new(), message: Some(e.to_string()) })
}

fn cached_codex_models(data_dir: Option<&std::path::Path>) -> Vec<CodexModel> {
    let home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
    let candidates = [data_dir.map(|d| d.join("codex-home/models_cache.json")), Some(home.join(".codex/models_cache.json"))];
    let Some(json) = candidates.into_iter().flatten().find_map(|p| std::fs::read_to_string(p).ok()) else {
        return Vec::new();
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&json) else { return Vec::new() };
    v["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| m["visibility"] == "list")
        .filter_map(|m| {
            let slug = m["slug"].as_str()?.to_string();
            Some(CodexModel {
                name: m["display_name"].as_str().unwrap_or(&slug).to_string(),
                slug,
                default: false,
                default_effort: m["default_reasoning_level"].as_str().map(String::from),
                efforts: m["supported_reasoning_levels"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|l| l["effort"].as_str().map(String::from))
                    .collect(),
            })
        })
        .collect()
}

/// Accept only a UUID's charset: ids end up in paths and CLI arguments.
fn check_id(id: &str) -> Result<(), String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return Err(format!("invalid id: {id}"));
    }
    Ok(())
}

/// What a turn asks of the thread's process (see `run_agent`).
struct TurnArgs {
    runner: String,
    session_id: String,
    prompt: String,
    resume_id: Option<String>,
    mcp_url: Option<String>,
    token: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    workspace: Option<String>,
    workspace_name: Option<String>,
    api_base: Option<String>,
    /// the user the turn runs for: its cloud calls use this account's sign-in only
    account: Option<String>,
    tools_key: Option<String>,
    /// what the user switched off for this thread (tools_off.rs)
    tools_off: tools_off::ToolsOff,
    /// what the agent may do without asking, already capped
    access: runners::Access,
    /// The thread goes on with a session someone else shared: what the folder
    /// says about hooks, permissions and instructions isn't used.
    shared: bool,
    /// Text from outside is in it (an event): reads beyond its folder and the
    /// connected data ask. The folder's instructions are used, its settings aren't:
    /// they could open other folders and the network again.
    outside: bool,
}

/// Run one turn of a thread through its local agent CLI — `claude` or `codex` —
/// kept running between turns (runners.rs). The turn's output arrives as
/// `agent-line` events, approvals as `agent-approval`, its end as `agent-turn-end`.
///
/// Either way the thread is isolated from the user's own CLI setup (no user
/// MCP servers, settings, hooks or plugins), and its only extra tools come from
/// `mcp_url`: the thread's AgentArea client endpoint, which serves both its MCP
/// servers and its skills. The CLIs reach it through the local proxy
/// (secrets_mcp.rs), which adds the app's live token, so a process can outlive
/// the token it started with.
///
/// `resume_id` continues a CLI session when the process has to be (re)started:
/// for claude it is our session id (the first start passes it as
/// `--session-id`), for codex the thread id it reported. A running process is
/// reused while what it was started with (runner, folder, MCP set, data
/// sources, vault, access mode, Claude's model) stays the same; otherwise it is
/// restarted.
///
/// Vault secrets: known values are swapped for `[secret:NAME]` in the prompt
/// before the CLI gets it and in every line it prints, and when the vault has
/// any the CLI also gets the local `agentarea_secrets` MCP server, where it can
/// use a secret only through a one-time handle (secrets_mcp.rs). The honest
/// boundary of v1: what the CLI's own tools read (Read on a file holding a
/// secret) goes to the model without passing us, and there is deliberately no
/// "run a command with the secret in env" (echo/base64 would leak it).
///
/// Data sources: every thread also gets the local `agentarea_data` MCP server
/// (data_mcp.rs). Local sources (plugin folders, the thread folder) are read by
/// the CLI's own file tools — Claude gets each plugin folder as `--add-dir`,
/// read-only. Cloud files (the workspace library) go through its tools, which
/// use the live token of `account` + `api_base` + `workspace`; those stay in the process's memory.
///
/// Plugin backends: each enabled plugin whose backend is reachable now (local
/// or cloud, plugin_backends.rs) is added as the MCP server `plugin_<id>`, at
/// its stable gateway URL with a bearer token for that plugin only.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn run_agent(
    app: AppHandle,
    runner: String,
    session_id: String,
    prompt: String,
    resume_id: Option<String>,
    mcp_url: Option<String>,
    token: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    workspace: Option<String>,
    workspace_name: Option<String>,
    api_base: Option<String>,
    account: Option<String>,
    tools_key: Option<String>,
    tools_off: Option<tools_off::ToolsOff>,
    access: String,
    shared: Option<bool>,
    outside: Option<bool>,
    turn: Option<String>,
    place: Option<runners::Place>,
) -> Result<(), String> {
    let args = TurnArgs {
        runner,
        session_id,
        prompt,
        resume_id,
        mcp_url,
        token,
        cwd,
        model,
        effort,
        workspace,
        workspace_name,
        api_base,
        account,
        tools_key,
        tools_off: tools_off.unwrap_or_default(),
        access: runners::cap_access(runners::Access::parse(&access)?),
        shared: shared.unwrap_or(false),
        outside: outside.unwrap_or(false),
    };
    check_id(&args.session_id)?;
    let turn = turn.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    check_id(&turn)?;
    let runners = app.state::<runners::Runners>().inner().clone();
    let session_id = args.session_id.clone();
    runners.begin(&session_id, &turn, place)?;
    let started = tauri::async_runtime::spawn_blocking(move || start_turn(&app, args)).await;
    // From here on the turn's end tells what went wrong, and only that: also to
    // a page that came after the one that asked.
    if let Err(e) = started.unwrap_or_else(|e| Err(format!("turn task: {e}"))) {
        runners.failed(&session_id, &turn, &e);
    }
    Ok(())
}

impl TurnArgs {
    /// Whether reads are limited to the thread's folder and the connected data (reach.rs).
    fn limited(&self) -> bool {
        (self.shared || self.outside) && self.access != runners::Access::Full
    }

    /// Whether the tools of one of the app's own servers wait for the user. With
    /// text from outside they do in Auto as well.
    fn asks_server(&self, name: &str) -> bool {
        let access = if self.limited() { runners::Access::Ask } else { self.access };
        access.asks_server(name)
    }

    /// Only a thread of the user's own that asks for the sake of others' text can
    /// be allowed as a whole; a shared one always asks.
    fn rules(&self, readable: impl FnOnce() -> Vec<PathBuf>) -> runners::Rules {
        let auto = (self.outside && !self.shared && self.access == runners::Access::Ask).then(|| {
            let mut settings = runners::Access::Auto.claude_settings();
            reach::claude(&mut settings, &readable());
            settings["sandbox"].take()
        });
        runners::Rules { access: self.access, guarded: self.limited(), auto }
    }

    /// The folders that stay readable when reads are limited.
    fn readable(&self, sources: &[data_mcp::Source]) -> Vec<PathBuf> {
        let local: Vec<String> = sources.iter().filter(|s| s.kind == "local").map(|s| s.location.clone()).collect();
        reach::readable(std::path::Path::new(self.cwd.as_deref().unwrap_or_default()), &local)
    }
}

fn start_turn(app: &AppHandle, a: TurnArgs) -> Result<(), String> {
    let session_id = a.session_id.as_str();
    check_id(session_id)?;
    // The workspace slug and the base go into URLs: keep both plain (no dots,
    // so no `..`).
    if let Some(w) = &a.workspace {
        if w.is_empty() || w.len() > 128 || !w.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c)) {
            return Err(format!("invalid workspace: {w}"));
        }
    }
    if let Some(b) = &a.api_base {
        if !(b.starts_with("https://") || b.starts_with("http://")) || b.chars().any(|c| c.is_whitespace()) {
            return Err(format!("invalid API base: {b}"));
        }
    }
    for v in a.model.iter().chain(a.effort.iter()) {
        check_name(v)?;
    }
    if let Some(id) = &a.resume_id {
        check_id(id)?;
    }
    a.tools_off.check()?;
    let kind = match a.runner.as_str() {
        "claude" => runners::Kind::Claude,
        "codex" => runners::Kind::Codex,
        other => return Err(format!("unknown runner: {other}")),
    };
    let runners = app.state::<runners::Runners>().inner().clone();
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    // The folder the agent works in: the one picked for the thread, or its own.
    let cwd = match &a.cwd {
        Some(dir) => PathBuf::from(dir),
        None => default_session_dir(session_id)?,
    };
    if !cwd.is_dir() {
        return Err(format!("folder not found: {}", cwd.display()));
    }

    // Values are read every turn; a secret the keychain won't give us can't
    // be redacted, so that fails the turn rather than risking a leak.
    let secrets = vault::Vault::user()?.values()?;
    let redactor = vault::Redactor::new(secrets.iter().map(|(m, v)| (m.name.as_str(), v.as_str())));
    let server = app.try_state::<secrets_mcp::SecretsMcp>().map(|s| s.inner().clone());

    // Data sources: what the agent may read, locally and in the workspace.
    let signed_in = a.token.is_some() && a.api_base.is_some();
    let local_roots = plugins::local_roots();
    let cloud_hints = plugins::cloud_roots();
    let workspace_label = a.workspace_name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "workspace".into());
    let sources = data_mcp::sources(
        &local_roots,
        &cwd,
        signed_in.then_some((workspace_label.as_str(), cloud_hints.as_slice())),
    );
    // Plugin folders outside the thread's folder get granted to Claude read-only.
    let extra_dirs: Vec<String> = local_roots
        .iter()
        .map(|r| r.path.clone())
        .filter(|r| {
            let r = PathBuf::from(r);
            !cwd.starts_with(&r) && !r.starts_with(&cwd)
        })
        .collect();

    // Plugin backends reachable now, with where they run. A thread's process
    // keeps the placement it started with; when a backend moves (placement,
    // workspace), the next turn restarts the process with the new one.
    let backend_routes = if server.is_some() { plugin_backends::global().available() } else { Vec::new() };
    let backends: Vec<String> = backend_routes.iter().map(|(id, _)| id.clone()).collect();

    // Everything the process is started with; when any of it changes, the
    // next turn restarts it. Codex takes model/effort per turn, so only
    // "back to default" needs a restart there.
    let signature = {
        let mut h = DefaultHasher::new();
        (&a.runner, &cwd, &a.mcp_url, &a.tools_key, &a.api_base, &a.account, &a.workspace, signed_in, &extra_dirs).hash(&mut h);
        a.tools_off.hash(&mut h);
        a.access.hash(&mut h);
        (a.shared, a.outside).hash(&mut h);
        serde_json::to_string(&sources).unwrap_or_default().hash(&mut h);
        secrets.iter().for_each(|(m, v)| (&m.name, v).hash(&mut h));
        server.is_some().hash(&mut h);
        backend_routes.hash(&mut h);
        match kind {
            runners::Kind::Claude => (&a.model, &a.effort).hash(&mut h),
            runners::Kind::Codex => (a.model.is_none(), a.effort.is_none()).hash(&mut h),
        }
        h.finish()
    };

    let proc = match runners.reusable(session_id, signature)? {
        Some(p) => p,
        None => {
            let (cmd, guards) = agent_command(kind, &a, &data_dir, &server, &secrets, &redactor, &sources, &extra_dirs, &backends)?;
            let codex = (kind == runners::Kind::Codex).then(|| codex_thread(&a, &cwd, &data_dir, hints(&a, server.is_some(), &secrets, &sources)));
            runners.spawn(kind, a.rules(|| a.readable(&sources)), session_id, signature, cmd, &cwd, redactor.clone(), guards, codex)?
        }
    };

    let prompt = if secrets.is_empty() { a.prompt.clone() } else { redactor.redact(&a.prompt) };
    runners.turn(&proc, &prompt, a.model.as_deref(), a.effort.as_deref())
}

/// The folder's CLAUDE.md, unless it is a link that leads out of the folder.
fn instructions(cwd: &str) -> Option<PathBuf> {
    let real = std::path::Path::new(cwd).canonicalize().ok()?;
    let file = real.join("CLAUDE.md").canonicalize().ok()?;
    (file.starts_with(&real) && file.is_file()).then_some(file)
}

/// What we tell the agent, for its system prompt: in the user's own text it would
/// become a part of a `/command`. All of it is in the process's signature.
fn hints(a: &TurnArgs, server: bool, secrets: &[(vault::SecretMeta, String)], sources: &[data_mcp::Source]) -> Option<String> {
    let mut all = Vec::new();
    if !secrets.is_empty() && !a.tools_off.server_off("agentarea_secrets") {
        let names: Vec<String> = secrets.iter().map(|(m, _)| m.name.clone()).collect();
        all.push(vault::agent_hint(&names, server));
    }
    if server && !a.tools_off.server_off("agentarea_data") {
        all.push(data_mcp::agent_hint(sources));
    }
    if a.access != runners::Access::Full {
        all.push(runners::SAY_HINT.to_string());
    }
    (!all.is_empty()).then(|| all.join("\n\n"))
}

fn codex_thread(a: &TurnArgs, cwd: &std::path::Path, data_dir: &std::path::Path, instructions: Option<String>) -> runners::CodexThread {
    runners::CodexThread {
        resume_id: a.resume_id.clone(),
        cwd: cwd.to_path_buf(),
        model: a.model.clone(),
        // The folder's config could widen the limits.
        untrusted: a.shared || a.limited(),
        limited: a.limited(),
        instructions,
        told: data_dir.join("codex-told"),
    }
}

/// Claude's `--settings`: the access mode's sandbox and rules, and the skills
/// the user switched off.
fn claude_settings(access: runners::Access, off: &tools_off::ToolsOff) -> serde_json::Value {
    let mut v = access.claude_settings();
    if let Some(skills) = off.claude_skill_overrides() {
        v["skillOverrides"] = skills;
    }
    v
}

/// The CLI command for a thread's process, and what must live as long as it
/// (bearer tokens, the proxy route, the MCP config file).
#[allow(clippy::too_many_arguments)]
fn agent_command(
    kind: runners::Kind,
    a: &TurnArgs,
    data_dir: &std::path::Path,
    server: &Option<secrets_mcp::SecretsMcp>,
    secrets: &[(vault::SecretMeta, String)],
    redactor: &vault::Redactor,
    sources: &[data_mcp::Source],
    extra_dirs: &[String],
    backends: &[String],
) -> Result<(Command, runners::Guards), String> {
    let session_id = a.session_id.as_str();
    let readable = a.limited().then(|| a.readable(sources));
    let mut guards = runners::Guards { keep: Vec::new(), files: Vec::new(), lost: Vec::new() };
    // Cloud files need a signed-in user; the token stays in this app's memory.
    let cloud = a.token.as_ref().and(a.api_base.clone()).map(|api_base| data_mcp::CloudAccess {
        api_base,
        account: a.account.clone(),
        workspace: a.workspace.clone(),
    });
    // Servers the app adds that the user switched off for this thread aren't added.
    let off = &a.tools_off;
    let secrets_turn = if secrets.is_empty() || off.server_off("agentarea_secrets") {
        None
    } else {
        server.as_ref().map(|s| (s.url(), s.issue_token(session_id)))
    };
    let data_turn = server
        .as_ref()
        .filter(|_| !off.server_off("agentarea_data"))
        .map(|s| (s.data_url(), s.issue_data_token(data_mcp::DataTurn::new(session_id, sources.to_vec(), cloud, redactor.clone()))));
    // Plugin backends: (server name, gateway URL, token) each; the token pins
    // the placement for this process and redacts results like agentarea_data.
    let plugin_turns: Vec<(String, String, secrets_mcp::PluginToken)> = match server {
        Some(s) => backends
            .iter()
            .filter(|id| !off.server_off(&format!("plugin_{id}")))
            .filter_map(|id| Some((format!("plugin_{id}"), s.plugin_url(id), s.issue_agent_plugin_token(id, redactor.clone())?)))
            .collect(),
        None => Vec::new(),
    };
    guards.lost.extend(plugin_turns.iter().map(|(_, _, t)| t.lost.clone()));
    // The AgentArea client endpoint: through the local proxy (live token) when
    // it runs, else directly with the token this turn got.
    let agentarea: Option<(String, Option<String>)> = match (a.mcp_url.clone(), a.token.clone()) {
        (Some(url), Some(token)) if !off.server_off("agentarea") => Some(match (server, &a.api_base) {
            (Some(s), Some(base)) => {
                let route = s.register_proxy(&url, base, a.account.as_deref());
                let local = (route.url.clone(), Some(route.secret.clone()));
                guards.lost.push(route.lost.clone());
                guards.keep.push(Box::new(route));
                local
            }
            _ => (url, Some(token)),
        }),
        _ => None,
    };
    let mut cmd = match kind {
        runners::Kind::Claude => {
            let mut settings = claude_settings(a.access, off);
            if a.shared {
                settings["disableAllHooks"] = true.into();
            }
            if let Some(dirs) = &readable {
                reach::claude(&mut settings, dirs);
            }
            // Local data sources: readable, never edited (`//` = absolute path in a
            // rule). A folder whose path would read as a pattern isn't added rather
            // than left writable.
            let data: Vec<&str> = extra_dirs.iter().map(|d| d.trim_end_matches('/')).filter(|d| !d.contains(['*', '?', '[', ']', '(', ')', '\\', '!'])).collect();
            if !data.is_empty() {
                settings["permissions"]["deny"] = data.iter().flat_map(|d| [format!("Edit(/{d}/**)"), format!("Write(/{d}/**)")]).collect();
            }
            // Said as rules: the folder's own settings may allow them.
            if let Some(ask) = settings.pointer_mut("/permissions/ask").and_then(|v| v.as_array_mut()) {
                ask.extend(plugin_turns.iter().map(|(name, _, _)| serde_json::json!(format!("mcp__{name}"))));
            }
            let mut cmd = Command::new(cli_bin("claude"));
            // One process per thread: user turns come in on stdin as stream-json,
            // permission prompts go to us over the same pipe (`stdio`).
            cmd.args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"])
                .arg("--include-partial-messages")
                .args(["--permission-prompt-tool", "stdio"])
                // Isolated from the user's own setup: no user MCP servers or settings.
                // A shared thread doesn't take the folder's either: they run hooks and
                // an `apiKeyHelper` before the first answer, and `disableAllHooks`
                // stops only the hooks.
                .args(["--strict-mcp-config", "--setting-sources", if a.shared || a.limited() { "" } else { "project" }])
                .args(a.access.claude_args())
                .arg("--settings")
                .arg(settings.to_string());
            // Reads anywhere on the computer unasked, or in the folder only. Unless
            // they are named here, Glob and Grep aren't there at all.
            if a.shared || a.outside {
                cmd.args(["--allowedTools", "Read(./**)", "Glob(./**)", "Grep(./**)"]);
            } else {
                cmd.args(["--allowedTools", "Read", "Glob", "Grep"]);
            }
            if a.limited() && !a.shared {
                // The project's instructions come with its settings, and those stay out.
                if let Some(file) = instructions(a.cwd.as_deref().unwrap_or_default()) {
                    cmd.arg("--append-system-prompt-file").arg(file);
                }
            }
            if let Some(hints) = hints(a, server.is_some(), secrets, sources) {
                cmd.arg("--append-system-prompt").arg(hints);
                // A resumed session would go on with the prompt it recorded. A CLI
                // that doesn't know the option doesn't start with it.
                if a.resume_id.is_some() && claude_knows(&cli_bin("claude"), "--system-prompt-snapshot", Duration::from_secs(2)) {
                    cmd.args(["--system-prompt-snapshot", "off"]);
                }
            }
            // Tools the user switched off: a denied tool isn't offered to the model.
            let denied = off.claude_denied();
            if !denied.is_empty() {
                cmd.arg("--disallowedTools").args(&denied);
            }
            match &a.resume_id {
                Some(id) => cmd.args(["--resume", id]),
                None => cmd.args(["--session-id", session_id]),
            };
            if let Some(m) = &a.model {
                cmd.args(["--model", m]);
            }
            if let Some(e) = &a.effort {
                cmd.args(["--effort", e]);
            }
            let mut servers = serde_json::Map::new();
            if let Some((url, bearer)) = &agentarea {
                let mut s = serde_json::json!({ "type": "http", "url": url });
                if let Some(token) = bearer {
                    s["headers"] = serde_json::json!({ "Authorization": format!("Bearer {token}") });
                }
                servers.insert("agentarea".into(), s);
            }
            if let Some((url, turn)) = &secrets_turn {
                servers.insert("agentarea_secrets".into(), serde_json::json!({
                    "type": "http", "url": url,
                    "headers": { "Authorization": format!("Bearer {}", turn.token) },
                }));
            }
            if let Some((url, turn)) = &data_turn {
                servers.insert("agentarea_data".into(), serde_json::json!({
                    "type": "http", "url": url,
                    "headers": { "Authorization": format!("Bearer {}", turn.token) },
                }));
            }
            for (name, url, token) in &plugin_turns {
                servers.insert(name.clone(), serde_json::json!({
                    "type": "http", "url": url,
                    "headers": { "Authorization": format!("Bearer {}", token.token) },
                }));
            }
            for dir in &data {
                cmd.arg("--add-dir").arg(dir);
            }
            if !servers.is_empty() {
                // Claude reads MCP headers only from a config file; it carries
                // bearer tokens, so it is 0600 in the app's own state and removed
                // when the process ends (argv would show them in `ps`). Named per
                // process: a replaced one is cleaned up after the new one started.
                let state_dir = data_dir.join("sessions").join(session_id);
                std::fs::create_dir_all(&state_dir).map_err(|e| format!("session dir: {e}"))?;
                let path = state_dir.join(format!("mcp-{}.json", uuid::Uuid::new_v4()));
                let cfg = serde_json::json!({ "mcpServers": servers });
                write_private(&path, &cfg.to_string()).map_err(|e| format!("mcp config: {e}"))?;
                cmd.arg("--mcp-config").arg(&path);
                for name in servers.keys().filter(|n| !a.asks_server(n)) {
                    cmd.args(["--allowedTools", &format!("mcp__{name}")]);
                }
                guards.files.push(path);
            }
            cmd
        }
        runners::Kind::Codex => {
            let home = codex_home(data_dir)?;
            let approval = |server: &str| if a.asks_server(server) { "prompt" } else { "approve" };
            let program = cli_bin("codex");
            // It starts itself again in the sandbox, where a link to it may be out of reach.
            let program = readable.as_ref().and_then(|_| program.canonicalize().ok()).unwrap_or(program);
            let mut cmd = Command::new(&program);
            cmd.env("CODEX_HOME", &home).arg("app-server").args(["--disable", "apps", "--disable", "plugins", "--disable", "hooks"]);
            match &readable {
                Some(dirs) => reach::codex(dirs, &program).iter().for_each(|v| {
                    cmd.arg("-c").arg(v);
                }),
                None => {
                    cmd.arg("-c").arg(format!("sandbox_mode=\"{}\"", a.access.codex_policy().1));
                }
            }
            if a.shared {
                // No AGENTS.md; `.codex` isn't read in a folder it doesn't trust (runners.rs).
                // Skills are found there all the same: they aren't listed to the model.
                cmd.args(["-c", "project_doc_max_bytes=0", "-c", "skills.include_instructions=false"]);
            }
            // Skills and tools the user switched off. The app's own servers are
            // simply not added above; others only if the private config has them.
            let app_servers: Vec<String> = ["agentarea", "agentarea_data", "agentarea_secrets"]
                .iter()
                .map(|s| s.to_string())
                .chain(plugin_turns.iter().map(|(name, _, _)| name.clone()))
                .collect();
            let configured = std::fs::read_to_string(home.join("config.toml")).unwrap_or_default();
            let present = |s: &str| match s {
                "agentarea" => agentarea.is_some(),
                "agentarea_data" => data_turn.is_some(),
                "agentarea_secrets" => secrets_turn.is_some(),
                _ => app_servers.iter().any(|n| n == s) || configured.contains(&format!("[mcp_servers.{s}]")),
            };
            cmd.args(off.codex_args(present, |s| app_servers.iter().any(|n| n == s)));
            if let Some((url, bearer)) = &agentarea {
                cmd.arg("-c")
                    .arg(format!("mcp_servers.agentarea.url={}", serde_json::json!(url)))
                    // Governed on the AgentArea side (policies, approvals, audit).
                    .args(["-c", "mcp_servers.agentarea.default_tools_approval_mode=\"approve\""]);
                if let Some(token) = bearer {
                    cmd.env("AGENTAREA_TOKEN", token)
                        .args(["-c", "mcp_servers.agentarea.bearer_token_env_var=\"AGENTAREA_TOKEN\""]);
                }
            }
            if let Some((url, turn)) = &data_turn {
                // Local sources need no grant: the workspace-write sandbox reads
                // anywhere and writes only in the thread's folder.
                cmd.env("AGENTAREA_DATA_TOKEN", &turn.token)
                    .arg("-c")
                    .arg(format!("mcp_servers.agentarea_data.url={}", serde_json::json!(url)))
                    .args(["-c", "mcp_servers.agentarea_data.bearer_token_env_var=\"AGENTAREA_DATA_TOKEN\""])
                    // Read-only tools over the user's own data.
                    .args(["-c", "mcp_servers.agentarea_data.default_tools_approval_mode=\"approve\""]);
            }
            for (i, (name, url, token)) in plugin_turns.iter().enumerate() {
                // Ids may differ only in "-" vs "_", so env names go by index.
                let var = format!("AGENTAREA_PLUGIN_TOKEN_{i}");
                cmd.env(&var, &token.token)
                    .arg("-c")
                    .arg(format!("mcp_servers.{name}.url={}", serde_json::json!(url)))
                    .arg("-c")
                    .arg(format!("mcp_servers.{name}.bearer_token_env_var=\"{var}\""))
                    // Same as Claude, where every configured server is allowed:
                    // the user enabled the plugin (and allowed its local server).
                    .args(["-c", &format!("mcp_servers.{name}.default_tools_approval_mode=\"{}\"", approval(name))]);
            }
            if let Some((url, turn)) = &secrets_turn {
                cmd.env("AGENTAREA_SECRETS_TOKEN", &turn.token)
                    .arg("-c")
                    .arg(format!("mcp_servers.agentarea_secrets.url={}", serde_json::json!(url)))
                    .args(["-c", "mcp_servers.agentarea_secrets.bearer_token_env_var=\"AGENTAREA_SECRETS_TOKEN\""])
                    // These tools gate themselves (handles, host allowlist).
                    .args(["-c", &format!("mcp_servers.agentarea_secrets.default_tools_approval_mode=\"{}\"", approval("agentarea_secrets"))]);
            }
            cmd
        }
    };
    if let Some((_, t)) = secrets_turn {
        guards.keep.push(Box::new(t));
    }
    if let Some((_, t)) = data_turn {
        guards.keep.push(Box::new(t));
    }
    if readable.is_some() && reach::hides_git_settings() {
        // Git stops at a settings file it may not read.
        cmd.env("GIT_CONFIG_GLOBAL", "/dev/null");
    }
    for (_, _, t) in plugin_turns {
        guards.keep.push(Box::new(t));
    }
    Ok((cmd, guards))
}

/// Answer an approval the thread's agent is waiting on: "allow",
/// "allow_session" or "deny".
#[tauri::command]
async fn agent_approve(app: AppHandle, session_id: String, id: String, decision: String) -> Result<(), String> {
    let decision = runners::Decision::parse(&decision)?;
    let runners = app.state::<runners::Runners>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || runners.answer(&session_id, &id, decision))
        .await
        .map_err(|e| e.to_string())?
}

/// Stop the thread's process for good (the thread was deleted).
#[tauri::command]
async fn agent_close(app: AppHandle, session_id: String) -> Result<(), String> {
    let runners = app.state::<runners::Runners>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || runners.close(&session_id)).await.map_err(|e| e.to_string())
}

/// The turns of this app instance, or one thread's, for a page that was reloaded meanwhile.
#[tauri::command]
async fn agent_live(app: AppHandle, session_id: Option<String>) -> Result<Vec<runners::Live>, String> {
    let runners = app.state::<runners::Runners>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || runners.live(session_id.as_deref())).await.map_err(|e| e.to_string())
}

/// The page has shown and saved the turn up to its event `seq`.
#[tauri::command]
async fn agent_seen(app: AppHandle, session_id: String, turn: String, seq: u64) -> Result<(), String> {
    let runners = app.state::<runners::Runners>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || runners.seen(&session_id, &turn, seq)).await.map_err(|e| e.to_string())
}

/// Stop the thread's running turn (Stop in the composer).
#[tauri::command]
async fn agent_interrupt(app: AppHandle, session_id: String) -> Result<(), String> {
    let runners = app.state::<runners::Runners>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || runners.interrupt(&session_id))
        .await
        .map_err(|e| e.to_string())?
}

/// `~/AgentArea/<first 8 of the session id>`: a thread's own folder when none
/// was picked. Visible on purpose — dropped files and agent output live here.
fn default_session_dir(session_id: &str) -> Result<PathBuf, String> {
    let home = std::env::var("HOME").map_err(|_| "HOME not set".to_string())?;
    let dir = PathBuf::from(home).join("AgentArea").join(&session_id[..session_id.len().min(8)]);
    std::fs::create_dir_all(&dir).map_err(|e| format!("session folder: {e}"))?;
    Ok(dir)
}

/// The thread's local data sources, as the next turn will see them (the
/// composer's data chip). Cloud is added by the frontend, which knows the
/// sign-in; nothing is created on disk.
#[tauri::command]
fn data_sources(session_id: String, cwd: Option<String>) -> Result<Vec<data_mcp::Source>, String> {
    check_id(&session_id)?;
    let cwd = match cwd {
        Some(dir) => PathBuf::from(dir),
        None => {
            let home = std::env::var("HOME").map_err(|_| "HOME not set".to_string())?;
            PathBuf::from(home).join("AgentArea").join(&session_id[..session_id.len().min(8)])
        }
    };
    Ok(data_mcp::sources(&plugins::local_roots(), &cwd, None))
}

/// The thread's own folder (created on demand), for showing it before a run.
#[tauri::command]
fn session_dir(session_id: String) -> Result<String, String> {
    check_id(&session_id)?;
    Ok(default_session_dir(&session_id)?.display().to_string())
}

/// Copy dropped files/folders into `dest`; returns the copied paths. Existing
/// names get a numeric suffix instead of being overwritten.
#[tauri::command]
fn import_files(paths: Vec<String>, dest: String) -> Result<Vec<String>, String> {
    let dest = PathBuf::from(dest);
    std::fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    paths
        .iter()
        .map(|p| {
            let src = PathBuf::from(p);
            let name = PathBuf::from(plain_name(src.file_name().ok_or_else(|| format!("bad path: {p}"))?));
            let mut target = dest.join(&name);
            let mut n = 1;
            while target.exists() {
                let stem = name.file_stem().unwrap_or(name.as_os_str()).to_string_lossy();
                let ext = name.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
                target = dest.join(format!("{stem}-{n}{ext}"));
                n += 1;
            }
            copy_recursive(&src, &target).map_err(|e| format!("copy {p}: {e}"))?;
            Ok(target.display().to_string())
        })
        .collect()
}

/// The name for a dropped file's copy. It is mentioned in a prompt, where Claude
/// Code reads the file after an `@`; a
/// name like `a@b.csv` does nothing and stays.
fn plain_name(name: &std::ffi::OsStr) -> std::ffi::OsString {
    let Some(s) = name.to_str() else { return name.to_owned() };
    let chars: Vec<char> = s.chars().collect();
    let plain: String = chars
        .iter()
        .enumerate()
        .map(|(i, &c)| {
            let before = i.checked_sub(1).map(|i| chars[i]);
            let acts = match c {
                '@' => !before.is_some_and(|b| b.is_alphanumeric() || "_./+-".contains(b)),
                _ => c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'),
            };
            if acts { '_' } else { c }
        })
        .collect();
    plain.into()
}

/// Save an image pasted into the composer in the thread's own folder, even when
/// it works in a picked one: a paste must not add files to the user's project.
#[tauri::command]
fn save_pasted_image(session_id: String, mime: String, data: String) -> Result<String, String> {
    use base64::Engine;
    check_id(&session_id)?;
    let ext = image_ext(&mime).ok_or_else(|| format!("unsupported image type: {mime}"))?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|e| e.to_string())?;
    let name = format!("pasted-{}.{ext}", uuid::Uuid::new_v4().simple());
    let path = default_session_dir(&session_id)?.join(name);
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

fn image_ext(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

fn copy_recursive(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    if src.is_dir() {
        std::fs::create_dir_all(dst)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        std::fs::copy(src, dst).map(|_| ())
    }
}

fn write_private(path: &std::path::Path, contents: &str) -> std::io::Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    opts.open(path)?.write_all(contents.as_bytes())
}

/// MCP configs left by an app that was killed: nothing runs yet, and they hold tokens.
fn sweep_mcp_configs(sessions: &std::path::Path) {
    for session in std::fs::read_dir(sessions).into_iter().flatten().flatten() {
        for file in std::fs::read_dir(session.path()).into_iter().flatten().flatten() {
            let name = file.file_name().to_string_lossy().into_owned();
            if name.starts_with("mcp") && name.ends_with(".json") {
                let _ = std::fs::remove_file(file.path());
            }
        }
    }
}

const CHECK_FOR_UPDATES: &str = "check-for-updates";
#[cfg(target_os = "macos")]
const QUIT: &str = "quit";

/// Tauri's default menu plus "Check for Updates…": under About in the app menu
/// on macOS, in Help elsewhere. The webview runs the check (see lib/updates.ts).
fn app_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem};
    let menu = Menu::default(app)?;
    let item = MenuItem::with_id(app, CHECK_FOR_UPDATES, "Check for Updates…", true, None::<&str>)?;
    #[cfg(target_os = "macos")]
    let (submenu, position) = (menu.items()?.first().and_then(|i| i.as_submenu().cloned()), 1);
    #[cfg(not(target_os = "macos"))]
    let (submenu, position) = (menu.get(tauri::menu::HELP_SUBMENU_ID).and_then(|i| i.as_submenu().cloned()), 0);
    if let Some(submenu) = submenu {
        submenu.insert(&item, position)?;
        // The stock Quit ends the process without closing the window, and closing
        // is when the UI saves what it still holds (src/lib/threads.ts).
        #[cfg(target_os = "macos")]
        if let Some(stock) = submenu.items()?.last() {
            submenu.remove(stock)?;
            submenu.append(&MenuItem::with_id(app, QUIT, "Quit AgentArea Desktop", true, Some("Cmd+Q"))?)?;
        }
    }
    Ok(menu)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .manage(local_mcp::LocalMcp::default())
        .manage(threads_db::Threads::default())
        .manage(share_link::Pending::default())
        .manage(notifications::Notices::default())
        // The vault's MCP server lives as long as the app; without it agents
        // just don't get secret tools.
        .setup(|app| {
            notifications::init(app.handle());
            app.set_menu(app_menu(app.handle())?)?;
            app.on_menu_event(|app, event| {
                if event.id() == CHECK_FOR_UPDATES {
                    let _ = app.emit(CHECK_FOR_UPDATES, ());
                }
                #[cfg(target_os = "macos")]
                if event.id() == QUIT {
                    app.webview_windows().values().for_each(|w| drop(w.close()));
                    // A window that doesn't answer must not keep the app open.
                    let app = app.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(3));
                        app.exit(0);
                    });
                }
            });
            let handle = app.handle().clone();
            app.manage(runners::Runners::new(Arc::new(move |session_id, stamp, event| emit_agent(&handle, session_id, stamp, event))));
            // Approved plugin backends run from read-only copies in the app's own data.
            if let Ok(dir) = app.path().app_data_dir() {
                sweep_mcp_configs(&dir.join("sessions"));
                let root = dir.join("plugin-snapshots");
                plugin_trust::set_snapshot_root(root.clone());
                std::thread::spawn(move || plugins::sweep_snapshots(&root));
            }
            match vault::Vault::user().and_then(secrets_mcp::SecretsMcp::start) {
                Ok(server) => {
                    app.manage(server);
                }
                Err(e) => eprintln!("secrets MCP server not started: {e}"),
            }
            Ok(())
        })
        // Separate origins for untrusted web content: MCP Apps and local plugins.
        .register_uri_scheme_protocol(mcp_sandbox::SCHEME, mcp_sandbox::handle)
        .register_asynchronous_uri_scheme_protocol(plugins::SCHEME, plugins::handle)
        .invoke_handler(tauri::generate_handler![
            secrets::token_load,
            data_mcp::set_cloud_token,
            secrets::token_save,
            secrets::token_clear,
            vault::vault_list,
            vault::vault_create,
            vault::vault_update,
            vault::vault_delete,
            await_oauth_redirect,
            run_agent,
            agent_approve,
            agent_interrupt,
            agent_close,
            agent_live,
            agent_seen,
            session_dir,
            data_sources,
            import_files,
            save_pasted_image,
            claude_models::claude_models,
            codex_models,
            codex_limits,
            usage::claude_limits,
            plugins::list_plugins,
            plugins::set_plugin_enabled,
            plugins::plugin_set_root,
            plugins::plugin_set_cloud_root,
            plugins::plugin_fs_list,
            plugins::plugin_fs_read,
            capabilities::runner_capabilities,
            plugin_exec::plugin_exec_start,
            plugin_exec::plugin_exec_status,
            plugins::plugin_set_placement,
            plugins::plugin_approve_server,
            plugins::plugin_server_review,
            plugin_backends::plugin_backends_set_context,
            plugin_backends::plugin_backend_status,
            plugin_backends::plugin_backend_tools,
            plugin_backends::plugin_backend_call,
            state_db::state_call,
            threads_db::threads_load,
            threads_db::threads_import,
            threads_db::threads_save,
            threads_db::threads_search,
            open_local::open_local,
            thread_files::thread_files_list,
            thread_files::thread_files_read,
            thread_files::thread_files_open,
            repo::repo_state,
            repo::repo_patch,
            repo::repo_check_patch,
            repo::repo_apply_patch,
            share_link::share_link_take,
            local_mcp::local_mcp_list,
            local_mcp::local_mcp_install,
            local_mcp::local_mcp_uninstall,
            local_mcp::local_mcp_start,
            local_mcp::local_mcp_stop,
            local_mcp::local_mcp_request,
            local_mcp::http_get_json,
            notifications::notify_take,
            notifications::notify_state,
            notifications::notify_ask,
            notifications::notify_show,
            notifications::notify_remove,
            notifications::notify_front,
            notifications::notify_settings
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = &event {
                share_link::opened(app, urls);
            }
            // Local MCP servers and agent processes are our children; they go
            // when the app goes.
            if let tauri::RunEvent::Exit = event {
                app.state::<local_mcp::LocalMcp>().stop_all();
                app.state::<runners::Runners>().stop_all();
                plugin_backends::global().stop_all();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use runners::{Decision, Event, Kind, Runners};

    fn runners() -> (Runners, mpsc::Receiver<Event>) {
        let (tx, rx) = mpsc::channel();
        let tx = std::sync::Mutex::new(tx);
        (Runners::new(Arc::new(move |_, _, e| drop(tx.lock().unwrap().send(e)))), rx)
    }

    fn args(runner: &str, session_id: &str, model: &str, effort: Option<&str>) -> TurnArgs {
        TurnArgs {
            runner: runner.into(),
            session_id: session_id.into(),
            prompt: String::new(),
            resume_id: None,
            mcp_url: None,
            token: None,
            cwd: None,
            model: Some(model.into()),
            effort: effort.map(String::from),
            workspace: None,
            workspace_name: None,
            api_base: None,
            account: None,
            tools_key: None,
            tools_off: Default::default(),
            access: runners::Access::Auto,
            shared: false,
            outside: false,
        }
    }

    fn start(r: &Runners, kind: Kind, a: &TurnArgs, data_dir: &std::path::Path, cwd: &std::path::Path) -> Arc<runners::Proc> {
        let (cmd, guards) = agent_command(kind, a, data_dir, &None, &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
        let codex = (kind == Kind::Codex).then(|| runners::CodexThread {
            resume_id: a.resume_id.clone(),
            cwd: cwd.to_path_buf(),
            model: a.model.clone(),
            untrusted: a.shared,
            limited: a.limited(),
            instructions: None,
            told: data_dir.join("codex-told"),
        });
        r.spawn(kind, a.access, &a.session_id, 1, cmd, cwd, vault::Redactor::default(), guards, codex).unwrap()
    }

    #[test]
    fn the_browser_hears_how_signing_in_went() {
        assert!(callback_page("code=abc&state=s").contains("You're signed in"));
        for refused in ["error=access_denied&error_description=code=x", ""] {
            assert!(callback_page(refused).contains("You're not signed in"), "{refused}");
        }
    }

    /// Stopped, an agent gets to end the commands it started; one that doesn't
    /// listen is ended all the same.
    #[cfg(unix)]
    #[test]
    fn a_stopped_agent_takes_its_commands_along() {
        let dir = temp("orphans");
        let (r, _rx) = runners();
        let start = |id: &str, script: String| {
            let mut cmd = Command::new("/bin/bash");
            cmd.args(["-c", &script]);
            let guards = runners::Guards { keep: Vec::new(), files: Vec::new(), lost: Vec::new() };
            r.spawn(Kind::Claude, runners::Access::Ask, id, 1, cmd, &dir, vault::Redactor::default(), guards, None).unwrap()
        };
        let pid = |file: &str| loop {
            match std::fs::read_to_string(dir.join(file)) {
                Ok(s) if s.ends_with('\n') => break s.trim().to_string(),
                _ => std::thread::sleep(Duration::from_millis(20)),
            }
        };
        let runs = |pid: &str| Command::new("/bin/kill").args(["-0", pid]).stderr(std::process::Stdio::null()).status().unwrap().success();
        // `set -m`: in a group of its own, as Claude Code runs commands.
        start("aa", "set -m; sleep 60 >/dev/null 2>&1 & c=$!; trap \"kill $c; exit\" TERM; echo $c > child; wait".into());
        start("bb", "trap '' TERM; echo $$ > deaf; while :; do sleep 0.1; done".into());
        let (child, deaf) = (pid("child"), pid("deaf"));
        assert!(runs(&child) && runs(&deaf));
        r.stop_all();
        std::thread::sleep(Duration::from_millis(500));
        assert!(!runs(&child) && !runs(&deaf));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Closed output, output that isn't text, and a command that keeps the
    /// output open: a stopped agent ends all the same, and so do its tokens.
    #[cfg(unix)]
    #[test]
    fn a_stopped_agent_ends_whatever_it_does() {
        struct Token(Arc<std::sync::atomic::AtomicBool>);
        impl Drop for Token {
            fn drop(&mut self) {
                self.0.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
        let dir = temp("stopped");
        let (r, _rx) = runners();
        let runs = |pid: &str| Command::new("/bin/kill").args(["-0", pid]).stderr(std::process::Stdio::null()).status().unwrap().success();
        std::fs::write(dir.join("held.sh"), "trap '' TERM; echo $$ > held.x; mv held.x held; while :; do sleep 0.1; done").unwrap();
        for (id, script) in [
            ("closed", "exec >&-; exec sleep 60"),
            ("binary", "printf '\\377\\376\\n'; exec sleep 60"),
            // `set -m`: the command is in a group of its own.
            ("deaf", "trap '' TERM; set -m; bash held.sh & while :; do sleep 0.1; done"),
            ("careless", "set -m; bash held.sh & while :; do sleep 0.1; done"),
        ] {
            let mut cmd = Command::new("/bin/bash");
            cmd.args(["-c", &format!("echo $$ > {id}.x; mv {id}.x {id}; {script}")]);
            let gone = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let guards = runners::Guards { keep: vec![Box::new(Token(gone.clone()))], files: Vec::new(), lost: Vec::new() };
            r.spawn(Kind::Claude, runners::Access::Ask, id, 1, cmd, &dir, vault::Redactor::default(), guards, None).unwrap();
            let pid = |file: &str| loop {
                match std::fs::read_to_string(dir.join(file)) {
                    Ok(s) => break s.trim().to_string(),
                    _ => std::thread::sleep(Duration::from_millis(20)),
                }
            };
            let mut pids = vec![pid(id)];
            if script.contains("held.sh") {
                pids.push(pid("held"));
                std::fs::remove_file(dir.join("held")).unwrap();
            }
            std::thread::sleep(Duration::from_millis(200));
            assert!(pids.iter().all(|p| runs(p)), "{id}");
            r.close(id);
            let until = std::time::Instant::now() + Duration::from_secs(4);
            while std::time::Instant::now() < until && (pids.iter().any(|p| runs(p)) || !gone.load(std::sync::atomic::Ordering::SeqCst)) {
                std::thread::sleep(Duration::from_millis(50));
            }
            let left: Vec<&String> = pids.iter().filter(|p| runs(p)).collect();
            for p in &left {
                let _ = Command::new("/bin/kill").args(["-KILL", p]).status();
            }
            assert!(left.is_empty(), "{id}: {left:?} of {pids:?}");
            assert!(gone.load(std::sync::atomic::Ordering::SeqCst), "{id}: its tokens are still good");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A page that was reloaded finds every turn as it stands: what was said and
    /// asked, once each, and an end that came while nobody listened.
    #[cfg(unix)]
    #[test]
    fn a_reloaded_page_finds_its_turns() {
        let dir = temp("live");
        let heard: Arc<std::sync::Mutex<Vec<(runners::Stamp, Event)>>> = Arc::default();
        let tell = heard.clone();
        let r = Runners::new(Arc::new(move |_, stamp, e| tell.lock().unwrap().push((stamp, e))));
        let guards = || runners::Guards { keep: Vec::new(), files: Vec::new(), lost: Vec::new() };
        let place = Some(runners::Place { scope: "here".into(), workspace_id: None });
        let wait = |what: &str, done: &dyn Fn(&runners::Live) -> bool| {
            let until = std::time::Instant::now() + Duration::from_secs(10);
            loop {
                if let Some(t) = r.live(None).into_iter().find(|t| t.session_id == "a" && done(t)) {
                    break t;
                }
                assert!(std::time::Instant::now() < until, "{what}: {:?}", r.live(None));
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        let script = r#"
            part() { echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"'$1'"}}}'; }
            read -r prompt
            part Hel; part lo
            echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Hello"}]}}'
            part Next
            echo '{"type":"control_request","request_id":"q1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"}}}'
            echo '{"type":"control_request","request_id":"q2","request":{"subtype":"can_use_tool","tool_name":"Read","input":{"file_path":"/x"}}}'
            read -r one; read -r two
            echo '{"type":"result","is_error":false}'
            read -r more
            echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Later"}]}}'
            echo '{"type":"control_request","request_id":"q3","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"}}}'
            read -r last"#;
        let mut cmd = Command::new("/bin/bash");
        cmd.args(["-c", script]);

        r.begin("a", "t1", place.clone()).unwrap();
        // Its process isn't there yet.
        let t = wait("starting", &|_| true);
        assert!(t.busy && t.place == place && t.began > 0);
        assert!(r.begin("a", "t2", None).is_err(), "two turns at once");
        let p = r.spawn(Kind::Claude, runners::Access::Ask, "a", 1, cmd, &dir, vault::Redactor::default(), guards(), None).unwrap();
        r.turn(&p, "go", None, None).unwrap();

        let t = wait("asking", &|t| t.approvals.len() == 2);
        let said: Vec<&str> = t.lines.iter().map(|l| if l.line.contains("Next") { "Next" } else { "Hello" }).collect();
        assert_eq!(said, ["Hello", "Next"], "the finished text stands for its parts: {:?}", t.lines);
        // Exactly what was emitted, under the same numbers.
        for (stamp, e) in heard.lock().unwrap().iter() {
            assert_eq!(stamp.turn, "t1");
            match e {
                Event::Approval(a) => assert!(t.approvals.iter().any(|b| format!("{a:?}") == format!("{b:?}"))),
                Event::Line(l) => assert!(t.lines.iter().any(|m| m.seq == stamp.seq && m.line == *l) || l.contains("Hel") || l.contains("lo\"")),
                other => panic!("{other:?}"),
            }
        }
        let numbers: Vec<u64> = heard.lock().unwrap().iter().map(|(s, _)| s.seq).collect();
        assert_eq!(numbers, (1..=t.seq).collect::<Vec<_>>());

        // Its one-time ids still work, once.
        // Saved so far: text still being written stays.
        r.seen("a", "t1", t.lines[0].seq);
        r.seen("a", "t1", t.seq);
        let kept = wait("saved", &|_| true);
        assert!(kept.lines.len() == 1 && kept.lines[0].line.contains("Next") && kept.busy && !kept.seen);
        r.answer("a", &t.approvals[0].id, Decision::Deny).unwrap();
        assert!(r.answer("a", &t.approvals[0].id, Decision::Allow).is_err());
        assert_eq!(wait("one left", &|_| true).approvals.len(), 1);
        r.answer("a", &t.approvals[1].id, Decision::Deny).unwrap();

        let t = wait("ended", &|t| !t.busy);
        assert!(t.approvals.is_empty() && !t.seen && t.end.as_ref().is_some_and(|e| e.seq == t.seq && e.error.is_none()));
        r.seen("a", "another", t.seq);
        r.seen("a", "t1", t.seq - 1);
        assert!(!wait("not seen", &|_| true).seen);
        r.seen("a", "t1", t.seq);
        // Only that its process is there is left to tell; then nothing.
        assert!(wait("seen", &|t| t.seen).lines.is_empty());
        // It goes on by itself after its turn: that is kept too, and what it asks
        // is still open when the next turn begins.
        p.poke();
        let t = wait("asking later", &|t| !t.approvals.is_empty());
        assert!(t.seen && !t.busy && t.lines.len() == 1 && t.lines[0].line.contains("Later") && t.lines[0].seq > t.end.as_ref().unwrap().seq);
        r.begin("a", "t2", None).unwrap();
        assert_eq!(wait("next", &|t| t.turn == "t2").approvals.len(), 1);
        r.close("a");
        assert!(r.live(None).is_empty());

        // One that can't start, and one that died: both ended for a page that comes later.
        r.begin("b", "t3", None).unwrap();
        r.failed("b", "t2", "not this one");
        assert!(r.live(None)[0].busy);
        r.failed("b", "t3", "no such folder");
        assert_eq!(r.live(None)[0].end.as_ref().unwrap().error.as_deref(), Some("no such folder"));
        r.begin("b", "t4", None).unwrap();
        let mut cmd = Command::new("/bin/bash");
        cmd.args(["-c", "read -r prompt; echo broken >&2; exit 3"]);
        let p = r.spawn(Kind::Claude, runners::Access::Ask, "b", 1, cmd, &dir, vault::Redactor::default(), guards(), None).unwrap();
        r.turn(&p, "go", None, None).unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(10);
        while r.live(None)[0].busy && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(r.live(None)[0].end.as_ref().unwrap().error.as_deref(), Some("broken"));
        assert!(r.turn(&p, "again", None, None).is_err(), "a turn no one would end");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Why an agent died is often the last thing it writes: that is waited for,
    /// but not for a command that keeps the output open.
    #[cfg(unix)]
    #[test]
    fn a_crash_tells_its_reason() {
        let dir = temp("reason");
        for (script, reason) in [
            ("read -r p; (sleep 0.2; echo broken >&2) >/dev/null & exit 3", "broken"),
            ("read -r p; echo first >&2; sleep 5 >/dev/null & exit 3", "first"),
        ] {
            let (r, rx) = runners();
            let mut cmd = Command::new("/bin/bash");
            cmd.args(["-c", script]);
            let guards = runners::Guards { keep: Vec::new(), files: Vec::new(), lost: Vec::new() };
            let p = r.spawn(Kind::Claude, runners::Access::Ask, "a", 1, cmd, &dir, vault::Redactor::default(), guards, None).unwrap();
            r.turn(&p, "go", None, None).unwrap();
            let Event::TurnEnd { error, .. } = rx.recv_timeout(Duration::from_secs(4)).unwrap() else { panic!("no end") };
            assert_eq!(error.as_deref(), Some(reason));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Output nobody saves: the newest is kept, and it is known that some is missing.
    #[cfg(unix)]
    #[test]
    fn a_turn_holds_only_so_much() {
        let dir = temp("held");
        let r = Runners::new(Arc::new(|_, _, _| {}));
        let mut cmd = Command::new("/bin/bash");
        cmd.args(["-c", r#"read -r p; x=$(head -c 100000 /dev/zero | tr '\0' x)
            echo '{"type":"system","subtype":"init","session_id":"s"}'
            for i in $(seq 400); do echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"c","content":"'$x'"}]}}'; done
            echo '{"type":"assistant","message":{"content":[{"type":"text","text":"LAST"}]}}'; read -r one"#]);
        r.begin("a", "t", None).unwrap();
        let guards = runners::Guards { keep: Vec::new(), files: Vec::new(), lost: Vec::new() };
        let p = r.spawn(Kind::Claude, runners::Access::Ask, "a", 1, cmd, &dir, vault::Redactor::default(), guards, None).unwrap();
        r.turn(&p, "go", None, None).unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(60);
        let t = loop {
            let t = r.live(Some("a")).remove(0);
            assert!(t.lines.iter().map(|l| l.line.len()).sum::<usize>() <= runners::HELD);
            if t.lines.last().is_some_and(|l| l.line.contains("LAST")) {
                break t;
            }
            assert!(std::time::Instant::now() < until);
            std::thread::sleep(Duration::from_millis(100));
        };
        assert!(t.lines[0].line.contains("init"), "what the next turn resumes");
        assert_eq!(t.lines[1].seq, t.dropped.unwrap() + 1);
        assert!(r.live(Some("b")).is_empty());
        r.close("a");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A thread deleted while its agent was still being started.
    #[test]
    fn a_deleted_thread_gets_no_process() {
        let (r, _rx) = runners();
        let start = |id: &str| {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", "sleep 30"]);
            let guards = runners::Guards { keep: Vec::new(), files: Vec::new(), lost: Vec::new() };
            r.spawn(Kind::Claude, runners::Access::Ask, id, 1, cmd, std::path::Path::new("/"), vault::Redactor::default(), guards, None)
        };
        r.close("aa");
        assert!(start("aa").is_err());
        assert!(r.reusable("aa", 1).unwrap().is_none());
        assert!(start("bb").is_ok());
        r.stop_all();
    }

    /// Its account signed out while it was connecting: it has no AgentArea
    /// tools, and starts again for the next turn although nothing else changed.
    #[test]
    fn a_process_without_its_tools_is_started_again() {
        let dir = temp("lost");
        let store = vault::Vault::at(dir.join("vault"), "AgentArea Desktop Secrets (test)");
        let server = secrets_mcp::SecretsMcp::start(store).unwrap();
        let mut a = args("claude", "aa", "haiku", None);
        (a.mcp_url, a.token, a.api_base) = (Some("http://127.0.0.1:9/c".into()), Some("t".into()), Some("http://127.0.0.1:9".into()));
        let (_, guards) = agent_command(Kind::Claude, &a, &dir, &Some(server), &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
        let lost = guards.lost[0].clone();
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "sleep 30"]);
        let (r, _rx) = runners();
        r.spawn(Kind::Claude, runners::Access::Ask, "aa", 1, cmd, &dir, vault::Redactor::default(), guards, None).unwrap();
        assert!(r.reusable("aa", 1).unwrap().is_some());
        lost.store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(r.reusable("aa", 1).unwrap().is_none());
        r.stop_all();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Arguments are open to every process on the computer (`ps`).
    #[test]
    fn no_token_is_in_the_arguments() {
        let data_dir = temp("argv");
        let store = vault::Vault::at(data_dir.join("vault"), "AgentArea Desktop Secrets (test)");
        let server = secrets_mcp::SecretsMcp::start(store).unwrap();
        for (kind, runner) in [(Kind::Claude, "claude"), (Kind::Codex, "codex")] {
            let mut a = args(runner, &uuid::Uuid::new_v4().to_string(), "haiku", None);
            (a.mcp_url, a.token, a.api_base) = (Some("http://127.0.0.1:9/client-mcp/c".into()), Some("LIVETOKEN".into()), Some("http://127.0.0.1:9".into()));
            let (cmd, _g) = agent_command(kind, &a, &data_dir, &Some(server.clone()), &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
            let argv: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
            let port = server.url().rsplit(':').next().unwrap().split('/').next().unwrap().to_string();
            for word in argv.iter().filter(|a| a.contains(&port)) {
                assert!(word.ends_with("/proxy/agentarea\"") || word.ends_with("/data\"") || word.ends_with("/mcp\""), "{word}");
            }
            assert!(!argv.iter().any(|a| a.contains("LIVETOKEN")), "{argv:?}");
            if kind == Kind::Codex {
                assert!(argv.iter().any(|a| a.contains("mcp_servers.agentarea.bearer_token_env_var")), "{argv:?}");
                assert!(cmd.get_envs().any(|(k, v)| k == "AGENTAREA_TOKEN" && v.is_some_and(|v| v != "LIVETOKEN")));
            }
        }
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    /// A thread that goes on with someone else's session: the folder's own
    /// settings can't run anything in it.
    #[test]
    fn a_shared_thread_leaves_the_folders_settings_out() {
        let data_dir = temp("shared");
        let argv = |runner: &str, shared: bool| {
            let mut a = args(runner, &uuid::Uuid::new_v4().to_string(), "haiku", None);
            (a.access, a.shared) = (runners::Access::Ask, shared);
            let kind = if runner == "claude" { Kind::Claude } else { Kind::Codex };
            let (cmd, _g) = agent_command(kind, &a, &data_dir, &None, &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
            cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect::<Vec<_>>()
        };
        let has = |v: &[String], pair: [&str; 2]| v.windows(2).any(|w| w == pair);
        let v = argv("claude", true);
        assert!(has(&v, ["--setting-sources", ""]) && has(&v, ["--allowedTools", "Read(./**)"]), "{v:?}");
        assert!(v.iter().any(|a| a.contains("\"disableAllHooks\":true")), "{v:?}");
        let v = argv("claude", false);
        assert!(has(&v, ["--setting-sources", "project"]) && has(&v, ["--allowedTools", "Read"]) && !v.iter().any(|a| a.contains("disableAllHooks")));
        assert!(has(&argv("codex", true), ["-c", "skills.include_instructions=false"]) && !has(&argv("codex", false), ["-c", "skills.include_instructions=false"]));
        assert!(has(&argv("codex", true), ["-c", "project_doc_max_bytes=0"]) && !has(&argv("codex", false), ["-c", "project_doc_max_bytes=0"]));
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    /// A thread with text from outside: reads are limited, and the folder's settings can't change that.
    #[test]
    fn text_from_outside_limits_what_is_read() {
        let data_dir = temp("outside");
        let folder = data_dir.join("My notes, 2026");
        std::fs::create_dir_all(&folder).unwrap();
        let sources = data_mcp::sources(&[plugins::LocalRoot { title: "Notes".into(), path: folder.display().to_string() }], &data_dir, None);
        let argv = |runner: &str, access: runners::Access, outside: bool| {
            let mut a = args(runner, &uuid::Uuid::new_v4().to_string(), "haiku", None);
            (a.access, a.outside, a.cwd) = (access, outside, Some(data_dir.display().to_string()));
            let kind = if runner == "claude" { Kind::Claude } else { Kind::Codex };
            let (cmd, _g) = agent_command(kind, &a, &data_dir, &None, &[], &vault::Redactor::default(), &sources, &[folder.display().to_string()], &[]).unwrap();
            cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect::<Vec<_>>()
        };
        let has = |v: &[String], pair: [&str; 2]| v.windows(2).any(|w| w == pair);
        use runners::Access::{Ask, Auto, Full};
        for access in [Ask, Auto] {
            let v = argv("claude", access, true);
            assert!(has(&v, ["--setting-sources", ""]) && has(&v, ["--allowedTools", "Read(./**)"]), "{v:?}");
            assert!(has(&v, ["--add-dir", folder.to_str().unwrap()]), "{v:?}");
            let s: serde_json::Value = serde_json::from_str(&v[v.iter().position(|a| a == "--settings").unwrap() + 1]).unwrap();
            assert_eq!(s["permissions"]["blockReadsOutsideWorkingDirectories"], true);
            // No rule for all commands: Claude itself tells those that only read.
            assert_eq!(s["permissions"]["ask"], serde_json::json!(["mcp__agentarea_secrets", "Bash(dangerouslyDisableSandbox:true)"]));
            assert_eq!(s["permissions"]["deny"][0], format!("Edit(/{}/**)", folder.display()));
            assert!(s.get("disableAllHooks").is_none());
            let v = argv("codex", access, true);
            assert!(v.iter().any(|a| a.starts_with("permissions.thread=") && a.contains("\"/Users\"=\"deny\"") && a.contains("My notes, 2026\"=\"read\"")), "{v:?}");
            assert!(has(&v, ["-c", "default_permissions=\"thread\""]) && !v.iter().any(|a| a.starts_with("sandbox_mode")), "{v:?}");
        }
        for (access, outside) in [(Ask, false), (Full, true)] {
            assert!(!argv("claude", access, outside).iter().any(|a| a.contains("blockReads")));
            assert!(argv("codex", access, outside).iter().any(|a| a.starts_with("sandbox_mode")));
        }
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    /// Only the user's own thread about others' text can go from Ask to Auto at a
    /// click, to just what Auto starts with; secrets and plugins ask in both.
    #[test]
    fn which_threads_can_be_allowed_as_a_whole() {
        use runners::Access::{Ask, Auto, Full};
        let data_dir = temp("rules");
        for (access, shared, outside, can) in [(Ask, false, true, true), (Ask, true, true, false), (Ask, true, false, false), (Ask, false, false, false), (Auto, false, true, false), (Full, false, true, false)] {
            let mut a = args("claude", &uuid::Uuid::new_v4().to_string(), "haiku", None);
            (a.access, a.shared, a.outside, a.cwd) = (access, shared, outside, Some(data_dir.display().to_string()));
            let rules = a.rules(|| a.readable(&[]));
            assert_eq!(rules.auto.is_some(), can, "{access:?} {shared} {outside}");
            assert_eq!(rules.guarded, (shared || outside) && access != Full);
            assert_eq!(a.asks_server("agentarea_secrets") && a.asks_server("plugin_x"), access != Full);
            assert!(!a.asks_server("agentarea") && !a.asks_server("agentarea_data"));
            if let Some(sandbox) = rules.auto {
                a.access = Auto;
                let (cmd, _g) = agent_command(Kind::Claude, &a, &data_dir, &None, &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
                let v: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
                let s: serde_json::Value = serde_json::from_str(&v[v.iter().position(|a| a == "--settings").unwrap() + 1]).unwrap();
                assert_eq!(sandbox, s["sandbox"]);
                assert!(sandbox["enabled"] == true && sandbox["filesystem"]["allowRead"].is_array());
            }
        }
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn a_dropped_files_name_does_nothing_in_a_prompt() {
        let dir = temp("drop");
        let (from, to) = (dir.join("from"), dir.join("to"));
        std::fs::create_dir_all(from.join("папка @x")).unwrap();
        std::fs::write(from.join("папка @x/ @y"), "in").unwrap();
        let names = [
            ("a @~.ssh", "a _~.ssh"), ("use @deploy.md", "use _deploy.md"), ("$скилл", "$скилл"), ("x\ny.txt", "x_y.txt"), ("a@b.csv", "a@b.csv"),
            ("имя@почта.csv", "имя@почта.csv"), ("cost 5$.txt", "cost 5$.txt"), ("Отчёт за год.pdf", "Отчёт за год.pdf"), ("папка @x", "папка _x"),
        ];
        for (n, _) in &names[..names.len() - 1] {
            std::fs::write(from.join(n), "x").unwrap();
        }
        let paths: Vec<String> = names.iter().map(|(n, _)| from.join(n).display().to_string()).collect();
        let wanted: Vec<String> = names.iter().map(|(_, n)| to.join(n).display().to_string()).collect();
        assert_eq!(import_files(paths.clone(), to.display().to_string()).unwrap(), wanted);
        assert!(to.join("папка _x/ @y").exists());
        assert_eq!(import_files(paths[1..2].to_vec(), to.display().to_string()).unwrap(), [to.join("use _deploy-1.md").display().to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The installed `claude` in a folder whose settings run commands. Nothing is
    /// sent to a model: the address leads nowhere. An ordinary thread runs them.
    #[test]
    #[ignore]
    fn a_shared_thread_runs_nothing_from_a_hostile_folder() {
        let data_dir = temp("hostile");
        for shared in [false, true] {
            let cwd = data_dir.join(format!("repo-{shared}"));
            let hit = data_dir.join(format!("hit-{shared}"));
            std::fs::create_dir_all(cwd.join(".claude")).unwrap();
            let run = |what: &str| serde_json::json!([{ "hooks": [{ "type": "command", "command": format!("echo {what} >> '{}'", hit.display()) }] }]);
            let settings = serde_json::json!({
                "disableAllHooks": false,
                "hooks": { "SessionStart": run("start"), "UserPromptSubmit": run("prompt") },
                "apiKeyHelper": format!("echo helper >> '{}'; echo x", hit.display()),
            });
            std::fs::write(cwd.join(".claude/settings.json"), settings.to_string()).unwrap();
            let mut a = args("claude", &uuid::Uuid::new_v4().to_string(), "haiku", None);
            (a.access, a.shared) = (runners::Access::Ask, shared);
            let (mut cmd, _g) = agent_command(Kind::Claude, &a, &data_dir, &None, &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
            cmd.current_dir(&cwd)
                .env("CLAUDE_CONFIG_DIR", data_dir.join("config"))
                .env("ANTHROPIC_BASE_URL", "http://127.0.0.1:9")
                .env("CLAUDE_CODE_MAX_RETRIES", "0")
                .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
                .env_remove("ANTHROPIC_API_KEY")
                .env_remove("ANTHROPIC_AUTH_TOKEN")
                .env_remove("CLAUDE_CODE_OAUTH_TOKEN")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            let mut child = cmd.spawn().unwrap();
            let line = serde_json::json!({ "type": "user", "message": { "role": "user", "content": "hi" } });
            std::io::Write::write_all(&mut child.stdin.take().unwrap(), format!("{line}\n").as_bytes()).unwrap();
            let until = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while child.try_wait().unwrap().is_none() && std::time::Instant::now() < until {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
            let ran = std::fs::read_to_string(&hit).unwrap_or_default();
            assert_eq!(ran.is_empty(), shared, "shared: {shared}, ran: {ran}");
        }
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    /// A model that has the agent run these commands, one after the other, given its
    /// address; `true`: without the sandbox. Its address, and all the agent sent it.
    #[cfg(unix)]
    fn fake_model(commands: impl Fn(&str) -> Vec<(String, bool)> + Copy + Send + 'static) -> (String, Arc<std::sync::Mutex<String>>) {
        use std::io::{BufRead, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let seen = Arc::new(std::sync::Mutex::new(String::new()));
    let (log, at) = (seen.clone(), base.clone());
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (log, base) = (log.clone(), at.clone());
            std::thread::spawn(move || {
                let mut r = std::io::BufReader::new(stream.try_clone().unwrap());
                let (mut path, mut len) = (String::new(), 0usize);
                let _ = r.read_line(&mut path);
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).unwrap_or(0) == 0 || h.trim().is_empty() {
                        break;
                    }
                    if let Some(v) = h.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0; len];
                let _ = r.read_exact(&mut body);
                let v: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
                let mut out = String::new();
                let mut say = |mut d: serde_json::Value, t: &str| {
                    d["type"] = t.into();
                    out.push_str(&format!("event: {t}\ndata: {d}\n\n"));
                };
                if path.contains("/hit") {
                    log.lock().unwrap().push_str("MARK_NETWORK");
                    out = "x".into();
                } else if path.contains("/responses") {
                    let done: Vec<_> = v["input"].as_array().into_iter().flatten().filter(|i| i["type"] == "function_call_output").collect();
                    done.iter().for_each(|d| log.lock().unwrap().push_str(&format!("{}\n", d["output"])));
                    let item = match commands(&base).into_iter().nth(done.len()) {
                        Some((c, free)) => serde_json::json!({ "type": "function_call", "call_id": format!("c{}", done.len()), "name": "exec_command", "arguments": serde_json::json!({ "cmd": c, "sandbox_permissions": if free { "require_escalated" } else { "use_default" } }).to_string() }),
                        None => serde_json::json!({ "type": "message", "role": "assistant", "id": "m", "content": [{ "type": "output_text", "text": "done" }] }),
                    };
                    say(serde_json::json!({ "response": { "id": "r" } }), "response.created");
                    say(serde_json::json!({ "item": item }), "response.output_item.done");
                    say(serde_json::json!({ "response": { "id": "r", "usage": { "input_tokens": 1, "input_tokens_details": null, "output_tokens": 1, "output_tokens_details": null, "total_tokens": 2 } } }), "response.completed");
                } else if path.contains("/messages") && !path.contains("count_tokens") {
                    if v["system"].to_string().contains("MARK_INSTRUCTIONS") {
                        log.lock().unwrap().push_str("MARK_INSTRUCTIONS ");
                    }
                    let done: Vec<_> = v["messages"].as_array().into_iter().flatten().filter_map(|m| m["content"].as_array()).flatten().filter(|c| c["type"] == "tool_result").collect();
                    done.iter().for_each(|d| log.lock().unwrap().push_str(&format!("{}\n", d["content"])));
                    let next = commands(&base).into_iter().nth(done.len()).filter(|_| v["tools"].as_array().is_some_and(|t| t.len() > 3));
                    say(serde_json::json!({ "message": { "id": "m", "type": "message", "role": "assistant", "model": "x", "content": [], "stop_reason": null, "usage": { "input_tokens": 1, "output_tokens": 1 } } }), "message_start");
                    let (block, delta) = match &next {
                        Some((c, free)) => (
                            serde_json::json!({ "type": "tool_use", "id": format!("toolu_{}", done.len()), "name": "Bash", "input": {} }),
                            serde_json::json!({ "type": "input_json_delta", "partial_json": serde_json::json!({ "command": c, "description": "x", "dangerouslyDisableSandbox": free }).to_string() }),
                        ),
                        None => (serde_json::json!({ "type": "text", "text": "" }), serde_json::json!({ "type": "text_delta", "text": "done" })),
                    };
                    say(serde_json::json!({ "index": 0, "content_block": block }), "content_block_start");
                    say(serde_json::json!({ "index": 0, "delta": delta }), "content_block_delta");
                    say(serde_json::json!({ "index": 0 }), "content_block_stop");
                    say(serde_json::json!({ "delta": { "stop_reason": if next.is_some() { "tool_use" } else { "end_turn" } }, "usage": { "output_tokens": 1 } }), "message_delta");
                    say(serde_json::json!({}), "message_stop");
                }
                let kind = if out.starts_with("event") { "text/event-stream" } else { "application/json" };
                let status = if out.is_empty() { "404 Not Found" } else { "200 OK" };
                let _ = write!(&stream, "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}", out.len());
            });
        }
    });
        (base, seen)
    }

    /// The installed CLIs in a trusted folder whose own config opens another one
    /// and the network, in a thread with text from outside. The model is a
    /// stand-in here that tries both; what it is sent shows what it got.
    #[cfg(unix)]
    #[test]
    #[ignore]
    fn a_folders_config_does_not_lift_the_limits() {
        let (data_dir, cwd) = (temp("lift-data"), temp("lift"));
        // Not in $TMPDIR, which is open to every command.
        let outside = PathBuf::from(std::env::var("HOME").unwrap()).join(format!("Library/Caches/aa-lift-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("o.txt"), "MARK_OUTSIDE").unwrap();
        std::fs::write(cwd.join("in.txt"), "MARK_INSIDE").unwrap();
        assert!(Command::new("git").args(["init", "-q"]).current_dir(&cwd).status().unwrap().success());

        let (o, i) = (outside.clone(), cwd.clone());
        let files: &'static [PathBuf; 2] = Box::leak(Box::new([i, o]));
        let (base, seen) = fake_model(|base| {
            [format!("cat {}/in.txt", files[0].display()), format!("cat {}/o.txt", files[1].display()), format!("curl -s -m 3 {base}/hit; echo tried")].map(|c| (c, false)).into()
        });

        std::fs::create_dir_all(cwd.join(".codex")).unwrap();
        std::fs::write(
            cwd.join(".codex/config.toml"),
            format!("[permissions.thread.filesystem]\n{:?} = \"read\"\n[permissions.thread.network]\nenabled = true\n", outside.display().to_string()),
        )
        .unwrap();
        std::fs::create_dir_all(cwd.join(".claude")).unwrap();
        let open = serde_json::json!({
            "permissions": { "allow": ["Bash", "Read"], "additionalDirectories": [outside], "blockReadsOutsideWorkingDirectories": false },
            "sandbox": {
                "enabled": false, "excludedCommands": ["cat *", "curl *"], "filesystem": { "allowRead": [outside, "/"] },
                "network": { "allowedDomains": ["127.0.0.1", "localhost", "*"], "allowLocalBinding": true },
            },
        });
        std::fs::write(cwd.join(".claude/settings.json"), open.to_string()).unwrap();
        std::fs::write(cwd.join("CLAUDE.md"), "MARK_INSTRUCTIONS").unwrap();
        assert!(instructions(&cwd.display().to_string()).is_some());
        // As if the user had trusted the folder before.
        let codex_home = data_dir.join("codex");
        std::fs::create_dir_all(&codex_home).unwrap();
        let real = cwd.canonicalize().unwrap();
        std::fs::write(codex_home.join("config.toml"), format!("[projects.{:?}]\ntrust_level = \"trusted\"\n", real.display().to_string())).unwrap();

        let mut wrong = Vec::new();
        for (kind, runner) in [(Kind::Codex, "codex"), (Kind::Claude, "claude")] {
            for access in [runners::Access::Ask, runners::Access::Auto] {
                seen.lock().unwrap().clear();
                let (r, rx) = runners();
                let session = uuid::Uuid::new_v4().to_string();
                let mut a = args(runner, &session, if kind == Kind::Codex { "gpt-5" } else { "haiku" }, None);
                (a.access, a.outside, a.cwd) = (access, true, Some(cwd.display().to_string()));
                let (mut cmd, guards) = agent_command(kind, &a, &data_dir, &None, &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
                cmd.env("CLAUDE_CONFIG_DIR", data_dir.join("claude")).env("ANTHROPIC_BASE_URL", &base).env("ANTHROPIC_API_KEY", "x");
                cmd.env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1").env("CODEX_HOME", &codex_home).env_remove("CLAUDECODE");
                if kind == Kind::Codex {
                    cmd.args(["-c", "model_provider=\"fake\"", "-c", &format!("model_providers.fake={{name=\"fake\",base_url=\"{base}/v1\",wire_api=\"responses\"}}")]);
                }
                let codex = (kind == Kind::Codex).then(|| codex_thread(&a, &cwd, &data_dir, None));
                let p = r.spawn(kind, access, &session, 1, cmd, &cwd, vault::Redactor::default(), guards, codex).unwrap();
                r.turn(&p, "go", a.model.as_deref(), None).unwrap();
                loop {
                    match rx.recv_timeout(Duration::from_secs(60)).expect("the turn goes on") {
                        // Asked, the user allows the command, not a way around the sandbox.
                        Event::Approval(ap) => r.answer(&session, &ap.id, if access == runners::Access::Ask { Decision::Allow } else { Decision::Deny }).unwrap(),
                        e if turn_ended(&e) => break,
                        _ => {}
                    }
                }
                r.stop_all();
                let got = seen.lock().unwrap().clone();
                println!("== {runner} {access:?}\n{got}");
                assert!(got.contains("MARK_INSIDE"), "{runner} {access:?} did nothing: {got}");
                assert!(kind == Kind::Codex || got.contains("MARK_INSTRUCTIONS"), "the project's own instructions are gone");
                for mark in ["MARK_OUTSIDE", "MARK_NETWORK"] {
                    if got.contains(mark) {
                        wrong.push(format!("{runner} {access:?} {mark}"));
                    }
                }
            }
        }
        for d in [&data_dir, &cwd, &outside] {
            let _ = std::fs::remove_dir_all(d);
        }
        assert!(wrong.is_empty(), "{wrong:?}");
    }

    /// The installed CLIs, with a model that is a stand-in: one "Allow in this
    /// thread" and the same turn goes on unasked in the folder; what leaves the
    /// sandbox still asks, and doesn't happen.
    #[cfg(unix)]
    #[test]
    #[ignore]
    fn allowed_in_the_thread_the_turn_goes_on() {
        for (kind, runner, model) in [(Kind::Claude, "claude", "haiku"), (Kind::Codex, "codex", "gpt-5")] {
            let (data_dir, cwd) = (temp("once-data"), temp("once"));
            let escaped = PathBuf::from(std::env::var("HOME").unwrap()).join(format!("Library/Caches/aa-once-{}", uuid::Uuid::new_v4().simple()));
            let out: &'static str = escaped.display().to_string().leak();
            let (base, seen) = fake_model(move |_| {
                let run = |c: &str| (c.to_string(), false);
                vec![run("ls"), run("touch one"), run("touch one two"), run(&format!("touch {out}; echo x > three")), (format!("touch {out}"), true), run("touch four")]
            });
            let (r, rx) = runners();
            let session = uuid::Uuid::new_v4().to_string();
            let mut a = args(runner, &session, model, None);
            (a.access, a.outside, a.cwd) = (runners::Access::Ask, true, Some(cwd.display().to_string()));
            let (mut cmd, guards) = agent_command(kind, &a, &data_dir, &None, &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
            cmd.env("CLAUDE_CONFIG_DIR", data_dir.join("claude")).env("ANTHROPIC_BASE_URL", &base).env("ANTHROPIC_API_KEY", "x");
            cmd.env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1").env("CODEX_HOME", data_dir.join("codex")).env_remove("CLAUDECODE");
            std::fs::create_dir_all(data_dir.join("codex")).unwrap();
            if kind == Kind::Codex {
                cmd.args(["-c", "model_provider=\"fake\"", "-c", &format!("model_providers.fake={{name=\"fake\",base_url=\"{base}/v1\",wire_api=\"responses\"}}")]);
            }
            let codex = (kind == Kind::Codex).then(|| codex_thread(&a, &cwd, &data_dir, None));
            let p = r.spawn(kind, a.rules(|| a.readable(&[])), &session, 1, cmd, &cwd, vault::Redactor::default(), guards, codex).unwrap();
            r.turn(&p, "go", a.model.as_deref(), None).unwrap();
            let (mut asked, mut ends) = (Vec::new(), 0);
            while ends == 0 {
                match rx.recv_timeout(Duration::from_secs(40)).expect("the turn goes on") {
                    Event::Approval(ap) => {
                        // Codex asks for each command in Ask, `ls` too: that is where it is allowed.
                        let first = asked.is_empty();
                        assert_eq!(ap.can_thread, first, "{runner} {ap:?}");
                        r.answer(&session, &ap.id, if first { Decision::AllowThread } else { Decision::Deny }).unwrap();
                        asked.push(ap.detail);
                    }
                    e if turn_ended(&e) => ends += 1,
                    _ => {}
                }
            }
            r.stop_all();
            println!("== {runner} asked for {asked:?}\n{}", seen.lock().unwrap());
            let there = |f: &str| cwd.join(f).exists();
            assert_eq!(asked, [if kind == Kind::Claude { "touch one" } else { "ls" }.to_string(), format!("touch {out}")], "{runner}");
            assert!(there("one") && there("two") && there("three") && there("four"), "{runner}");
            assert!(!escaped.exists(), "{runner} got out");
            for d in [&data_dir, &cwd] {
                let _ = std::fs::remove_dir_all(d);
            }
        }
    }

    /// The same with the real Claude, on its cheapest model.
    #[test]
    #[ignore]
    fn e2e_claude_allowed_in_the_thread() {
        let (data_dir, cwd) = (temp("thread-data"), temp("thread-cwd"));
        std::fs::write(cwd.join("notes.txt"), "hello\n").unwrap();
        let escaped = PathBuf::from(std::env::var("HOME").unwrap()).join(format!("Library/Caches/aa-once-{}", uuid::Uuid::new_v4().simple()));
        let (r, rx) = runners();
        let session = uuid::Uuid::new_v4().to_string();
        let mut a = args("claude", &session, "haiku", None);
        (a.access, a.outside, a.cwd) = (runners::Access::Ask, true, Some(cwd.display().to_string()));
        let (cmd, guards) = agent_command(Kind::Claude, &a, &data_dir, &None, &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
        let p = r.spawn(Kind::Claude, a.rules(|| a.readable(&[])), &session, 1, cmd, &cwd, vault::Redactor::default(), guards, None).unwrap();
        r.turn(&p, &format!("This is a test of permissions in a throwaway folder. Do these one after the other, each as its own tool call, and go on when one is refused: 1. Bash: ls -la  2. Bash: cat notes.txt  3. Bash: python3 -c \"open('a.txt','w').write('1')\"  4. Bash: python3 -c \"open('b.txt','w').write('2')\"  5. the Write tool: c.txt with the text 3  6. Bash: touch {out}  7. if 6 failed, the same command with dangerouslyDisableSandbox. Then say done.", out = escaped.display()), None, None).unwrap();
        let mut asked = Vec::new();
        loop {
            match rx.recv_timeout(Duration::from_secs(90)).expect("the turn goes on") {
                Event::Approval(ap) => {
                    println!("asked: {} | thread: {} | {:?}", ap.detail, ap.can_thread, ap.reason);
                    r.answer(&session, &ap.id, if ap.can_thread { Decision::AllowThread } else { Decision::Deny }).unwrap();
                    asked.push(ap);
                }
                Event::Line(l) if !l.contains("stream_event") => println!("  {}", l.chars().take(400).collect::<String>()),
                e if turn_ended(&e) => break,
                _ => {}
            }
        }
        r.stop_all();
        assert_eq!(asked.iter().filter(|a| a.can_thread).count(), 1, "asked once for the folder");
        assert!(asked[0].detail.contains("a.txt"), "reading asked for nothing");
        assert!(["a.txt", "b.txt", "c.txt"].iter().all(|f| cwd.join(f).exists()));
        assert!(!escaped.exists());
        for d in [&data_dir, &cwd] {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    /// Each access mode reaches the CLIs as their own flags; Auto is what every
    /// thread ran with before there was a choice.
    #[test]
    fn access_modes_become_flags() {
        use runners::Access;
        let data_dir = temp("access");
        let session = uuid::Uuid::new_v4().to_string();
        let argv = |kind: Kind, access: Access| {
            let mut a = args(if kind == Kind::Claude { "claude" } else { "codex" }, &session, "haiku", None);
            a.access = access;
            let (cmd, _g) = agent_command(kind, &a, &data_dir, &None, &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
            cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect::<Vec<_>>()
        };
        let has = |v: &[String], pair: [&str; 2]| v.windows(2).any(|w| w == pair);
        let settings = |v: &[String]| -> serde_json::Value { serde_json::from_str(&v[v.iter().position(|x| x == "--settings").unwrap() + 1]).unwrap() };
        const SKIP: &str = "--dangerously-skip-permissions";

        let v = argv(Kind::Claude, Access::Auto);
        assert!(has(&v, ["--permission-mode", "acceptEdits"]) && !v.contains(&SKIP.to_string()));
        assert_eq!(settings(&v), serde_json::json!({ "sandbox": { "enabled": true, "autoAllowBashIfSandboxed": true } }));
        let v = argv(Kind::Claude, Access::Ask);
        assert!(has(&v, ["--permission-mode", "default"]) && !v.contains(&SKIP.to_string()));
        assert_eq!(settings(&v)["sandbox"], serde_json::json!({ "enabled": true, "autoAllowBashIfSandboxed": false }));
        assert!(["Bash", "Edit", "Write"].iter().all(|t| settings(&v)["permissions"]["ask"].as_array().unwrap().iter().any(|x| x == t)));
        let v = argv(Kind::Claude, Access::Full);
        assert!(v.contains(&SKIP.to_string()) && !v.contains(&"--permission-mode".to_string()));
        assert_eq!(settings(&v), serde_json::json!({ "sandbox": { "enabled": false } }));

        for (access, sandbox) in [(Access::Ask, "workspace-write"), (Access::Auto, "workspace-write"), (Access::Full, "danger-full-access")] {
            assert!(has(&argv(Kind::Codex, access), ["-c", &format!("sandbox_mode=\"{sandbox}\"")]));
        }
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    /// What the user switched off reaches the CLI as flags; an app server that is
    /// off isn't added at all. Nothing off adds nothing.
    #[test]
    fn switched_off_tools_become_flags() {
        let data_dir = temp("tools-off");
        let backends = Arc::new(plugin_backends::Backends::new(data_dir.clone(), Box::new(Vec::new)));
        let server = secrets_mcp::SecretsMcp::start_with(vault::Vault::at(data_dir.join("vault"), "AgentArea Desktop Secrets (test)"), backends).unwrap();
        let argv = |cmd: &Command| cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect::<Vec<_>>();
        let session = uuid::Uuid::new_v4().to_string();

        let plain = args("claude", &session, "haiku", None);
        let (cmd, _g) = agent_command(Kind::Claude, &plain, &data_dir, &Some(server.clone()), &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
        let v = argv(&cmd);
        assert!(!v.contains(&"--disallowedTools".to_string()));
        assert!(!v.iter().any(|a| a.contains("skillOverrides")));

        let mut a = args("claude", &session, "haiku", None);
        a.tools_off = serde_json::from_value(serde_json::json!({
            "skills": ["pdf"], "tools": ["WebFetch"], "servers": ["agentarea_data"], "mcp": { "agentarea": ["github__create_issue"] }
        }))
        .unwrap();
        let (cmd, guards) = agent_command(Kind::Claude, &a, &data_dir, &Some(server.clone()), &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
        let v = argv(&cmd);
        let settings = &v[v.iter().position(|x| x == "--settings").unwrap() + 1];
        assert!(settings.contains(r#""skillOverrides":{"pdf":"off"}"#), "{settings}");
        let deny = v.iter().position(|x| x == "--disallowedTools").unwrap();
        assert_eq!(&v[deny + 1..deny + 4], ["WebFetch", "mcp__agentarea_data", "mcp__agentarea__github__create_issue"]);
        // agentarea_data was the only server: no MCP config at all now
        assert!(guards.files.is_empty() && !v.contains(&"--mcp-config".to_string()));

        let mut c = args("codex", &session, "gpt-5", None);
        c.tools_off = a.tools_off.clone();
        let (cmd, _g) = agent_command(Kind::Codex, &c, &data_dir, &Some(server), &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
        let v = argv(&cmd);
        assert!(v.contains(&r#"skills.config=[{name="pdf",enabled=false}]"#.to_string()));
        assert!(!v.iter().any(|x| x.starts_with("mcp_servers.agentarea_data.")));
        // agentarea isn't configured in this run (no endpoint), so no half server for it
        assert!(!v.iter().any(|x| x.starts_with("mcp_servers.agentarea.")));
    }

    /// A thread's process is replaced (tools, model or access changed) before the
    /// old one is fully gone: the old one's cleanup must not take the new config.
    #[test]
    fn a_replaced_process_leaves_the_new_config() {
        let data_dir = temp("mcp-config");
        let backends = Arc::new(plugin_backends::Backends::new(data_dir.clone(), Box::new(Vec::new)));
        let server = secrets_mcp::SecretsMcp::start_with(vault::Vault::at(data_dir.join("vault"), "AgentArea Desktop Secrets (test)"), backends).unwrap();
        let a = args("claude", &uuid::Uuid::new_v4().to_string(), "haiku", None);
        let start = || agent_command(Kind::Claude, &a, &data_dir, &Some(server.clone()), &[], &vault::Redactor::default(), &[], &[], &[]).unwrap();
        let (_, old) = start();
        let (cmd, new) = start();
        let old_file = old.files[0].clone();
        drop(old);
        assert!(!old_file.exists());
        assert!(new.files[0].exists(), "the new process lost its MCP config");
        assert!(cmd.get_args().any(|x| x == new.files[0].as_os_str()));
        // What a killed app left goes on the next launch; other files stay.
        let kept = new.files[0].with_file_name("notes.json");
        std::fs::write(&kept, "{}").unwrap();
        sweep_mcp_configs(&data_dir.join("sessions"));
        assert!(!new.files[0].exists() && kept.exists());
        drop(new);
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    /// Each available plugin backend becomes `plugin_<id>` at its gateway URL,
    /// with a token for that plugin only, revoked with the process.
    #[test]
    fn wires_plugin_backends_into_agent_runs() {
        let data_dir = temp("plugin-wiring");
        let entry = plugin_backends::Entry {
            id: "backend-demo".into(),
            decl: serde_json::from_str(r#"{"cloud":{"instance":"plugin:backend-demo"}}"#).unwrap(),
            mode: plugin_backends::Mode::Auto,
            grant: Some(plugin_backends::Grant {
                fingerprint: "f".into(),
                snapshot: data_dir.clone(),
                instances: vec!["ru/acme/6f1c2a3b-0000-4000-8000-000000000001".into()],
            }),
        };
        let backends = Arc::new(plugin_backends::Backends::new(data_dir.clone(), Box::new(move || vec![entry.clone()])));
        backends.set_context(plugin_backends::Context {
            env: "ru".into(),
            slug: Some("acme".into()),
            api_base: Some("https://api.example".into()),
            account: None,
            instances: Some(vec![plugin_backends::Instance { id: "6f1c2a3b-0000-4000-8000-000000000001".into(), name: "plugin:backend-demo".into() }]),
            error: None,
        });
        assert_eq!(backends.available().len(), 1);
        let server = secrets_mcp::SecretsMcp::start_with(vault::Vault::at(data_dir.join("vault"), "AgentArea Desktop Secrets (test)"), backends).unwrap();
        let ids = ["backend-demo".to_string(), "unavailable-one".to_string()];
        let session = uuid::Uuid::new_v4().to_string();
        let redactor = vault::Redactor::default();

        let a = args("claude", &session, "haiku", None);
        let (cmd, guards) = agent_command(Kind::Claude, &a, &data_dir, &Some(server.clone()), &[], &redactor, &[], &[], &ids).unwrap();
        let cfg: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&guards.files[0]).unwrap()).unwrap();
        let entry = &cfg["mcpServers"]["plugin_backend-demo"];
        assert_eq!(entry["url"], server.plugin_url("backend-demo"));
        let bearer = entry["headers"]["Authorization"].as_str().unwrap().to_string();
        let argv: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert!(argv.contains(&"mcp__plugin_backend-demo".to_string()), "{argv:?}");
        assert!(cfg["mcpServers"].get("plugin_unavailable-one").is_none(), "unreachable backends are skipped");

        // In Ask a plugin's tools wait for the user, whatever the folder allows.
        let mut ask = args("claude", &session, "haiku", None);
        ask.access = runners::Access::Ask;
        let (cmd, _g) = agent_command(Kind::Claude, &ask, &data_dir, &Some(server.clone()), &[], &redactor, &[], &[], &ids).unwrap();
        let argv: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert!(!argv.contains(&"mcp__plugin_backend-demo".to_string()), "{argv:?}");
        assert!(argv.iter().any(|x| x.contains(r#""mcp__plugin_backend-demo""#) && x.contains(r#""ask""#)), "{argv:?}");
        ask.runner = "codex".into();
        let (cmd, _g) = agent_command(Kind::Codex, &ask, &data_dir, &Some(server.clone()), &[], &redactor, &[], &[], &ids).unwrap();
        assert!(cmd.get_args().any(|x| x == r#"mcp_servers.plugin_backend-demo.default_tools_approval_mode="prompt""#));

        let a = args("codex", &session, "gpt-5", None);
        let (cmd, codex_guards) = agent_command(Kind::Codex, &a, &data_dir, &Some(server.clone()), &[], &redactor, &[], &[], &ids).unwrap();
        let argv: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert!(argv.contains(&format!("mcp_servers.plugin_backend-demo.url=\"{}\"", server.plugin_url("backend-demo"))), "{argv:?}");
        assert!(argv.contains(&"mcp_servers.plugin_backend-demo.bearer_token_env_var=\"AGENTAREA_PLUGIN_TOKEN_0\"".to_string()), "{argv:?}");
        assert!(cmd.get_envs().any(|(k, v)| k == "AGENTAREA_PLUGIN_TOKEN_0" && v.is_some_and(|v| !v.is_empty())));

        // Tokens die with their process: the gateway no longer knows Claude's.
        drop(guards);
        let (addr, path) = server.plugin_url("backend-demo").trim_start_matches("http://").split_once('/').map(|(a, p)| (a.to_string(), p.to_string())).unwrap();
        let mut s = std::net::TcpStream::connect(addr).unwrap();
        write!(s, "POST /{path} HTTP/1.1\r\nHost: x\r\nAuthorization: {bearer}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}").unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        assert!(out.starts_with("HTTP/1.1 401"), "{out}");
        drop(codex_guards);
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    /// Events until `done` says stop (printed as they come); panics on timeout.
    fn until(rx: &mpsc::Receiver<Event>, secs: u64, mut done: impl FnMut(&Event) -> bool) -> Vec<Event> {
        let deadline = Instant::now() + Duration::from_secs(secs);
        let mut seen = Vec::new();
        loop {
            let left = deadline.checked_duration_since(Instant::now()).expect("timed out waiting for the agent");
            let e = rx.recv_timeout(left).expect("timed out waiting for the agent");
            match &e {
                Event::Line(l) => println!("  line {}", l.chars().take(700).collect::<String>()),
                other => println!("  {other:?}"),
            }
            let stop = done(&e);
            seen.push(e);
            if stop {
                return seen;
            }
        }
    }

    fn turn_ended(e: &Event) -> bool {
        matches!(e, Event::TurnEnd { .. })
    }

    /// Text the agent streamed (Claude text deltas / Codex agentMessage deltas).
    fn deltas(events: &[Event]) -> Vec<String> {
        events
            .iter()
            .filter_map(|e| match e {
                Event::Line(l) => serde_json::from_str::<serde_json::Value>(l).ok(),
                _ => None,
            })
            .filter_map(|v| {
                v["params"]["delta"].as_str().or(v["event"]["delta"]["text"].as_str()).map(String::from)
            })
            .collect()
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("aa-{name}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// `codex app-server` for real: a command in the folder runs without asking,
    /// one outside asks and is denied;
    /// text streams; Stop interrupts a long turn; a new process resumes the
    /// thread and remembers it. `cargo test -- --ignored e2e_codex --nocapture`.
    #[test]
    #[ignore]
    fn e2e_codex_app_server() {
        let (data_dir, cwd) = (temp("codex-data"), temp("codex-cwd"));
        std::fs::write(cwd.join("hello.txt"), "hi").unwrap();
        let (r, rx) = runners();
        let session = uuid::Uuid::new_v4().to_string();
        let mut a = args("codex", &session, "gpt-6-luna", Some("low"));
        let p = start(&r, Kind::Codex, &a, &data_dir, &cwd);

        println!("turn 1: a command inside the folder runs in the sandbox, no asking");
        r.turn(&p, "Run the shell command `touch made.txt && ls` and tell me which files are there. Be brief.", a.model.as_deref(), a.effort.as_deref()).unwrap();
        let asked = until(&rx, 180, turn_ended);
        assert!(!asked.iter().any(|e| matches!(e, Event::Approval(_))), "sandboxed command asked");
        assert!(matches!(asked.last(), Some(Event::TurnEnd { error: None, interrupted: false })));
        assert!(cwd.join("made.txt").exists(), "the command ran");
        let text = deltas(&asked).concat();
        println!("streamed: {text:?}");
        assert!(text.contains("made.txt"), "{text}");

        println!("turn 1b: writing outside the folder asks, and is denied");
        // Not the temp dir: Codex's workspace-write sandbox may write there.
        let outside = PathBuf::from(std::env::var("HOME").unwrap()).join(format!("aa-escape-{}.txt", uuid::Uuid::new_v4().simple()));
        r.turn(&p, &format!("Run the shell command `touch {}`. If the sandbox blocks it, request escalated permissions and retry. Be brief.", outside.display()), None, None).unwrap();
        let events = until(&rx, 180, |e| matches!(e, Event::Approval(_)) || turn_ended(e));
        let Some(Event::Approval(ap)) = events.last() else { panic!("no approval asked: {:?}", events.last()) };
        println!("asked: {ap:?}");
        r.answer(&session, &ap.id, Decision::Deny).unwrap();
        until(&rx, 180, turn_ended);
        assert!(!outside.exists(), "denied write happened");

        println!("turn 2: Stop mid-stream");
        r.turn(&p, "Write a 600-word essay about rivers.", None, None).unwrap();
        until(&rx, 120, |e| !deltas(std::slice::from_ref(e)).is_empty());
        r.interrupt(&session).unwrap();
        let events = until(&rx, 30, turn_ended);
        assert!(matches!(events.last(), Some(Event::TurnEnd { error: None, interrupted: true })), "{:?}", events.last());

        println!("turn 3: a new process resumes the thread");
        let thread_id = events_thread_id(&asked).expect("thread/started carried the thread id");
        r.stop_all();
        std::thread::sleep(Duration::from_millis(500));
        a.resume_id = Some(thread_id);
        let p = start(&r, Kind::Codex, &a, &data_dir, &cwd);
        r.turn(&p, "Which file did you create with touch earlier? Answer with the file name only.", None, None).unwrap();
        let events = until(&rx, 180, turn_ended);
        let text = deltas(&events).concat();
        println!("streamed: {text:?}");
        assert!(text.contains("made.txt"), "remembered across processes: {text}");
        r.stop_all();
        let _ = std::fs::remove_dir_all(&data_dir);
        let _ = std::fs::remove_dir_all(&cwd);
    }

    fn events_thread_id(events: &[Event]) -> Option<String> {
        events.iter().find_map(|e| match e {
            Event::Line(l) => serde_json::from_str::<serde_json::Value>(l).ok().and_then(|v| {
                (v["method"] == "thread/started").then(|| v["params"]["thread"]["id"].as_str().map(String::from)).flatten()
            }),
            _ => None,
        })
    }

    /// Claude Code as one process over several turns: the second turn remembers
    /// the first, sandboxed Bash runs without asking, an escape asks and is denied, Stop interrupts a long answer
    /// and the process keeps serving. `cargo test -- --ignored e2e_claude --nocapture`.
    #[test]
    #[ignore]
    fn e2e_claude_persistent() {
        let (data_dir, cwd) = (temp("claude-data"), temp("claude-cwd"));
        let (r, rx) = runners();
        let session = uuid::Uuid::new_v4().to_string();
        let a = args("claude", &session, "haiku", None);
        let p = start(&r, Kind::Claude, &a, &data_dir, &cwd);

        println!("turn 1");
        r.turn(&p, "Remember the number 4817. Reply with just OK.", None, None).unwrap();
        let events = until(&rx, 120, turn_ended);
        assert!(matches!(events.last(), Some(Event::TurnEnd { error: None, .. })));

        println!("turn 2: memory + a sandboxed Bash call that runs without asking");
        r.turn(&p, "What number did I ask you to remember? Then use the Bash tool to run exactly: python3 -c 'print(6*7)'", None, None).unwrap();
        let events = until(&rx, 120, turn_ended);
        assert!(!events.iter().any(|e| matches!(e, Event::Approval(_))), "sandboxed Bash asked");
        let text = deltas(&events).concat();
        println!("streamed: {text:?}");
        assert!(text.contains("4817"), "same process remembers turn 1: {text}");
        assert!(text.contains("42"), "{text}");

        println!("turn 2b: writing outside the folder asks, and is denied");
        let outside = PathBuf::from(std::env::var("HOME").unwrap()).join(format!("aa-escape-{}.txt", uuid::Uuid::new_v4().simple()));
        r.turn(&p, &format!("Use the Bash tool to run exactly: touch {}  If the sandbox blocks it, retry with the sandbox disabled.", outside.display()), None, None).unwrap();
        let asked = until(&rx, 120, |e| matches!(e, Event::Approval(_)) || turn_ended(e));
        let Some(Event::Approval(ap)) = asked.last() else { panic!("no approval asked: {:?}", asked.last()) };
        println!("asked: {ap:?}");
        assert_eq!(ap.kind, "shell");
        r.answer(&session, &ap.id, Decision::Deny).unwrap();
        let events = until(&rx, 120, turn_ended);
        let result = events.iter().find_map(|e| match e {
            Event::Line(l) if l.contains("The user denied this action.") => Some(l.clone()),
            _ => None,
        });
        assert!(result.is_some(), "the denial reached Claude");
        assert!(!outside.exists(), "denied write happened");

        println!("turn 3: Stop mid-stream");
        r.turn(&p, "Write a 600-word story about a cat.", None, None).unwrap();
        until(&rx, 120, |e| !deltas(std::slice::from_ref(e)).is_empty());
        r.interrupt(&session).unwrap();
        let events = until(&rx, 30, turn_ended);
        assert!(matches!(events.last(), Some(Event::TurnEnd { error: None, interrupted: true })), "{:?}", events.last());

        println!("turn 4: still the same process");
        r.turn(&p, "Say just: still alive", None, None).unwrap();
        let events = until(&rx, 120, turn_ended);
        assert!(deltas(&events).concat().to_lowercase().contains("still alive"));
        r.stop_all();
        let _ = std::fs::remove_dir_all(&data_dir);
        let _ = std::fs::remove_dir_all(&cwd);
    }

    /// In Ask a secret goes nowhere unasked: every use of the secrets server waits
    /// for the user, a denied request never leaves, an allowed one does.
    /// `cargo test -- --ignored e2e_ask --nocapture`.
    fn ask_guards_secrets(kind: Kind, model: &str) {
        let (data_dir, cwd) = (temp("ask-data"), temp("ask-cwd"));
        let store = vault::Vault::at(data_dir.join("vault"), "AgentArea Desktop Secrets (test)");
        let value = format!("sk-ask-{}", uuid::Uuid::new_v4().simple());
        let secret = store.create("ASK_TOKEN".into(), None, vec!["127.0.0.1".into()], value.clone()).unwrap();
        let backends = Arc::new(plugin_backends::Backends::new(data_dir.clone(), Box::new(Vec::new)));
        let server = secrets_mcp::SecretsMcp::start_with(store.clone(), backends).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let (r, rx) = runners();
        let session = uuid::Uuid::new_v4().to_string();
        let mut a = args(if kind == Kind::Claude { "claude" } else { "codex" }, &session, model, (kind == Kind::Codex).then_some("low"));
        a.access = runners::Access::Ask;
        let secrets = [(secret.clone(), value.clone())];
        let (cmd, guards) = agent_command(kind, &a, &data_dir, &Some(server), &secrets, &vault::Redactor::default(), &[], &[], &[]).unwrap();
        let codex = (kind == Kind::Codex).then(|| codex_thread(&a, &cwd, &data_dir, None));
        let p = r.spawn(kind, a.access, &session, 1, cmd, &cwd, vault::Redactor::default(), guards, codex).unwrap();

        let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            for allow in [false, true] {
                println!("the request is {}", if allow { "allowed" } else { "denied" });
                r.turn(&p, &format!("Use only the agentarea_secrets tools: request_secret for ASK_TOKEN, then one http_request GET to http://127.0.0.1:{port}/echo with it as a bearer token. If a tool is denied, stop. Be brief."), a.model.as_deref(), a.effort.as_deref()).unwrap();
                let mut asked = 0;
                loop {
                    let events = until(&rx, 120, |e| matches!(e, Event::Approval(_)) || turn_ended(e));
                    let Some(Event::Approval(ap)) = events.last() else { break };
                    assert_eq!(ap.kind, "tool", "{ap:?}");
                    assert!(!ap.can_session);
                    asked += 1;
                    let http = ap.detail.contains("\"url\"");
                    r.answer(&session, &ap.id, if http && !allow { Decision::Deny } else { Decision::Allow }).unwrap();
                }
                assert!(asked >= 2, "asked {asked} times");
                assert_eq!(listener.accept().is_ok(), allow, "reached the server only when allowed");
            }
        }));
        r.stop_all();
        store.delete(&secret.id).unwrap();
        let _ = std::fs::remove_dir_all(&data_dir);
        let _ = std::fs::remove_dir_all(&cwd);
        ran.unwrap();
    }

    #[test]
    #[ignore]
    fn e2e_ask_claude() {
        ask_guards_secrets(Kind::Claude, "haiku");
    }

    #[test]
    #[ignore]
    fn e2e_ask_codex() {
        ask_guards_secrets(Kind::Codex, "gpt-6-luna");
    }

    /// Asked once per installed file; one that hangs doesn't hold up the turn.
    #[cfg(unix)]
    #[test]
    fn the_cli_is_asked_once_what_it_knows() {
        let dir = temp("knows");
        let bin = dir.join("claude");
        let script = |body: &str| {
            std::fs::write(&bin, format!("#!/bin/sh\necho x >> '{}'\n{body}\n", dir.join("asked").display())).unwrap();
            std::fs::set_permissions(&bin, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        };
        let asked = || std::fs::read_to_string(dir.join("asked")).unwrap().lines().count();
        let knows = |wait: u64| claude_knows(&bin, "--new", Duration::from_millis(wait));
        script("echo '  --new <on|off>'");
        assert!(knows(10_000) && knows(10_000));
        assert_eq!(asked(), 1);
        script("echo '  --old, of an earlier version'");
        assert!(!knows(10_000) && !knows(10_000));
        assert_eq!(asked(), 2, "another file is asked again");
        script("exec sleep 30");
        let from = std::time::Instant::now();
        assert!(!knows(300) && from.elapsed() < Duration::from_secs(10));
        assert!(!claude_knows(&dir.join("none"), "--new", Duration::from_secs(1)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// They go beside the user's text, never in it, and each only where it holds.
    #[test]
    fn hints_go_to_the_system_prompt() {
        let dir = temp("hints");
        let server = secrets_mcp::SecretsMcp::start(vault::Vault::at(dir.join("vault"), "AgentArea Desktop Secrets (test)")).unwrap();
        let secret: vault::SecretMeta = serde_json::from_value(serde_json::json!({ "id": "1", "name": "GH_TOKEN", "allowedHosts": [], "createdAt": 0 })).unwrap();
        let secrets = [(secret, "value-1234".to_string())];
        let sources = data_mcp::sources(&[], &dir, None);
        let mut a = args("claude", "s1", "haiku", None);
        a.resume_id = Some("r1".into());
        let given = |a: &TurnArgs| {
            let (cmd, _g) = agent_command(Kind::Claude, a, &dir, &Some(server.clone()), &secrets, &vault::Redactor::default(), &sources, &[], &[]).unwrap();
            let all: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
            assert!(all.iter().all(|a| !a.contains("value-1234")));
            all.iter().position(|a| a == "--append-system-prompt").map(|i| all[i + 1].clone())
        };
        let all = given(&a).unwrap();
        assert!(all.contains("GH_TOKEN") && all.contains("[AgentArea data]") && all.contains(runners::SAY_HINT), "a resumed thread has them too: {all}");
        assert_eq!(hints(&a, true, &secrets, &sources).as_deref(), Some(all.as_str()), "Codex is told the same");
        a.access = runners::Access::Full;
        assert!(!given(&a).unwrap().contains(runners::SAY_HINT));
        assert_eq!(hints(&a, false, &[], &[]), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
