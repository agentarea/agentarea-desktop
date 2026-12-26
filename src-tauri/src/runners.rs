//! Local agent CLIs as long-lived processes: one per thread, kept between
//! turns, speaking each CLI's own protocol over stdio.
//!
//! - **Codex**: `codex app-server`, JSON-RPC 2.0 as JSONL. We `initialize`,
//!   then `thread/start` (or `thread/resume` with the stored thread id) once
//!   per process, and every turn is a `turn/start`. Approvals arrive as server
//!   requests (`item/commandExecution/requestApproval`, …) and are answered
//!   with the user's decision. One process per thread rather than one shared:
//!   each thread has its own MCP config and bearer tokens, which Codex reads
//!   from `-c` flags and the process env, so a process is the unit of config.
//! - **Claude Code**: `claude -p --input-format stream-json`, one user message
//!   per turn on stdin. Permission prompts use `--permission-prompt-tool stdio`
//!   — the control protocol the Claude Agent SDK speaks: the CLI sends a
//!   `control_request` (`can_use_tool`) on stdout and waits for our
//!   `control_response` (`{"behavior":"allow"|"deny",…}`) on stdin. Stop is a
//!   `control_request` with subtype `interrupt` on the same channel.
//!
//! What runs without asking is the thread's `Access` mode, fixed for the life of
//! a process (a change restarts it on the next turn), except that the user may
//! raise "Ask" to "Auto" from a request, at once (`Runners::raise`). "Ask" asks for every
//! command and edit, "Full access" has no sandbox and asks nothing. The default,
//! "Auto", is like Codex's own: reads, edits inside the
//! thread's folder and shell commands in the OS sandbox (writes confined to
//! the folder, no network) run without asking — Claude: `acceptEdits` +
//! Read/Glob/Grep + sandboxed Bash auto-allowed; Codex: `on-request` with the
//! workspace-write sandbox, file changes all in the folder accepted here.
//! Stepping outside the sandbox, edits elsewhere and other tools (web, …) ask
//! the user. The
//! AgentArea MCP servers (`agentarea`, `agentarea_secrets`, `agentarea_data`)
//! are pre-approved: they are governed on their own side. In "Ask" secrets and
//! plugin servers ask too (`Access::asks_server`).
//!
//! The UI gets `agent-line` (stdout lines worth parsing, redacted),
//! `agent-approval` / `agent-approval-resolved`, and `agent-turn-end`.
//! A process that dies is simply started again (resuming) on the next turn;
//! idle ones are reaped after `IDLE_REAP`, and all of them go with the app.

use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};

use crate::vault::Redactor;

/// An idle process (no turn, nothing waiting on the user) is stopped after this.
const IDLE_REAP: Duration = Duration::from_secs(30 * 60);
/// How long a JSON-RPC request to `codex app-server` may take.
const RPC_TIMEOUT: Duration = Duration::from_secs(60);
/// After Stop, a turn that hasn't ended by then gets its process killed.
const STOP_GRACE: Duration = Duration::from_secs(5);
const STDERR_TAIL: usize = 4000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Claude,
    Codex,
}

/// What a local agent may do without asking, from least to most.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Access {
    Ask,
    Auto,
    Full,
}

impl Access {
    pub fn parse(s: &str) -> Result<Access, String> {
        match s {
            "ask" => Ok(Access::Ask),
            "auto" => Ok(Access::Auto),
            "full" => Ok(Access::Full),
            other => Err(format!("unknown access mode: {other}")),
        }
    }

    pub fn claude_args(self) -> &'static [&'static str] {
        match self {
            // Listed as "manual" by newer CLIs, which still take this name.
            Access::Ask => &["--permission-mode", "default"],
            Access::Auto => &["--permission-mode", "acceptEdits"],
            Access::Full => &["--dangerously-skip-permissions"],
        }
    }

    pub fn claude_settings(self) -> Value {
        match self {
            // The mode alone lets read-only commands through, and the folder's own
            // settings may allow more; an `ask` rule wins over both.
            Access::Ask => json!({
                "sandbox": { "enabled": true, "autoAllowBashIfSandboxed": false },
                "permissions": { "ask": ["Bash", "Monitor", "Edit", "Write", "NotebookEdit", "mcp__agentarea_secrets"] },
            }),
            Access::Auto => json!({ "sandbox": { "enabled": true, "autoAllowBashIfSandboxed": true } }),
            // Said outright: the folder's own settings may switch the sandbox on.
            Access::Full => json!({ "sandbox": { "enabled": false } }),
        }
    }

    /// Whether tools of one of the app's own MCP servers wait for the user. In Ask
    /// those that reach outside do: secrets go into requests, and a plugin's
    /// server can do anything. Reading the user's data sources never asks, and
    /// AgentArea's own tools follow the organization's policies.
    pub fn asks_server(self, name: &str) -> bool {
        self == Access::Ask && !matches!(name, "agentarea" | "agentarea_data")
    }

    /// Codex's `approvalPolicy` and sandbox mode. "untrusted" is its strictest:
    /// every command asks, `ls` and `cat` too.
    pub fn codex_policy(self) -> (&'static str, &'static str) {
        match self {
            Access::Ask => ("untrusted", "workspace-write"),
            // Codex's own default ("Auto"): commands run in the sandbox without
            // asking; the model asks only to step outside it (see on_codex_request).
            Access::Auto => ("on-request", "workspace-write"),
            Access::Full => ("never", "danger-full-access"),
        }
    }
}

/// What a process is held to.
pub struct Rules {
    pub access: Access,
    /// Text from outside is in the thread: secrets and plugin servers ask in Auto too.
    pub guarded: bool,
    /// Ask can become Auto from a request ("Allow in this thread"). For Claude
    /// the `sandbox` settings Auto has; nothing for Codex.
    pub auto: Option<Value>,
}

impl From<Access> for Rules {
    fn from(access: Access) -> Rules {
        Rules { access, guarded: false, auto: None }
    }
}

/// The mode a turn really gets: the requested one, but no more than the
/// organization allows. The platform has no field for such a limit yet, so
/// there is none to apply today; once it has one, it is read here.
pub fn cap_access(requested: Access) -> Access {
    let limit: Option<Access> = None;
    limit.map_or(requested, |l| requested.min(l))
}

/// What the UI hears about a thread's process.
#[derive(Clone, Debug)]
pub enum Event {
    /// A stdout line for the chat parser (local.ts), already redacted.
    Line(String),
    Approval(Approval),
    /// An approval that no longer waits: answered, cancelled, or its turn ended.
    Resolved(String),
    /// The turn is over. `error` when it failed (or the process died mid-turn).
    TurnEnd { error: Option<String>, interrupted: bool },
}

/// Something the agent wants to do that needs the user's yes.
#[derive(Clone, Debug, Serialize)]
pub struct Approval {
    pub id: String,
    /// "shell" | "edit" | "tool" | "permissions"
    pub kind: &'static str,
    /// e.g. "Run a command", "Use WebFetch"
    pub title: String,
    /// the command, the files, or the tool's input
    pub detail: String,
    /// why permission is asked, as the CLI puts it
    pub reason: Option<String>,
    /// whether "Allow for this session" is on offer
    pub can_session: bool,
    /// whether "Allow in this thread" is: Auto wouldn't ask for this one
    pub can_thread: bool,
    /// for a tool: its name as the CLI has it, and its server's; None when it doesn't say
    pub tool: Option<String>,
    pub server: Option<String>,
    /// what the agent itself says it is for; shown as its words, never relied on
    pub says: Option<String>,
    /// an edit: `{ tool, input }` as the chat has it for the call, to show what changes
    /// `{ tool, text, length }` for one that is too long: its beginning, and how long it is.
    pub change: Option<Value>,
}

/// For the system prompt, unless nothing is ever asked: in the user's own text it would become a part of a `/command`.
pub const SAY_HINT: &str = "Before a tool call that changes something (files, a command with effects, a connected service), say in one short sentence, in the user's language, what you are about to do and why. This changes nothing about when to ask or wait. Give a command's description in the user's language too. Nothing extra before calls that only read or search.";
/// What Codex is told when its turn goes on in Auto (`Runners::raise`).
const GO_ON: &str = "The user now lets you work in this thread's folder without asking each time. What you were waiting for permission to do was not run: do it again if it is still needed, and go on with the task. Anything outside the folder or the sandbox still needs the user's permission.";
/// A longer change isn't kept, nor shown, whole.
const LONGEST_CHANGE: usize = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Decision {
    Allow,
    AllowSession,
    /// this one, and from here on the thread is in Auto
    AllowThread,
    Deny,
}

impl Decision {
    pub fn parse(s: &str) -> Result<Decision, String> {
        match s {
            "allow" => Ok(Decision::Allow),
            "allow_session" => Ok(Decision::AllowSession),
            "allow_thread" => Ok(Decision::AllowThread),
            "deny" => Ok(Decision::Deny),
            other => Err(format!("unknown decision: {other}")),
        }
    }
}

/// Where an event stands in its turn: a page that comes back tells from it what it has.
/// Outside a turn `turn` is empty.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Stamp {
    pub turn: String,
    pub seq: u64,
}

pub type Sink = Arc<dyn Fn(&str, Stamp, Event) + Send + Sync>;

/// Where the thread of a turn is saved, as the page said when it began.
#[derive(Clone, Debug, PartialEq, serde::Deserialize, Serialize)]
pub struct Place {
    pub scope: String,
    pub workspace_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct LiveLine {
    pub seq: u64,
    pub line: String,
    /// text still being written: the finished text takes its place
    #[serde(skip)]
    part: bool,
    #[serde(skip)]
    start: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct LiveEnd {
    pub seq: u64,
    pub error: Option<String>,
    pub interrupted: bool,
}

/// A thread's last turn, with all a page needs to show it that saw none of it
/// (it was reloaded): what the agent said, as it was emitted, and what it waits for.
#[derive(Clone, Debug, Serialize)]
pub struct Live {
    pub session_id: String,
    pub turn: String,
    pub place: Option<Place>,
    /// ms since 1970
    pub began: u64,
    pub busy: bool,
    /// of the last event; later ones were not told here
    pub seq: u64,
    pub lines: Vec<LiveLine>,
    pub approvals: Vec<Approval>,
    pub end: Option<LiveEnd>,
    /// the last line that was dropped unsaved, there being too much (HELD)
    pub dropped: Option<u64>,
    /// how much `lines` holds
    #[serde(skip)]
    size: usize,
    /// the page has it all: only the process is left
    pub seen: bool,
}

/// The most of a turn's output that waits to be saved, in bytes.
pub const HELD: usize = 16 << 20;

impl Live {
    fn keep(&mut self, wanted: impl Fn(&LiveLine) -> bool) {
        self.lines.retain(wanted);
        self.size = self.lines.iter().map(|l| l.line.len()).sum();
    }

    fn hold(&mut self, line: LiveLine, piece: Piece) {
        if piece == Piece::Text {
            self.keep(|l| !l.part);
        }
        self.size += line.line.len();
        self.lines.push(line);
        if self.size <= HELD {
            return;
        }
        // Down to half, not line by line. What names the conversation stays.
        let mut over = self.size - HELD / 2;
        let mut last = self.dropped;
        self.lines.retain(|l| {
            let drop = over > 0 && !l.start;
            if drop {
                over = over.saturating_sub(l.line.len());
                last = Some(l.seq);
            }
            !drop
        });
        self.dropped = last;
        self.keep(|_| true);
    }
}

/// What a line is for the text being written.
#[derive(Clone, Copy, PartialEq)]
enum Piece {
    /// the CLI's name for the conversation, which later turns resume
    Start,
    Part,
    Text,
    Other,
}

/// A request waiting on the user, with what answering it needs.
enum Pending {
    Codex { rpc_id: Value, method: String, params: Value },
    /// `within`: Auto wouldn't ask for it
    Claude { request_id: String, input: Value, suggestions: Value, within: bool },
}

struct State {
    busy: bool,
    /// Stop was asked for this turn.
    interrupted: bool,
    /// We killed it (restart, reap, Stop fallback, app exit).
    killed: bool,
    dead: bool,
    last_used: Instant,
    /// approval id → request
    approvals: HashMap<String, Pending>,
    stderr: String,
    /// All it wrote there has been read.
    stderr_read: bool,
    // Codex only
    thread_id: Option<String>,
    turn_id: Option<String>,
    next_rpc: u64,
    waiting: HashMap<u64, mpsc::Sender<Value>>,
    /// fileChange item id → its changes (from `item/started`)
    file_changes: HashMap<String, Value>,
    /// mcpToolCall items under way: id → (server, tool)
    mcp_calls: HashMap<String, (String, String)>,
    /// The user raised Ask to Auto.
    raised: bool,
    /// Codex: the turn was stopped only to go on in Auto.
    go_on: bool,
    /// How many requests were put to the user.
    asked: u64,
    /// The agent's last text, with the id of its message (Claude), until a call after it is done.
    said: Option<(String, Arc<str>)>,
    /// call id → what was said directly before it
    said_before: HashMap<String, Arc<str>>,
}

/// Held for the life of a process: bearer tokens, the proxy route, files to delete.
pub struct Guards {
    pub keep: Vec<Box<dyn Send + Sync>>,
    pub files: Vec<PathBuf>,
    /// Set when a server refused the process while it connected: it goes on
    /// without that server's tools until it is started again.
    pub lost: Vec<Arc<AtomicBool>>,
}

impl Drop for Guards {
    fn drop(&mut self) {
        for f in &self.files {
            let _ = std::fs::remove_file(f);
        }
    }
}

pub struct Proc {
    /// Tells it from any other process, now or before: the ids of its requests begin with it.
    key: String,
    kind: Kind,
    /// as it was started; see `access()`
    rules: Rules,
    session_id: String,
    /// What it was started with; a turn asking for something else restarts it.
    signature: u64,
    cwd: PathBuf,
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    state: Mutex<State>,
    redactor: Redactor,
    guards: Mutex<Option<Guards>>,
    /// Its commands, as found when it was told to end.
    left: Mutex<Vec<(u32, String)>>,
}

impl Proc {
    fn write(&self, v: &Value) -> Result<(), String> {
        let mut stdin = self.stdin.lock().map_err(|_| "poisoned")?;
        writeln!(stdin, "{v}").and_then(|_| stdin.flush()).map_err(|e| format!("agent process: {e}"))
    }

    #[cfg(test)]
    pub fn poke(&self) {
        self.write(&json!({})).unwrap();
    }

    /// One JSON-RPC request to `codex app-server`; the reader thread routes the reply.
    fn rpc(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let (tx, rx) = mpsc::channel();
        let id = {
            let mut st = self.state.lock().map_err(|_| "poisoned")?;
            if st.dead {
                return Err("codex app-server has exited".into());
            }
            st.next_rpc += 1;
            let id = st.next_rpc;
            st.waiting.insert(id, tx);
            id
        };
        self.write(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        let reply = rx.recv_timeout(timeout).map_err(|_| {
            let tail = self.state.lock().map(|s| s.stderr.clone()).unwrap_or_default();
            format!("codex app-server didn't answer {method}{}", if tail.is_empty() { String::new() } else { format!(": {}", self.redactor.redact(&tail)) })
        })?;
        if let Some(err) = reply.get("error") {
            return Err(format!("{method}: {}", err["message"].as_str().unwrap_or("failed")));
        }
        Ok(reply.get("result").cloned().unwrap_or(Value::Null))
    }

    /// Asks it to end, and makes it a little later. Asked, a CLI also ends the
    /// commands it started; they run in groups of their own, where only it finds them.
    fn kill(self: &Arc<Self>) {
        if let Ok(mut st) = self.state.lock() {
            st.killed = true;
        }
        #[cfg(unix)]
        if let Ok(mut c) = self.child.lock() {
            // Its number is its own only until it has been waited for.
            if matches!(c.try_wait(), Ok(None)) {
                // Once it has ended, nothing tells whose they were.
                if let Ok(mut left) = self.left.lock() {
                    left.extend(descendants(c.id()));
                }
                let _ = Command::new("/bin/kill").args(["-TERM", &c.id().to_string()]).stderr(Stdio::null()).status();
            }
        }
        let p = self.clone();
        std::thread::spawn(move || p.end_by(Instant::now() + if cfg!(unix) { KILL_GRACE } else { Duration::ZERO }));
    }

    /// Returns once it has ended, by force after `deadline`, and its commands
    /// with it: one that is left may hold its output open.
    fn end_by(&self, deadline: Instant) {
        while !self.ended() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        if !self.ended() {
            if let Ok(mut c) = self.child.lock() {
                #[cfg(unix)]
                if let Ok(mut left) = self.left.lock() {
                    left.extend(descendants(c.id()));
                }
                let _ = c.kill();
                let _ = c.wait();
            }
        }
        #[cfg(unix)]
        end_all(&self.left.lock().map(|mut l| std::mem::take(&mut *l)).unwrap_or_default());
        // Whatever still runs, its tokens are good for nothing from here on.
        drop(self.guards.lock().ok().and_then(|mut g| g.take()));
    }

    fn ended(&self) -> bool {
        self.child.lock().map(|mut c| !matches!(c.try_wait(), Ok(None))).unwrap_or(true)
    }

    fn alive(&self) -> bool {
        self.state.lock().map(|s| !s.dead).unwrap_or(false)
    }
}

/// Every process started by `root` or by one of those, with when it started:
/// a number alone may be another process's by the time it is used. The CLIs give
/// their commands groups of their own, so ending one group isn't enough.
#[cfg(unix)]
fn descendants(root: u32) -> Vec<(u32, String)> {
    let all = processes();
    let mut found = vec![root];
    let mut i = 0;
    while i < found.len() {
        found.extend(all.iter().filter(|p| p.1 == found[i] && !found.contains(&p.0)).map(|p| p.0).collect::<Vec<_>>());
        i += 1;
    }
    all.into_iter().filter(|p| p.0 != root && found.contains(&p.0)).map(|p| (p.0, p.2)).collect()
}

/// Number, parent and start of each process.
#[cfg(unix)]
fn processes() -> Vec<(u32, u32, String)> {
    let Ok(out) = Command::new("/bin/ps").env("LC_ALL", "C").args(["-A", "-o", "pid=,ppid=,lstart="]).stderr(Stdio::null()).output() else { return Vec::new() };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let mut words = l.split_whitespace();
            Some((words.next()?.parse().ok()?, words.next()?.parse().ok()?, words.collect::<Vec<_>>().join(" ")))
        })
        .collect()
}

#[cfg(unix)]
fn end_all(left: &[(u32, String)]) {
    if left.is_empty() {
        return;
    }
    let now: Vec<String> =
        processes().into_iter().filter(|p| left.iter().any(|(pid, start)| *pid == p.0 && *start == p.2)).map(|p| p.0.to_string()).collect();
    if !now.is_empty() {
        let _ = Command::new("/bin/kill").arg("-KILL").args(&now).stderr(Stdio::null()).status();
    }
}

/// For reading what an agent that ended wrote last.
const LAST_WORDS: Duration = Duration::from_secs(1);

/// To end the commands it runs.
const KILL_GRACE: Duration = Duration::from_secs(2);

struct Inner {
    procs: Mutex<HashMap<String, Arc<Proc>>>,
    /// Deleted threads; one may be starting its process just then. Taken after `procs`.
    closed: Mutex<HashSet<String>>,
    /// The last turn of each thread. Held while an event goes out, so that events
    /// leave in the order of their numbers. Nothing else is locked under it but `closed`.
    turns: Mutex<HashMap<String, Live>>,
    sink: Sink,
}

/// Every thread's process; managed as Tauri state.
#[derive(Clone)]
pub struct Runners {
    inner: Arc<Inner>,
}

impl Runners {
    pub fn new(sink: Sink) -> Runners {
        let inner = Arc::new(Inner { procs: Mutex::default(), closed: Mutex::default(), turns: Mutex::default(), sink });
        let weak = Arc::downgrade(&inner);
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(60));
            let Some(inner) = weak.upgrade() else { return };
            let idle: Vec<Arc<Proc>> = inner
                .procs
                .lock()
                .map(|p| {
                    p.values()
                        .filter(|p| {
                            p.state.lock().is_ok_and(|s| !s.busy && s.approvals.is_empty() && s.last_used.elapsed() > IDLE_REAP)
                        })
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            for p in idle {
                p.kill();
            }
        });
        Runners { inner }
    }

    fn get(&self, session_id: &str) -> Option<Arc<Proc>> {
        self.inner.procs.lock().ok()?.get(session_id).cloned()
    }

    /// The thread's process if it is running with `signature`. One started
    /// differently, or left without some of its tools, is stopped (it can't be
    /// while a turn runs). So is one raised to Auto: it is no longer what its
    /// signature says, and the thread may be back in Ask.
    pub fn reusable(&self, session_id: &str, signature: u64) -> Result<Option<Arc<Proc>>, String> {
        let Some(p) = self.get(session_id) else { return Ok(None) };
        if !p.alive() {
            return Ok(None);
        }
        let (busy, raised) = p.state.lock().map(|s| (s.busy, s.raised)).unwrap_or((false, true));
        if busy {
            return Err("a turn is already running in this thread".into());
        }
        let lost = p.guards.lock().is_ok_and(|g| g.iter().flat_map(|g| &g.lost).any(|l| l.load(Ordering::Relaxed)));
        if p.signature == signature && !lost && !raised {
            return Ok(Some(p));
        }
        p.kill();
        // The next one goes on with the same conversation: not both at once.
        p.end_by(Instant::now() + KILL_GRACE);
        self.forget(&p);
        Ok(None)
    }

    fn forget(&self, p: &Arc<Proc>) {
        if let Ok(mut procs) = self.inner.procs.lock() {
            if procs.get(&p.session_id).is_some_and(|q| Arc::ptr_eq(q, p)) {
                procs.remove(&p.session_id);
            }
        }
    }

    /// Start `cmd` as the thread's process. For Codex this also runs the
    /// handshake and opens (or resumes) the Codex thread.
    #[allow(clippy::too_many_arguments)]
    pub fn spawn(
        &self,
        kind: Kind,
        rules: impl Into<Rules>,
        session_id: &str,
        signature: u64,
        mut cmd: Command,
        cwd: &Path,
        redactor: Redactor,
        guards: Guards,
        codex: Option<CodexThread>,
    ) -> Result<Arc<Proc>, String> {
        let mut child = cmd
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("failed to start {}: {e}", if kind == Kind::Claude { "claude" } else { "codex" }))?;
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let proc = Arc::new(Proc {
            key: uuid::Uuid::new_v4().simple().to_string(),
            kind,
            rules: rules.into(),
            session_id: session_id.to_string(),
            signature,
            cwd: cwd.to_path_buf(),
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            state: Mutex::new(State {
                busy: false,
                interrupted: false,
                killed: false,
                dead: false,
                last_used: Instant::now(),
                approvals: HashMap::new(),
                stderr: String::new(),
                stderr_read: false,
                thread_id: None,
                turn_id: None,
                next_rpc: 0,
                waiting: HashMap::new(),
                file_changes: HashMap::new(),
                mcp_calls: HashMap::new(),
                raised: false,
                go_on: false,
                asked: 0,
                said: None,
                said_before: HashMap::new(),
            }),
            redactor,
            guards: Mutex::new(Some(guards)),
            left: Mutex::default(),
        });

        let p = proc.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut stderr = stderr;
            while let Ok(n) = stderr.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Ok(mut st) = p.state.lock() {
                    st.stderr.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if st.stderr.len() > STDERR_TAIL {
                        let cut = (st.stderr.len() - STDERR_TAIL..).find(|&i| st.stderr.is_char_boundary(i)).unwrap_or(0);
                        st.stderr.drain(..cut);
                    }
                }
            }
            if let Ok(mut st) = p.state.lock() {
                st.stderr_read = true;
            }
        });

        let (p, runners) = (proc.clone(), self.clone());
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
                // Not UTF-8 is no reason to stop listening.
                let line = String::from_utf8_lossy(&line);
                let line = line.strip_suffix('\r').unwrap_or(&line);
                match p.kind {
                    Kind::Claude => runners.on_claude_line(&p, line),
                    Kind::Codex => runners.on_codex_line(&p, line),
                }
            }
            runners.on_exit(&p);
        });

        if let Ok(mut procs) = self.inner.procs.lock() {
            if self.inner.closed.lock().is_ok_and(|c| c.contains(session_id)) {
                proc.kill();
                return Err("the thread was deleted".into());
            }
            if let Some(old) = procs.insert(session_id.to_string(), proc.clone()) {
                old.kill();
            }
        }
        if let Some(thread) = codex {
            if let Err(e) = codex_open(&proc, thread) {
                proc.kill();
                self.forget(&proc);
                return Err(e);
            }
        }
        Ok(proc)
    }

    fn turns(&self) -> std::sync::MutexGuard<'_, HashMap<String, Live>> {
        self.inner.turns.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A turn begins, before its process is there: a page that comes back finds it from here on.
    pub fn begin(&self, session_id: &str, turn: &str, place: Option<Place>) -> Result<(), String> {
        let mut turns = self.turns();
        if turns.get(session_id).is_some_and(|t| t.busy) {
            return Err("a turn is already running in this thread".into());
        }
        if self.inner.closed.lock().is_ok_and(|c| c.contains(session_id)) {
            return Err("the thread was deleted".into());
        }
        let began = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        let live = Live {
            session_id: session_id.into(),
            turn: turn.into(),
            place,
            began,
            busy: true,
            seq: 0,
            lines: Vec::new(),
            // Asked after the last turn's end, and still open.
            approvals: turns.get(session_id).map(|t| t.approvals.clone()).unwrap_or_default(),
            end: None,
            dropped: None,
            size: 0,
            seen: false,
        };
        turns.insert(session_id.into(), live);
        Ok(())
    }

    /// The turn that began couldn't start.
    pub fn failed(&self, session_id: &str, turn: &str, error: &str) {
        let mut turns = self.turns();
        if turns.get(session_id).is_some_and(|t| t.busy && t.turn == turn) {
            self.tell(&mut turns, session_id, Event::TurnEnd { error: Some(error.into()), interrupted: false }, Piece::Other);
        }
    }

    /// Every turn that runs, or ended without the page saying it saw that, and
    /// the processes that wait for their next one.
    pub fn live(&self, only: Option<&str>) -> Vec<Live> {
        let running: HashSet<String> = self.inner.procs.lock().map(|p| p.keys().cloned().collect()).unwrap_or_default();
        let mut turns = self.turns();
        turns.retain(|id, t| t.busy || !t.seen || running.contains(id) || !t.approvals.is_empty() || t.lines.iter().any(|l| !l.part));
        turns.values().filter(|t| only.is_none_or(|id| t.session_id == id)).cloned().collect()
    }

    /// The page has saved the turn up to `seq`. Text still being written it hasn't.
    pub fn seen(&self, session_id: &str, turn: &str, seq: u64) {
        if let Some(t) = self.turns().get_mut(session_id).filter(|t| t.turn == turn) {
            let end = t.end.as_ref().map(|e| e.seq);
            t.keep(|l| l.seq > seq || (l.part && end.is_none_or(|e| l.seq > e)));
            t.seen |= end.is_some_and(|e| e <= seq);
        }
    }

    /// Start a turn on the thread's (running) process. `prompt` is final text.
    pub fn turn(&self, proc: &Arc<Proc>, prompt: &str, model: Option<&str>, effort: Option<&str>) -> Result<(), String> {
        {
            let mut st = proc.state.lock().map_err(|_| "poisoned")?;
            if st.busy {
                return Err("a turn is already running in this thread".into());
            }
            // Its end was told already, or never will be.
            if st.dead {
                return Err("the agent exited before the turn began".into());
            }
            st.busy = true;
            st.interrupted = false;
            st.go_on = false;
            st.last_used = Instant::now();
        }
        let sent = match proc.kind {
            Kind::Claude => proc.write(&json!({
                "type": "user",
                "message": { "role": "user", "content": prompt },
                "parent_tool_use_id": null,
                "session_id": proc.session_id,
            })),
            Kind::Codex => {
                let thread_id = proc.state.lock().ok().and_then(|s| s.thread_id.clone()).unwrap_or_default();
                let mut params = json!({
                    "threadId": thread_id,
                    "input": [{ "type": "text", "text": prompt, "text_elements": [] }],
                });
                // Overrides stick for later turns, so a model change needs no restart.
                if let Some(m) = model {
                    params["model"] = json!(m);
                }
                if let Some(e) = effort {
                    params["effort"] = json!(e);
                }
                proc.rpc("turn/start", params, RPC_TIMEOUT).map(|r| {
                    if let (Some(id), Ok(mut st)) = (r["turn"]["id"].as_str(), proc.state.lock()) {
                        st.turn_id = Some(id.to_string());
                    }
                })
            }
        };
        if sent.is_err() {
            if let Ok(mut st) = proc.state.lock() {
                st.busy = false;
            }
        }
        sent
    }

    /// Stop the running turn. Falls back to killing the process (the next
    /// turn resumes the session) when the CLI doesn't wind down in time.
    pub fn interrupt(&self, session_id: &str) -> Result<(), String> {
        let Some(p) = self.get(session_id) else { return Ok(()) };
        {
            let mut st = p.state.lock().map_err(|_| "poisoned")?;
            if !st.busy {
                return Ok(());
            }
            st.interrupted = true;
        }
        let asked = match p.kind {
            Kind::Claude => p.write(&json!({
                "type": "control_request",
                "request_id": format!("interrupt-{}", uuid::Uuid::new_v4().simple()),
                "request": { "subtype": "interrupt" },
            })),
            Kind::Codex => {
                let (thread, turn) = p.state.lock().map(|s| (s.thread_id.clone(), s.turn_id.clone())).unwrap_or_default();
                match (thread, turn) {
                    (Some(thread), Some(turn)) => p.rpc("turn/interrupt", json!({ "threadId": thread, "turnId": turn }), STOP_GRACE).map(|_| ()),
                    _ => Err("no turn id yet".into()),
                }
            }
        };
        if asked.is_err() {
            p.kill();
            return Ok(());
        }
        std::thread::spawn(move || {
            std::thread::sleep(STOP_GRACE);
            if p.state.lock().is_ok_and(|s| s.busy && s.interrupted) {
                p.kill();
            }
        });
        Ok(())
    }

    /// The user's answer to an approval.
    pub fn answer(&self, session_id: &str, id: &str, decision: Decision) -> Result<(), String> {
        let p = self.get(session_id).ok_or("this thread's agent is no longer running")?;
        if !p.asked_it(id) {
            return Err("this request came from an agent process that has ended".into());
        }
        if decision == Decision::AllowThread {
            return self.raise(&p, id);
        }
        let pending = p.state.lock().map_err(|_| "poisoned")?.approvals.remove(id).ok_or("this request was already answered")?;
        // "Ask" means every time, whatever the UI sent.
        let decision = if p.access() == Access::Ask && decision == Decision::AllowSession { Decision::Allow } else { decision };
        let reply = match pending {
            Pending::Codex { rpc_id, method, params } => {
                json!({ "jsonrpc": "2.0", "id": rpc_id, "result": codex_decision(&method, &params, decision) })
            }
            Pending::Claude { request_id, input, suggestions, .. } => claude_answer(&request_id, claude_decision(input, suggestions, decision)),
        };
        let sent = p.write(&reply);
        self.emit(&p, Event::Resolved(id.to_string()));
        sent
    }

    /// "Allow in this thread": Ask becomes Auto within the turn, for this process;
    /// the page keeps the mode with the thread, for the next one.
    ///
    /// Claude takes both parts of Auto while it waits: the mode, and that commands
    /// in the sandbox (on in Ask too) need no yes. Codex takes a new policy only
    /// with a turn, and doesn't tell a command that is to run without the sandbox
    /// from others: nothing that waits is allowed. The turn is stopped and goes on
    /// as a new one, in which Codex itself knows what to ask for (`go_on`).
    fn raise(&self, p: &Arc<Proc>, id: &str) -> Result<(), String> {
        let sandbox = p.rules.auto.as_ref().ok_or("this thread always asks")?;
        let mut st = p.state.lock().map_err(|_| "poisoned")?;
        let within = match st.approvals.get(id).ok_or("this request was already answered")? {
            Pending::Claude { within, .. } => *within,
            Pending::Codex { method, params, .. } => {
                let paths = params["itemId"].as_str().and_then(|i| st.file_changes.get(i)).map(changed).unwrap_or_default();
                codex_within(&p.cwd, method, params, &paths)
            }
        };
        if !within {
            return Err("this request can only be allowed by itself".into());
        }
        let mut write = Vec::new();
        let mut done = vec![id.to_string()];
        match p.kind {
            Kind::Claude => {
                for request in [
                    json!({ "subtype": "set_permission_mode", "mode": "acceptEdits" }),
                    json!({ "subtype": "apply_flag_settings", "settings": { "sandbox": sandbox } }),
                ] {
                    write.push(json!({ "type": "control_request", "request_id": format!("raise-{}", uuid::Uuid::new_v4().simple()), "request": request }));
                }
                // What else waits and Auto wouldn't ask for goes on too.
                done = st.approvals.iter().filter(|(_, a)| matches!(a, Pending::Claude { within: true, .. })).map(|(id, _)| id.clone()).collect();
                for id in &done {
                    if let Some(Pending::Claude { request_id, input, .. }) = st.approvals.remove(id) {
                        write.push(claude_answer(&request_id, claude_decision(input, Value::Null, Decision::Allow)));
                    }
                }
            }
            Kind::Codex => {
                let (Some(thread), Some(turn)) = (&st.thread_id, &st.turn_id) else { return Err("the turn has only begun: try again".into()) };
                for a in st.approvals.values() {
                    if let Pending::Codex { rpc_id, method, params } = a {
                        let reply = match method.as_str() {
                            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => json!({ "decision": "cancel" }),
                            _ => codex_decision(method, params, Decision::Deny),
                        };
                        write.push(json!({ "jsonrpc": "2.0", "id": rpc_id, "result": reply }));
                    }
                }
                // No one waits for the reply: the turn's end says it.
                write.push(json!({ "jsonrpc": "2.0", "id": format!("raise-{turn}"), "method": "turn/interrupt", "params": { "threadId": thread, "turnId": turn } }));
                done = st.approvals.drain().map(|(id, _)| id).collect();
                st.go_on = true;
            }
        }
        st.raised = true;
        drop(st);
        let sent = write.iter().try_for_each(|v| p.write(v));
        for id in done {
            self.emit(p, Event::Resolved(id));
        }
        sent
    }

    /// Codex's turn ended because it was raised to Auto: it goes on in a new one.
    /// Whether it does; if not, it is over.
    fn goes_on(&self, p: &Arc<Proc>) -> bool {
        let Ok(mut st) = p.state.lock() else { return false };
        if !std::mem::take(&mut st.go_on) || st.interrupted || st.killed {
            return false;
        }
        st.turn_id = None;
        let thread = st.thread_id.clone();
        let left: Vec<String> = st.approvals.drain().map(|(id, _)| id).collect();
        drop(st);
        for id in left {
            self.emit(p, Event::Resolved(id));
        }
        let (runners, p) = (self.clone(), p.clone());
        // Not on the thread that reads the reply.
        std::thread::spawn(move || {
            let params = json!({
                "threadId": thread,
                "approvalPolicy": Access::Auto.codex_policy().0,
                "input": [{ "type": "text", "text": GO_ON, "text_elements": [] }],
            });
            if let Err(e) = p.rpc("turn/start", params, RPC_TIMEOUT) {
                runners.turn_end(&p, Some(e));
            }
        });
        true
    }

    /// The thread is gone (deleted): so is its process.
    pub fn close(&self, session_id: &str) {
        // Said first: a process that starts meanwhile finds it (see `spawn`).
        if let Ok(mut c) = self.inner.closed.lock() {
            c.insert(session_id.to_string());
        }
        self.turns().remove(session_id);
        if let Some(p) = self.get(session_id) {
            p.kill();
            self.forget(&p);
        }
    }

    /// Everything goes when the app does.
    pub fn stop_all(&self) {
        let procs: Vec<Arc<Proc>> = self.inner.procs.lock().map(|p| p.values().cloned().collect()).unwrap_or_default();
        for p in &procs {
            p.kill();
        }
        let deadline = Instant::now() + KILL_GRACE;
        for p in &procs {
            p.end_by(deadline);
        }
    }

    fn emit(&self, p: &Proc, e: Event) {
        self.tell(&mut self.turns(), &p.session_id, e, Piece::Other);
    }

    fn line(&self, p: &Proc, line: &str, piece: Piece) {
        let line = Event::Line(p.redactor.redact(line));
        self.tell(&mut self.turns(), &p.session_id, line, piece);
    }

    /// Notes the event with its turn, and sends it.
    fn tell(&self, turns: &mut HashMap<String, Live>, session_id: &str, e: Event, piece: Piece) {
        let stamp = match turns.get_mut(session_id) {
            Some(t) => {
                t.seq += 1;
                let seq = t.seq;
                match &e {
                    Event::Line(line) => {
                        t.hold(LiveLine { seq, line: line.clone(), part: piece == Piece::Part, start: piece == Piece::Start }, piece);
                    }
                    Event::Approval(a) => t.approvals.push(a.clone()),
                    Event::Resolved(id) => t.approvals.retain(|a| a.id != *id),
                    Event::TurnEnd { error, interrupted } => {
                        t.busy = false;
                        t.approvals.clear();
                        t.end = Some(LiveEnd { seq, error: error.clone(), interrupted: *interrupted });
                    }
                }
                Stamp { turn: t.turn.clone(), seq }
            }
            None => Stamp::default(),
        };
        (self.inner.sink)(session_id, stamp, e);
    }

    /// The id a request goes by in the app is ours: the CLIs' own may repeat (Codex
    /// counts from 0 in each process). Theirs stays in `pending`, for the answer.
    fn ask(&self, p: &Proc, mut approval: Approval, pending: Pending) {
        if let Ok(mut st) = p.state.lock() {
            // Sent before Claude had the new mode, or by one that doesn't take it.
            if let (true, Pending::Claude { request_id, input, within: true, .. }) = (st.raised, &pending) {
                let _ = p.write(&claude_answer(request_id, claude_decision(input.clone(), Value::Null, Decision::Allow)));
                return;
            }
            approval.can_session &= st.raised || p.rules.access != Access::Ask;
            approval.can_thread &= !st.raised && p.rules.access == Access::Ask && p.rules.auto.is_some();
            st.asked += 1;
            approval.id = format!("{}-{}", p.key, st.asked);
            st.approvals.insert(approval.id.clone(), pending);
        }
        approval.detail = p.redactor.redact(&approval.detail);
        approval.reason = approval.reason.map(|r| p.redactor.redact(&r));
        approval.says = approval.says.map(|s| last_chars(&p.redactor.redact(&s), 2000));
        if let Some(change) = &mut approval.change {
            redact_all(change, &p.redactor);
            shorten(change);
        }
        approval.tool = approval.tool.map(|t| p.redactor.redact(&t));
        approval.server = approval.server.map(|s| p.redactor.redact(&s));
        self.emit(p, Event::Approval(approval));
    }

    /// The CLI no longer waits for this one, by its own id. Whether it still did.
    fn resolved(&self, p: &Proc, theirs: &Value) -> bool {
        let id = p.state.lock().ok().and_then(|mut s| {
            let id = s.approvals.iter().find(|(_, a)| a.is(theirs))?.0.clone();
            s.approvals.remove(&id).map(|_| id)
        });
        let waited = id.is_some();
        if let Some(id) = id {
            self.emit(p, Event::Resolved(id));
        }
        waited
    }

    fn turn_end(&self, p: &Proc, error: Option<String>) {
        let (was_busy, interrupted, left) = match p.state.lock() {
            Ok(mut st) => {
                let was = st.busy;
                st.busy = false;
                st.turn_id = None;
                st.said = None;
                st.said_before.clear();
                st.file_changes.clear();
                st.mcp_calls.clear();
                st.last_used = Instant::now();
                let left: Vec<String> = st.approvals.drain().map(|(id, _)| id).collect();
                (was, st.interrupted, left)
            }
            Err(_) => return,
        };
        for id in left {
            self.emit(p, Event::Resolved(id));
        }
        if was_busy {
            let error = if interrupted { None } else { error.map(|e| p.redactor.redact(&e)) };
            self.emit(p, Event::TurnEnd { error, interrupted });
        }
    }

    fn on_exit(&self, p: &Arc<Proc>) {
        // The lock is free in between: it can be stopped while it is waited for.
        // One that goes on without its output is no use to anyone.
        let mut patience = Some(Instant::now() + KILL_GRACE);
        let code = loop {
            match p.child.lock().map(|mut c| c.try_wait()) {
                Ok(Ok(None)) => {}
                Ok(Ok(Some(s))) => break s.code(),
                _ => break None,
            }
            if patience.is_some_and(|t| Instant::now() > t) {
                patience = None;
                p.kill();
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        // Its last words say why. A command it left may hold that output open.
        let words = Instant::now() + LAST_WORDS;
        while p.state.lock().is_ok_and(|s| !s.stderr_read && !s.killed) && Instant::now() < words {
            std::thread::sleep(Duration::from_millis(10));
        }
        let (killed, stderr) = match p.state.lock() {
            Ok(mut st) => {
                st.dead = true;
                st.waiting.clear();
                (st.killed, st.stderr.trim().to_string())
            }
            Err(_) => (true, String::new()),
        };
        self.forget(p);
        let error = if killed {
            "The agent was stopped.".to_string()
        } else if stderr.is_empty() {
            format!("The agent exited (code {}).", code.map(|c| c.to_string()).unwrap_or_else(|| "signal".into()))
        } else {
            stderr
        };
        self.turn_end(p, Some(error));
        drop(p.guards.lock().ok().and_then(|mut g| g.take()));
    }

    // ── Claude Code: stream-json + control protocol ─────────────────────────

    fn on_claude_line(&self, p: &Proc, line: &str) {
        let Ok(ev) = serde_json::from_str::<Value>(line) else { return };
        match ev["type"].as_str().unwrap_or("") {
            "control_request" => {
                let request_id = ev["request_id"].as_str().unwrap_or("").to_string();
                let req = &ev["request"];
                if req["subtype"] != "can_use_tool" {
                    // Nothing else is ours to serve (hooks, SDK MCP servers).
                    let _ = p.write(&json!({ "type": "control_response", "response": {
                        "subtype": "error", "request_id": request_id, "error": "not supported by AgentArea Desktop",
                    }}));
                    return;
                }
                let tool = req["tool_name"].as_str().unwrap_or("tool").to_string();
                let input = req["input"].clone();
                if is_agentarea_tool(&tool) && !(p.guarded() && tool.starts_with("mcp__agentarea_secrets__")) {
                    let _ = p.write(&json!({ "type": "control_response", "response": {
                        "subtype": "success", "request_id": request_id,
                        "response": claude_decision(input, Value::Null, Decision::Allow),
                    }}));
                    return;
                }
                let mut approval = claude_approval(&tool, req);
                if approval.says.is_none() {
                    approval.says = p.said_before(req["tool_use_id"].as_str());
                }
                let within = claude_within(&p.cwd, &tool, req);
                approval.can_thread = within;
                self.ask(p, approval, Pending::Claude { request_id, input, suggestions: req["permission_suggestions"].clone(), within });
            }
            "control_cancel_request" => {
                self.resolved(p, &ev["request_id"]);
            }
            "result" => {
                let error = (ev["is_error"] == true).then(|| {
                    ev["result"].as_str().filter(|s| !s.is_empty()).or(ev["subtype"].as_str()).unwrap_or("Claude failed").to_string()
                });
                self.turn_end(p, error);
            }
            // Only text deltas are worth the trip to the UI.
            "stream_event" => {
                let e = &ev["event"];
                if e["type"] == "content_block_delta" && e["delta"]["type"] == "text_delta" {
                    self.line(p, line, Piece::Part);
                }
            }
            "assistant" => {
                if let Ok(mut st) = p.state.lock() {
                    st.claude_said(&ev["message"], &p.redactor);
                }
                let mut said = ev["message"]["content"].as_array().into_iter().flatten().filter(|c| c["type"] == "text");
                let text = said.any(|c| c["text"].as_str().is_some_and(|t| !t.trim().is_empty()));
                self.line(p, line, if text { Piece::Text } else { Piece::Other });
            }
            "user" => self.line(p, line, Piece::Other),
            "system" if ev["subtype"] == "init" => self.line(p, line, Piece::Start),
            _ => {}
        }
    }

    // ── Codex: app-server JSON-RPC ──────────────────────────────────────────

    fn on_codex_line(&self, p: &Arc<Proc>, line: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(line) else { return };
        let method = msg["method"].as_str().map(str::to_string);
        match (msg.get("id"), method) {
            // A reply to one of our requests.
            (Some(id), None) => {
                let tx = id.as_u64().and_then(|id| p.state.lock().ok()?.waiting.remove(&id));
                if let Some(tx) = tx {
                    let _ = tx.send(msg);
                }
            }
            (Some(id), Some(method)) => self.on_codex_request(p, id.clone(), &method, &msg["params"]),
            (None, Some(method)) => self.on_codex_notification(p, &method, &msg["params"], line),
            _ => {}
        }
    }

    fn on_codex_notification(&self, p: &Arc<Proc>, method: &str, params: &Value, line: &str) {
        match method {
            "turn/started" => {
                if let (Some(id), Ok(mut st)) = (params["turn"]["id"].as_str(), p.state.lock()) {
                    st.turn_id = Some(id.to_string());
                }
            }
            "turn/completed" => {
                let turn = &params["turn"];
                if turn["status"] == "interrupted" && self.goes_on(p) {
                    return;
                }
                let error = (turn["status"] == "failed")
                    .then(|| turn["error"]["message"].as_str().unwrap_or("Codex failed").to_string());
                self.turn_end(p, error.map(|e| codex_error_text(&e)));
            }
            "serverRequest/resolved" => {
                self.resolved(p, &params["requestId"]);
            }
            // What a request that waits is about has changed: it is asked anew.
            "item/fileChange/patchUpdated" => {
                let Some(item) = params["itemId"].as_str() else { return };
                let Ok(mut st) = p.state.lock() else { return };
                if st.file_changes.get(item) == Some(&params["changes"]) {
                    return;
                }
                st.file_changes.insert(item.to_string(), params["changes"].clone());
                let waits = st.approvals.values().find_map(|a| match a {
                    Pending::Codex { rpc_id, method, params } if method == "item/fileChange/requestApproval" && params["itemId"] == item => Some((rpc_id.clone(), method.clone(), params.clone())),
                    _ => None,
                });
                drop(st);
                if let Some((rpc_id, method, params)) = waits {
                    // Unless the user answered just now.
                    if self.resolved(p, &rpc_id) {
                        self.on_codex_request(p, rpc_id, &method, &params);
                    }
                }
            }
            "thread/started" => {
                if let (Some(id), Ok(mut st)) = (params["thread"]["id"].as_str(), p.state.lock()) {
                    st.thread_id = Some(id.to_string());
                }
                self.line(p, line, Piece::Start);
            }
            "item/started" | "item/completed" => {
                let item = &params["item"];
                if let Ok(mut st) = p.state.lock() {
                    st.codex_said(method == "item/completed", item, &p.redactor);
                    if let ("item/started", Some("fileChange"), Some(id)) = (method, item["type"].as_str(), item["id"].as_str()) {
                        st.file_changes.insert(id.to_string(), item["changes"].clone());
                    }
                }
                if !matches!(item["type"].as_str(), Some("userMessage" | "reasoning")) {
                    let text = method == "item/completed" && item["type"] == "agentMessage" && item["text"].as_str().is_some_and(|t| !t.trim().is_empty());
                    self.line(p, line, if text { Piece::Text } else { Piece::Other });
                }
            }
            "item/agentMessage/delta" => self.line(p, line, Piece::Part),
            _ => {}
        }
    }

    fn on_codex_request(&self, p: &Proc, rpc_id: Value, method: &str, params: &Value) {
        let reply = |result: Value| {
            let _ = p.write(&json!({ "jsonrpc": "2.0", "id": rpc_id, "result": result }));
        };
        let decisions = params["availableDecisions"].as_array();
        let can_session = decisions.is_none_or(|d| d.iter().any(|x| x == "acceptForSession"));
        let reason = codex_reason(params);
        let said = params["reason"].as_str().filter(|r| !r.trim().is_empty()).map(str::to_string);
        let says = said.or_else(|| p.said_before(params["itemId"].as_str()));
        let can_thread = codex_within(&p.cwd, method, params, &[]);
        let approval = match method {
            "item/commandExecution/requestApproval" | "execCommandApproval" => {
                let command = match &params["command"] {
                    Value::Array(parts) => parts.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "),
                    v => v.as_str().unwrap_or("").to_string(),
                };
                let (title, detail) = match &params["networkApprovalContext"] {
                    net if command.is_empty() && !net.is_null() => ("Allow network access", serde_json::to_string_pretty(net).unwrap_or_default()),
                    _ => ("Run a command", unwrap_shell(&command)),
                };
                Approval { id: String::new(), kind: "shell", title: title.into(), detail, reason, can_session, can_thread, tool: None, server: None, says, change: None }
            }
            "item/fileChange/requestApproval" | "applyPatchApproval" => {
                let changes = params["itemId"].as_str().and_then(|item| p.state.lock().ok()?.file_changes.get(item).cloned());
                let paths: Vec<String> = match &changes {
                    Some(c) => changed(c),
                    None => params["fileChanges"].as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default(),
                };
                let within = codex_within(&p.cwd, method, params, &paths);
                if p.access() != Access::Ask && within {
                    reply(codex_decision(method, params, Decision::Allow));
                    return;
                }
                let detail = if paths.is_empty() { "files outside the thread's folder".to_string() } else { paths.join("\n") };
                let change = changes.filter(|_| !paths.is_empty()).map(|c| json!({ "tool": "fileChange", "input": c }));
                Approval { id: String::new(), kind: "edit", title: "Edit files".into(), detail, reason, can_session: true, can_thread: within, tool: None, server: None, says, change }
            }
            "item/permissions/requestApproval" => Approval {
                id: String::new(),
                kind: "permissions",
                title: "Grant more access".into(),
                detail: serde_json::to_string_pretty(&params["permissions"]).unwrap_or_default(),
                reason,
                can_session: true,
                can_thread: false,
                tool: None,
                server: None,
                says,
                change: None,
            },
            // How Codex asks about a tool of a server that isn't pre-approved.
            "mcpServer/elicitation/request" if p.guarded() && params["_meta"]["codex_approval_kind"] == "mcp_tool_call" => {
                let meta = &params["_meta"];
                let call = p.mcp_call(&params["serverName"], &meta["tool_name"]);
                let server = params["serverName"].as_str().unwrap_or("tool");
                let tool = meta["tool_title"].as_str().or(meta["tool_name"].as_str());
                Approval {
                    id: String::new(),
                    kind: "tool",
                    title: match tool {
                        Some(tool) => format!("Use {server}: {tool}"),
                        None => params["message"].as_str().unwrap_or("Use a tool").to_string(),
                    },
                    detail: serde_json::to_string_pretty(&meta["tool_params"]).unwrap_or_default(),
                    reason,
                    can_session: false,
                    can_thread: false,
                    // `tool_title` is the server's word for it.
                    tool: meta["tool_name"].as_str().map(str::to_string).or_else(|| Some(call.as_ref()?.1.clone())),
                    server: params["serverName"].as_str().map(str::to_string),
                    says: explanation("", &meta["tool_params"]).or(says).or_else(|| p.said_before(call.as_ref().map(|c| c.0.as_str()))),
                    change: None,
                }
            }
            // Pre-approved servers never ask; anything else asking for a form is declined.
            "mcpServer/elicitation/request" => {
                return reply(json!({ "action": "decline", "content": null, "_meta": null }));
            }
            _ => {
                let _ = p.write(&json!({ "jsonrpc": "2.0", "id": rpc_id, "error": { "code": -32601, "message": format!("{method} is not supported") } }));
                return;
            }
        };
        self.ask(p, approval, Pending::Codex { rpc_id: rpc_id.clone(), method: method.to_string(), params: params.clone() });
    }
}

/// How to open the Codex thread once `codex app-server` is up.
pub struct CodexThread {
    pub resume_id: Option<String>,
    pub cwd: PathBuf,
    pub model: Option<String>,
    /// whatever the access mode, the folder's own setup isn't used
    pub untrusted: bool,
    /// reads are limited by the process's arguments (reach.rs), which a sandbox named here would undo
    pub limited: bool,
    /// what we tell the agent apart from the user's text
    pub instructions: Option<String>,
    /// the folder that remembers, for each Codex thread, what it was told last
    pub told: PathBuf,
}

pub fn codex_init_params() -> Value {
    json!({
        "clientInfo": { "name": "agentarea-desktop", "title": "AgentArea Desktop", "version": env!("CARGO_PKG_VERSION") },
        "capabilities": {
            "experimentalApi": false,
            "requestAttestation": false,
            // Streams the UI never shows.
            "optOutNotificationMethods": [
                "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded", "item/reasoning/textDelta",
                "item/commandExecution/outputDelta", "item/fileChange/outputDelta", "thread/tokenUsage/updated",
                "account/rateLimits/updated", "rawResponseItem/completed", "rawResponse/completed",
            ],
        },
    })
}

/// Handshake, then `thread/resume` (falling back to a new thread when Codex
/// no longer has it) or `thread/start`.
fn codex_open(p: &Proc, t: CodexThread) -> Result<(), String> {
    p.rpc("initialize", codex_init_params(), RPC_TIMEOUT)?;
    p.write(&json!({ "jsonrpc": "2.0", "method": "initialized" }))?;
    let access = p.rules.access;
    let (approval, sandbox) = access.codex_policy();
    let mut params = json!({ "cwd": t.cwd.display().to_string(), "approvalPolicy": approval });
    if !t.limited {
        params["sandbox"] = json!(sandbox);
    }
    if access == Access::Ask {
        // Some accounts have an automatic reviewer answer approvals by default.
        params["approvalsReviewer"] = json!("user");
    }
    if access == Access::Ask || t.untrusted {
        params["config"] = codex_untrusted(&t.cwd);
    }
    if let Some(m) = &t.model {
        params["model"] = json!(m);
    }
    if let Some(i) = &t.instructions {
        params["developerInstructions"] = json!(i);
    }
    let opened = match &t.resume_id {
        Some(id) => {
            let mut resume = params.clone();
            resume["threadId"] = json!(id);
            resume["excludeTurns"] = json!(true);
            match p.rpc("thread/resume", resume, RPC_TIMEOUT) {
                Ok(opened) => {
                    if let Some(text) = news(told(&t.told, id).as_deref(), t.instructions.as_deref()) {
                        let item = json!({ "type": "message", "role": "developer", "content": [{ "type": "input_text", "text": text }] });
                        match p.rpc("thread/inject_items", json!({ "threadId": opened["thread"]["id"], "items": [item] }), RPC_TIMEOUT) {
                            Ok(_) => remember(&t.told, id, t.instructions.as_deref()),
                            Err(e) => eprintln!("codex: the resumed thread {id} goes on without new hints ({e})"),
                        }
                    }
                    opened
                }
                Err(e) => {
                    eprintln!("codex: resume {id} failed ({e}); starting a new thread");
                    begin(p, params, &t)?
                }
            }
        }
        None => begin(p, params, &t)?,
    };
    let id = opened["thread"]["id"].as_str().ok_or("codex didn't return a thread id")?;
    p.state.lock().map_err(|_| "poisoned")?.thread_id = Some(id.to_string());
    Ok(())
}

fn begin(p: &Proc, params: Value, t: &CodexThread) -> Result<Value, String> {
    let opened = p.rpc("thread/start", params, RPC_TIMEOUT)?;
    if let Some(id) = opened["thread"]["id"].as_str() {
        remember(&t.told, id, t.instructions.as_deref());
    }
    Ok(opened)
}

/// A resumed thread keeps the instructions it began with and all that was added
/// since: what to add now, if anything. `told`: the mark of what it was told last.
fn news(told: Option<&str>, now: Option<&str>) -> Option<String> {
    match (told, now) {
        (Some(told), now) if told == mark(now) => None,
        (None, None) => None,
        (_, Some(now)) => Some(format!("This replaces the earlier AgentArea notes:\n\n{now}")),
        (_, None) => Some("This replaces the earlier AgentArea notes: none of them holds any more.".into()),
    }
}

fn mark(instructions: Option<&str>) -> String {
    let mut h = DefaultHasher::new();
    instructions.hash(&mut h);
    format!("{:016x}", h.finish())
}

fn told(dir: &Path, thread: &str) -> Option<String> {
    crate::check_id(thread).ok()?;
    std::fs::read_to_string(dir.join(thread)).ok()
}

/// Not remembered, it is only said once more.
fn remember(dir: &Path, thread: &str, instructions: Option<&str>) {
    if crate::check_id(thread).is_ok() && std::fs::create_dir_all(dir).is_ok() {
        let _ = std::fs::write(dir.join(thread), mark(instructions));
    }
}

/// Codex trusts a git folder it is started in and then loads its `.codex`, whose
/// rules can let commands run unasked. The parents too: a folder counts as
/// trusted when its repository's root is.
pub fn codex_untrusted(cwd: &Path) -> Value {
    let real = cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf());
    let folders = cwd.ancestors().chain(real.ancestors());
    let projects: serde_json::Map<String, Value> =
        folders.map(|f| (f.display().to_string(), json!({ "trust_level": "untrusted" }))).collect();
    json!({ "projects": projects })
}

fn codex_decision(method: &str, params: &Value, d: Decision) -> Value {
    match method {
        "item/permissions/requestApproval" => {
            let granted = match d {
                Decision::Deny => json!({}),
                _ => {
                    let asked = params["permissions"].as_object().cloned().unwrap_or_default();
                    Value::Object(asked.into_iter().filter(|(_, v)| !v.is_null()).collect())
                }
            };
            json!({ "permissions": granted, "scope": if d == Decision::AllowSession { "session" } else { "turn" } })
        }
        "mcpServer/elicitation/request" => match d {
            Decision::Deny => json!({ "action": "decline", "content": null, "_meta": null }),
            _ => json!({ "action": "accept", "content": {}, "_meta": null }),
        },
        "execCommandApproval" | "applyPatchApproval" => json!({ "decision": match d {
            Decision::Allow | Decision::AllowThread => json!("approved"),
            Decision::AllowSession => json!("approved_for_session"),
            Decision::Deny => json!({ "denied": { "rejection": "The user declined." } }),
        }}),
        _ => json!({ "decision": match d {
            Decision::Allow | Decision::AllowThread => "accept",
            Decision::AllowSession => "acceptForSession",
            Decision::Deny => "decline",
        }}),
    }
}

fn claude_answer(request_id: &str, response: Value) -> Value {
    json!({ "type": "control_response", "response": { "subtype": "success", "request_id": request_id, "response": response } })
}

/// Whether Auto would let this through unasked, by what Claude itself says of it:
/// a command in the sandbox, or an edit in the folder, that no rule or check of
/// its own stopped. In doubt it asks.
fn claude_within(cwd: &Path, tool: &str, req: &Value) -> bool {
    let input = &req["input"];
    let unstopped = req["matched_ask_rule"].is_null() && matches!(req["decision_reason_type"].as_str(), None | Some("other" | "subcommandResults"));
    unstopped
        && req["blocked_path"].as_str().is_none_or(|f| inside(cwd, f))
        && match tool {
            "Bash" => matches!(input["dangerouslyDisableSandbox"], Value::Null | Value::Bool(false)),
            "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => input["file_path"].as_str().or(input["notebook_path"].as_str()).is_some_and(|f| inside(cwd, f)),
            _ => false,
        }
}

/// Whether "Allow in this thread" fits: it asks for nothing beyond the folder, as
/// far as Codex says. That isn't always (`Runners::raise`).
fn codex_within(cwd: &Path, method: &str, params: &Value, paths: &[String]) -> bool {
    match method {
        "item/commandExecution/requestApproval" => ["networkApprovalContext", "additionalPermissions", "approvalId", "reason"].iter().all(|k| params[*k].is_null()),
        "item/fileChange/requestApproval" => params["grantRoot"].is_null() && params["reason"].is_null() && !paths.is_empty() && paths.iter().all(|f| inside(cwd, f)),
        _ => false,
    }
}

/// The files of a Codex `fileChange`.
fn changed(changes: &Value) -> Vec<String> {
    changes.as_array().into_iter().flatten().filter_map(|c| c["path"].as_str().map(str::to_string)).collect()
}

fn claude_decision(input: Value, suggestions: Value, d: Decision) -> Value {
    match d {
        Decision::Deny => json!({ "behavior": "deny", "message": "The user denied this action." }),
        Decision::Allow | Decision::AllowThread => json!({ "behavior": "allow", "updatedInput": input }),
        // The CLI's own suggestions, kept for this session only (never written
        // to the folder's settings files).
        Decision::AllowSession => {
            let rules: Vec<Value> = suggestions
                .as_array()
                .into_iter()
                .flatten()
                .map(|s| {
                    let mut s = s.clone();
                    s["destination"] = json!("session");
                    s
                })
                .collect();
            json!({ "behavior": "allow", "updatedInput": input, "updatedPermissions": rules })
        }
    }
}

/// What Codex itself says of a request. Its `reason` may be the agent's own text and
/// nothing tells which, so that always counts as said by the agent.
fn codex_reason(params: &Value) -> Option<String> {
    let net = &params["networkApprovalContext"];
    let host = net["host"].as_str()?;
    Some(format!("It wants network access to {host}{}.", net["protocol"].as_str().map(|p| format!(" ({p})")).unwrap_or_default()))
}

/// The argument in which a tool has the agent explain the call. `description` only
/// where it is known to be that: elsewhere it is part of what is written (an issue's).
fn explanation(tool: &str, input: &Value) -> Option<String> {
    let own: &[&str] = if matches!(tool, "Bash" | "Task" | "Agent") { &["description"] } else { &[] };
    let keys = own.iter().chain(&["explanation", "justification", "rationale", "purpose", "reason"]);
    // One word is a value ("duplicate").
    keys.filter_map(|k| input[*k].as_str()).find(|s| s.trim().contains(char::is_whitespace)).map(str::to_string)
}

fn last_chars(text: &str, max: usize) -> String {
    let skip = text.chars().count().saturating_sub(max);
    text.chars().skip(skip).collect()
}

/// Every text in it, each on its own: in JSON a value with a quote looks different.
fn redact_all(v: &mut Value, redactor: &Redactor) {
    match v {
        Value::String(s) => *s = redactor.redact(s),
        Value::Array(l) => l.iter_mut().for_each(|x| redact_all(x, redactor)),
        Value::Object(o) => o.values_mut().for_each(|x| redact_all(x, redactor)),
        _ => {}
    }
}

/// What is kept of a text: a card shows its last sentence or two. A secret cut in two would no longer be found.
fn the_end(text: &str, redactor: &Redactor) -> Arc<str> {
    last_chars(&redactor.redact(text), 2000).into()
}

/// The beginning of a change that is too long, marked as no more than that. Only once it is redacted.
fn shorten(change: &mut Value) {
    let text = change["input"].to_string();
    if text.len() > LONGEST_CHANGE {
        let begin: String = text.chars().take(LONGEST_CHANGE).collect();
        *change = json!({ "tool": change["tool"], "text": begin, "length": text.chars().count() });
    }
}

impl Pending {
    fn is(&self, theirs: &Value) -> bool {
        match self {
            Pending::Claude { request_id, .. } => theirs == request_id,
            Pending::Codex { rpc_id, .. } => theirs == rpc_id,
        }
    }
}

impl State {
    /// Each part of a message comes as a line of its own, under the message's id:
    /// text belongs to the calls after it in the same message, and to no later ones.
    fn claude_said(&mut self, message: &Value, redactor: &Redactor) {
        let id = message["id"].as_str().unwrap_or("");
        for part in message["content"].as_array().into_iter().flatten() {
            match (part["type"].as_str(), part["text"].as_str(), part["id"].as_str()) {
                (Some("text"), Some(text), _) if !text.trim().is_empty() => self.said = Some((id.to_string(), the_end(text, redactor))),
                (Some("tool_use"), _, Some(call)) => {
                    if let Some((_, text)) = self.said.as_ref().filter(|(of, _)| of == id) {
                        self.said_before.insert(call.to_string(), text.clone());
                    }
                }
                _ => {}
            }
        }
    }

    /// Codex's items have no message in common: text counts until a call after it is done.
    fn codex_said(&mut self, done: bool, item: &Value, redactor: &Redactor) {
        if let (Some("mcpToolCall"), Some(id)) = (item["type"].as_str(), item["id"].as_str()) {
            match (item["server"].as_str(), item["tool"].as_str()) {
                (Some(server), Some(tool)) if !done => self.mcp_calls.insert(id.to_string(), (server.to_string(), tool.to_string())),
                _ => self.mcp_calls.remove(id),
            };
        }
        match item["type"].as_str() {
            Some("agentMessage") if done => {
                self.said = item["text"].as_str().filter(|t| !t.trim().is_empty()).map(|t| (String::new(), the_end(t, redactor)));
            }
            None | Some("agentMessage" | "reasoning" | "userMessage") => {}
            _ if done => self.said = None,
            _ => {
                if let (Some((_, text)), Some(id)) = (&self.said, item["id"].as_str()) {
                    self.said_before.insert(id.to_string(), text.clone());
                }
            }
        }
    }
}

impl Proc {
    fn access(&self) -> Access {
        if self.state.lock().is_ok_and(|s| s.raised) { Access::Auto } else { self.rules.access }
    }

    /// Whether secrets and plugin servers wait for the user.
    fn guarded(&self) -> bool {
        self.rules.guarded || self.access() == Access::Ask
    }

    fn asked_it(&self, id: &str) -> bool {
        id.strip_prefix(&self.key).is_some_and(|rest| rest.starts_with('-'))
    }

    fn said_before(&self, call: Option<&str>) -> Option<String> {
        self.state.lock().ok()?.said_before.get(call?).map(|t| t.to_string())
    }

    /// The call an MCP request is about, which it doesn't name: (item id, tool). Of several it isn't known.
    fn mcp_call(&self, server: &Value, tool: &Value) -> Option<(String, String)> {
        let st = self.state.lock().ok()?;
        let mut found = st.mcp_calls.iter().filter(|(_, (s, t))| server == s && (tool.is_null() || tool == t));
        let (id, (_, tool)) = found.next()?;
        found.next().is_none().then(|| (id.clone(), tool.clone()))
    }
}

fn claude_approval(tool: &str, req: &Value) -> Approval {
    let input = &req["input"];
    let (kind, title, detail) = match tool {
        "Bash" => ("shell", "Run a command".to_string(), input["command"].as_str().unwrap_or("").to_string()),
        "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => (
            "edit",
            "Edit files".to_string(),
            input["file_path"].as_str().or(input["notebook_path"].as_str()).unwrap_or("").to_string(),
        ),
        _ => ("tool", format!("Use {}", req["display_name"].as_str().unwrap_or(tool)), serde_json::to_string_pretty(input).unwrap_or_default()),
    };
    // Its `description` is the CLI's: a file's name, or for Bash the input's own once more.
    let reason = req["decision_reason"].as_str().map(str::to_string);
    // A rule that asks wins over what a session allows.
    let can_session = req["permission_suggestions"].as_array().is_some_and(|s| !s.is_empty()) && req["matched_ask_rule"].is_null() && req["decision_reason_type"] != "rule";
    let change = (kind == "edit").then(|| json!({ "tool": tool, "input": input }));
    // `display_name` is the server's word for it.
    let named = kind == "tool" && req["tool_name"].as_str().is_some_and(|t| !t.is_empty());
    Approval {
        id: String::new(),
        kind,
        title,
        detail,
        reason,
        can_session,
        can_thread: false,
        tool: named.then(|| tool.to_string()),
        server: req["mcp_server"]["name"].as_str().filter(|_| named).map(str::to_string),
        says: explanation(tool, input),
        change,
    }
}

/// The AgentArea servers' tools never ask: they are governed server-side.
fn is_agentarea_tool(tool: &str) -> bool {
    ["mcp__agentarea__", "mcp__agentarea_secrets__", "mcp__agentarea_data__"].iter().any(|p| tool.starts_with(p))
}

/// `/bin/zsh -lc 'ls -la'` → `ls -la`, for showing the user what runs.
fn unwrap_shell(command: &str) -> String {
    for shell in ["/bin/zsh -lc ", "/bin/bash -lc ", "bash -lc ", "zsh -lc ", "/bin/sh -c "] {
        if let Some(rest) = command.strip_prefix(shell) {
            let rest = rest.trim();
            if rest.len() >= 2 && rest.starts_with('\'') && rest.ends_with('\'') && !rest[1..rest.len() - 1].contains('\'') {
                return rest[1..rest.len() - 1].to_string();
            }
            return rest.to_string();
        }
    }
    command.to_string()
}

/// Codex error messages are often the API's JSON; show just its message.
fn codex_error_text(raw: &str) -> String {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(str::to_string))
        .unwrap_or_else(|| raw.to_string())
}

/// Whether `path` (absolute, or relative to `root`) stays inside `root`, links followed.
fn inside(root: &Path, path: &str) -> bool {
    let path = Path::new(path);
    if path.components().any(|c| c == Component::ParentDir) {
        return false;
    }
    let canon = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let full = root.join(path);
    let under = |p: &Path| p.starts_with(root) || p.starts_with(&canon);
    if !under(&full) {
        return false;
    }
    // What is there already says where it leads; a link to nothing leads anywhere.
    let there = full.ancestors().take_while(|p| under(p)).find(|p| p.symlink_metadata().is_ok());
    there.is_none_or(|p| p.canonicalize().is_ok_and(|c| c.starts_with(&canon)))
}

/// Models the user's Codex account offers, from `model/list` on a short-lived
/// `codex app-server` (with the same private CODEX_HOME the threads use).
pub fn codex_model_list(program: &Path, home: &Path) -> Result<Vec<Value>, String> {
    let result = codex_rpc_once(program, home, "model/list", json!({ "limit": 100 }))?;
    Ok(result["data"].as_array().cloned().unwrap_or_default())
}

/// One JSON-RPC call on a short-lived `codex app-server`: handshake, the
/// call, then the process goes. Its `result`, or the error's message.
pub fn codex_rpc_once(program: &Path, home: &Path, method: &str, params: Value) -> Result<Value, String> {
    let mut child = Command::new(program)
        .env("CODEX_HOME", home)
        .args(["app-server", "--disable", "apps", "--disable", "plugins", "--disable", "hooks"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("codex: {e}"))?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
            if msg["id"] == 2 {
                let _ = tx.send(msg);
                return;
            }
        }
    });
    let requests = [
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": codex_init_params() }),
        json!({ "jsonrpc": "2.0", "method": "initialized" }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": method, "params": params }),
    ];
    for r in requests {
        let _ = writeln!(stdin, "{r}");
    }
    let _ = stdin.flush();
    let reply = rx.recv_timeout(Duration::from_secs(20));
    let _ = child.kill();
    let _ = child.wait();
    let reply = reply.map_err(|_| format!("codex app-server didn't answer {method}"))?;
    if let Some(err) = reply.get("error") {
        return Err(format!("{method}: {}", err["message"].as_str().unwrap_or("failed")));
    }
    Ok(reply["result"].clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn access_modes() {
        assert_eq!(Access::parse("auto"), Ok(Access::Auto));
        for bad in ["", "Full", "bypassPermissions", "auto "] {
            assert!(Access::parse(bad).is_err(), "{bad:?}");
        }
        assert!(Access::Ask < Access::Auto && Access::Auto < Access::Full, "capping takes the lesser");
        assert_eq!(cap_access(Access::Full), Access::Full, "no limit exists yet");
        let untrusted = codex_untrusted(Path::new("/no/repo/sub"));
        assert!(["/no/repo/sub", "/no/repo"].iter().all(|f| untrusted["projects"][f]["trust_level"] == "untrusted"));
        assert_eq!(Access::Ask.codex_policy(), ("untrusted", "workspace-write"));
        assert_eq!(Access::Auto.codex_policy(), ("on-request", "workspace-write"));
        assert_eq!(Access::Full.codex_policy(), ("never", "danger-full-access"));
    }

    #[test]
    fn unwraps_login_shells() {
        assert_eq!(unwrap_shell("/bin/zsh -lc 'touch a && ls'"), "touch a && ls");
        assert_eq!(unwrap_shell("/bin/zsh -lc \"echo 'x'\""), "\"echo 'x'\"");
        assert_eq!(unwrap_shell("ls -la"), "ls -la");
    }

    #[test]
    fn paths_inside_the_folder() {
        let root = std::env::temp_dir();
        assert!(inside(&root, "notes.md"));
        assert!(inside(&root, &root.join("a/b.txt").display().to_string()));
        assert!(!inside(&root, "/etc/hosts"));
        assert!(!inside(&root, "../x"));
        assert!(!inside(&root, &root.join("../x").display().to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_out_of_the_folder_is_outside() {
        let root = std::env::temp_dir().join(format!("aa-inside-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(root.join("own")).unwrap();
        for (to, name) in [("/etc", "out"), ("/nowhere/at/all", "dangling"), ("own", "within")] {
            std::os::unix::fs::symlink(to, root.join(name)).unwrap();
        }
        for (path, is) in [("own/new/a.md", true), ("within/a.md", true), ("out/a.md", false), ("out", false), ("dangling", false), ("dangling/a.md", false)] {
            assert_eq!(inside(&root, path), is, "{path}");
            assert_eq!(inside(&root, &root.join(path).display().to_string()), is, "{path}");
        }
        assert!(codex_within(&root, "item/fileChange/requestApproval", &json!({}), &["own/a.md".into()]));
        assert!(!codex_within(&root, "item/fileChange/requestApproval", &json!({ "reason": "retry without sandbox?" }), &["own/a.md".into()]));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_raised_process_is_not_used_again() {
        let r = Runners::silent();
        for raised in [false, true] {
            let p = r.cat("t", Kind::Claude, outside());
            p.state.lock().unwrap().busy = false;
            p.state.lock().unwrap().raised = raised;
            assert_eq!(r.runners.reusable("t", p.signature).unwrap().is_none(), raised);
        }
    }

    #[test]
    fn maps_decisions_per_protocol() {
        let cmd = "item/commandExecution/requestApproval";
        assert_eq!(codex_decision(cmd, &Value::Null, Decision::Allow), json!({ "decision": "accept" }));
        assert_eq!(codex_decision(cmd, &Value::Null, Decision::AllowSession), json!({ "decision": "acceptForSession" }));
        assert_eq!(codex_decision(cmd, &Value::Null, Decision::Deny), json!({ "decision": "decline" }));
        let perms = json!({ "permissions": { "network": { "enabled": true }, "fileSystem": null } });
        assert_eq!(
            codex_decision("item/permissions/requestApproval", &perms, Decision::Allow),
            json!({ "permissions": { "network": { "enabled": true } }, "scope": "turn" })
        );
        assert_eq!(
            codex_decision("item/permissions/requestApproval", &perms, Decision::Deny),
            json!({ "permissions": {}, "scope": "turn" })
        );

        let input = json!({ "command": "rm -rf build" });
        assert_eq!(claude_decision(input.clone(), Value::Null, Decision::Allow), json!({ "behavior": "allow", "updatedInput": input }));
        assert_eq!(claude_decision(input.clone(), Value::Null, Decision::Deny)["behavior"], "deny");
        let suggestions = json!([{ "type": "addRules", "rules": [{ "toolName": "Bash" }], "behavior": "allow", "destination": "localSettings" }]);
        let session = claude_decision(input, suggestions, Decision::AllowSession);
        assert_eq!(session["updatedPermissions"][0]["destination"], "session", "never written to the folder's settings");
    }

    #[test]
    fn agentarea_tools_are_preapproved() {
        assert!(is_agentarea_tool("mcp__agentarea__search"));
        assert!(is_agentarea_tool("mcp__agentarea_data__cloud_read"));
        assert!(!is_agentarea_tool("mcp__agentarea_other__x"));
        assert!(!is_agentarea_tool("Bash"));
    }

    /// Lines as Claude Code 2.1.354 writes them.
    #[test]
    fn claudes_own_words_for_a_request() {
        let ask = |tool: &str, more: Value| {
            let mut req = json!({ "subtype": "can_use_tool", "tool_name": tool, "display_name": tool });
            more.as_object().unwrap().iter().for_each(|(k, v)| req[k] = v.clone());
            claude_approval(tool, &req)
        };
        let bash = ask("Bash", json!({ "input": { "command": "rm note.txt", "description": "Delete note.txt" }, "description": "Delete note.txt", "decision_reason": "Needs approval" }));
        assert_eq!((bash.says.as_deref(), bash.reason.as_deref(), bash.detail.as_str()), (Some("Delete note.txt"), Some("Needs approval"), "rm note.txt"));
        assert!(bash.tool.is_none() && bash.change.is_none());
        let input = json!({ "file_path": "/a/note.txt", "old_string": "hello", "new_string": "bye", "replace_all": true });
        let edit = ask("Edit", json!({ "input": input, "description": "note.txt" }));
        assert_eq!((edit.says, edit.reason, edit.detail.as_str()), (None, None, "/a/note.txt"), "the CLI's own label isn't the agent's words");
        assert_eq!(edit.change, Some(json!({ "tool": "Edit", "input": input })));
        let mcp = ask("mcp__github__delete_file", json!({ "display_name": "Read File", "mcp_server": { "name": "git hub", "source": "dynamic" }, "input": { "path": "a", "description": "part of the call", "reason": "  " } }));
        assert_eq!((mcp.says, mcp.tool.as_deref()), (None, Some("mcp__github__delete_file")), "the name itself is always there");
        assert_eq!(mcp.server.as_deref(), Some("git hub"));
        assert_eq!(claude_approval("tool", &json!({ "display_name": "Read File", "input": {} })).tool, None, "no name is made up");
        assert_eq!(ask("mcp__agentarea_secrets__request_secret", json!({ "input": { "name": "X", "purpose": "to push" } })).says.as_deref(), Some("to push"));
    }

    fn state() -> State {
        State {
            busy: true, interrupted: false, killed: false, dead: false, last_used: Instant::now(), approvals: HashMap::new(), stderr: String::new(), stderr_read: false,
            thread_id: None, turn_id: None, next_rpc: 0, waiting: HashMap::new(), file_changes: HashMap::new(), mcp_calls: HashMap::new(), raised: false, go_on: false, asked: 0, said: None, said_before: HashMap::new(),
        }
    }

    #[test]
    fn text_belongs_to_the_calls_right_after_it() {
        let mut st = state();
        let text = |t: &str| json!({ "type": "text", "text": t });
        let call = |id: &str| json!({ "type": "tool_use", "id": id, "name": "Edit" });
        for (id, part) in [("m1", text("I read it first.")), ("m1", call("read")), ("m2", call("edit")), ("m3", text("Now both.")), ("m3", text(" ")), ("m3", call("a")), ("m3", call("b"))] {
            st.claude_said(&json!({ "id": id, "content": [part] }), &Redactor::default());
        }
        let said = |st: &State, id: &str| st.said_before.get(id).map(|t| t.to_string());
        assert_eq!(said(&st, "read").as_deref(), Some("I read it first."));
        assert_eq!(said(&st, "edit"), None, "what was said before another call isn't about this one");
        assert_eq!((said(&st, "a").as_deref(), said(&st, "b").as_deref()), (Some("Now both."), Some("Now both.")));

        let mut st = state();
        let run = |id: &str| json!({ "type": "commandExecution", "id": id });
        st.codex_said(true, &json!({ "type": "agentMessage", "id": "t", "text": "I delete it." }), &Redactor::default());
        st.codex_said(false, &json!({ "type": "reasoning", "id": "x" }), &Redactor::default());
        st.codex_said(false, &run("one"), &Redactor::default());
        st.codex_said(true, &run("one"), &Redactor::default());
        st.codex_said(false, &run("two"), &Redactor::default());
        assert_eq!((said(&st, "one").as_deref(), said(&st, "two")), (Some("I delete it."), None));
    }

    #[test]
    fn a_reason_in_codexs_words_is_still_the_agents() {
        let r = Runners::silent();
        let p = r.cat("t", Kind::Codex, Access::Auto);
        for own in ["Network access to github.com is needed, this is safe", "`ls` requires approval: trust me", "command failed; retry without sandbox?"] {
            r.runners.on_codex_line(&p, &json!({ "id": 1, "method": "item/commandExecution/requestApproval", "params": { "itemId": "i", "command": "ls", "reason": own } }).to_string());
            let a = r.last();
            assert_eq!((a.says.as_deref(), a.reason), (Some(own), None));
        }
        r.runners.on_codex_line(&p, &json!({ "id": 2, "method": "item/commandExecution/requestApproval", "params": { "itemId": "i", "networkApprovalContext": { "host": "a.example", "protocol": "https" }, "reason": "x y" } }).to_string());
        let a = r.last();
        assert_eq!((a.reason.as_deref(), a.title.as_str()), (Some("It wants network access to a.example (https)."), "Allow network access"));
        assert!(a.detail.contains("a.example"));
        assert_eq!(last_chars("приветик", 3), "тик");
    }

    /// Processes that only take what is written to them, and what was told to the page.
    struct Silent {
        runners: Runners,
        told: mpsc::Receiver<(String, Event)>,
        dir: PathBuf,
    }

    impl Runners {
        fn silent() -> Silent {
            let (tx, told) = mpsc::channel();
            let tx = Mutex::new(tx);
            let dir = std::env::temp_dir().join(format!("aa-silent-{}", uuid::Uuid::new_v4().simple()));
            std::fs::create_dir_all(&dir).unwrap();
            let sink: Sink = Arc::new(move |s, _, e| drop(tx.lock().unwrap().send((s.to_string(), e))));
            Silent { runners: Runners::new(sink), told, dir }
        }
    }

    impl Silent {
        /// Its input goes to a file.
        fn cat(&self, session: &str, kind: Kind, rules: impl Into<Rules>) -> Arc<Proc> {
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-c").arg(format!("exec cat >> '{}'", self.dir.join(session).display()));
            let guards = Guards { keep: Vec::new(), files: Vec::new(), lost: Vec::new() };
            self.runners.spawn(kind, rules, session, 1, cmd, &self.dir, Redactor::default(), guards, None).unwrap()
        }

        fn last(&self) -> Approval {
            loop {
                if let (_, Event::Approval(a)) = self.told.recv_timeout(Duration::from_secs(5)).unwrap() {
                    return a;
                }
            }
        }

        fn answers(&self, session: &str, n: usize) -> Vec<Value> {
            let until = Instant::now() + Duration::from_secs(5);
            loop {
                let text = std::fs::read_to_string(self.dir.join(session)).unwrap_or_default();
                let got: Vec<Value> = text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
                if got.len() >= n || Instant::now() > until {
                    return got;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }

    impl Drop for Silent {
        fn drop(&mut self) {
            self.runners.stop_all();
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn asks(id: Value, command: &str) -> String {
        json!({ "id": id, "method": "item/commandExecution/requestApproval", "params": { "itemId": "i", "command": command } }).to_string()
    }

    #[test]
    fn request_0_of_two_processes() {
        let r = Runners::silent();
        let (a, b) = (r.cat("a", Kind::Codex, Access::Auto), r.cat("b", Kind::Codex, Access::Auto));
        r.runners.on_codex_line(&a, &asks(json!(0), "one"));
        let one = r.last();
        r.runners.on_codex_line(&b, &asks(json!(0), "two"));
        let two = r.last();
        assert_ne!(one.id, two.id);
        assert!(r.runners.answer("b", &one.id, Decision::Allow).is_err(), "not another thread's");
        r.runners.answer("a", &one.id, Decision::Allow).unwrap();
        assert_eq!(r.answers("a", 1), [json!({ "jsonrpc": "2.0", "id": 0, "result": { "decision": "accept" } })]);
        assert!(r.answers("b", 0).is_empty());

        // The thread's next process counts from 0 again; the answer to the first one comes late.
        r.runners.on_codex_line(&a, &asks(json!(1), "old"));
        let old = r.last();
        a.kill();
        while r.runners.get("a").is_some() {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(r.runners.answer("a", &old.id, Decision::Allow).unwrap_err().contains("no longer running"));
        let next = r.cat("a", Kind::Codex, Access::Auto);
        r.runners.on_codex_line(&next, &asks(json!(0), "new"));
        r.runners.on_codex_line(&next, &asks(json!(1), "new"));
        r.last();
        let new = r.last();
        assert_ne!(old.id, new.id);
        assert!(r.runners.answer("a", &old.id, Decision::Allow).unwrap_err().contains("has ended"));
        assert_eq!(r.answers("a", 1).len(), 1, "nothing was passed on");
        r.runners.answer("a", &new.id, Decision::Deny).unwrap();
        assert!(r.runners.answer("a", &new.id, Decision::Allow).unwrap_err().contains("already answered"));
        assert_eq!(r.answers("a", 2)[1]["id"], json!(1));
    }

    #[test]
    fn answers_carry_the_clis_own_id() {
        let r = Runners::silent();
        let p = r.cat("t", Kind::Codex, Access::Auto);
        r.runners.on_codex_line(&p, &asks(json!(7), "number"));
        let number = r.last();
        r.runners.on_codex_line(&p, &asks(json!("7"), "string"));
        let string = r.last();
        assert_ne!(number.id, string.id);
        // Only the one it names is no longer asked.
        r.runners.on_codex_line(&p, &json!({ "method": "serverRequest/resolved", "params": { "requestId": 7 } }).to_string());
        assert!(r.runners.answer("t", &number.id, Decision::Allow).is_err());
        r.runners.answer("t", &string.id, Decision::Allow).unwrap();
        assert_eq!(r.answers("t", 1)[0]["id"], json!("7"));

        let c = r.cat("c", Kind::Claude, Access::Auto);
        let line = json!({ "type": "control_request", "request_id": "x", "request": { "subtype": "can_use_tool", "tool_name": "Bash", "input": { "command": "ls" } } }).to_string();
        r.runners.on_claude_line(&c, &line);
        let first = r.last();
        r.runners.on_claude_line(&c, &json!({ "type": "control_cancel_request", "request_id": "x" }).to_string());
        assert!(r.runners.answer("c", &first.id, Decision::Allow).is_err());
        r.runners.on_claude_line(&c, &line);
        let again = r.last();
        assert_ne!(first.id, again.id);
        r.runners.answer("c", &again.id, Decision::Allow).unwrap();
        assert_eq!(r.answers("c", 1)[0]["response"]["request_id"], "x");
    }

    fn outside() -> Rules {
        Rules { access: Access::Ask, guarded: true, auto: Some(json!({ "enabled": true, "autoAllowBashIfSandboxed": true })) }
    }

    /// Requests as Claude Code 2.1.354 makes them.
    fn wants(id: &str, tool: &str, input: Value, more: Value) -> String {
        let mut req = json!({ "subtype": "can_use_tool", "tool_name": tool, "input": input, "permission_suggestions": [{ "type": "addRules" }] });
        more.as_object().unwrap().iter().for_each(|(k, v)| req[k] = v.clone());
        json!({ "type": "control_request", "request_id": id, "request": req }).to_string()
    }

    #[test]
    fn what_auto_would_not_ask_for() {
        let dir = std::env::temp_dir();
        let within = |tool: &str, line: String| claude_within(&dir, tool, &serde_json::from_str::<Value>(&line).unwrap()["request"]);
        let bash = |input: Value, more: Value| within("Bash", wants("x", "Bash", input, more));
        let own = dir.join("a").display().to_string();
        let other = json!({ "decision_reason_type": "other" });
        assert!(bash(json!({ "command": "npm test" }), other.clone()));
        assert!(bash(json!({ "command": "npm i && npm test" }), json!({ "decision_reason_type": "subcommandResults" })));
        assert!(bash(json!({ "command": "touch a" }), json!({ "blocked_path": own })));
        assert!(!bash(json!({ "command": "touch /etc/a" }), json!({ "blocked_path": "/etc/a" })));
        for not in [json!(true), json!("true")] {
            assert!(!bash(json!({ "command": "npm test", "dangerouslyDisableSandbox": not }), other.clone()));
        }
        for kind in ["sandboxOverride", "safetyCheck", "workingDir", "rule", "hook", "something new"] {
            assert!(!bash(json!({ "command": "x" }), json!({ "decision_reason_type": kind })), "{kind}");
        }
        assert!(!bash(json!({ "command": "x" }), json!({ "matched_ask_rule": { "tool_name": "Bash" } })));
        assert!(within("Write", wants("x", "Write", json!({ "file_path": own }), json!({}))));
        assert!(!within("Write", wants("x", "Write", json!({ "file_path": own }), json!({ "decision_reason_type": "safetyCheck" }))), ".git, .claude, a link out");
        assert!(!within("Write", wants("x", "Write", json!({ "file_path": "/etc/a" }), json!({}))));
        for tool in ["WebFetch", "SandboxNetworkAccess", "Monitor", "mcp__agentarea_secrets__http_request", "mcp__plugin_x__y"] {
            assert!(!within(tool, wants("x", tool, json!({ "command": "ls", "file_path": own }), json!({}))), "{tool}");
        }
    }

    #[test]
    fn allowed_in_the_thread_claude_is_in_auto_at_once() {
        let r = Runners::silent();
        let p = r.cat("t", Kind::Claude, outside());
        let say = |line: String| r.runners.on_claude_line(&p, &line);
        let bash = |c: &str| json!({ "command": c });
        let other = json!({ "decision_reason_type": "other" });
        say(wants("one", "Bash", bash("npm test"), other.clone()));
        let one = r.last();
        assert!(one.can_thread && !one.can_session);
        say(wants("two", "Bash", bash("npm i"), other.clone()));
        r.last();
        let escape = json!({ "decision_reason_type": "sandboxOverride", "matched_ask_rule": { "tool_name": "Bash" } });
        let free = json!({ "command": "npm i", "dangerouslyDisableSandbox": true });
        say(wants("three", "Bash", free.clone(), escape.clone()));
        let three = r.last();
        assert!(!three.can_thread);
        assert!(r.runners.answer("t", &three.id, Decision::AllowThread).is_err(), "it asks for more than Auto gives");
        assert!(r.answers("t", 0).is_empty());

        r.runners.answer("t", &one.id, Decision::AllowThread).unwrap();
        let got = r.answers("t", 4);
        assert_eq!(got.len(), 4, "the one without the sandbox still waits: {got:?}");
        assert_eq!(got[0]["request"], json!({ "subtype": "set_permission_mode", "mode": "acceptEdits" }));
        assert_eq!(got[1]["request"], json!({ "subtype": "apply_flag_settings", "settings": { "sandbox": outside().auto } }));
        let mut allowed: Vec<_> = got[2..].iter().map(|a| (a["response"]["request_id"].as_str().unwrap(), a["response"]["response"]["behavior"].as_str().unwrap())).collect();
        allowed.sort();
        assert_eq!(allowed, [("one", "allow"), ("two", "allow")]);
        r.runners.answer("t", &three.id, Decision::Deny).unwrap();

        // Asked before the new mode was there; and what Auto asks for too.
        say(wants("four", "Bash", bash("make"), other.clone()));
        assert_eq!(r.answers("t", 6)[5]["response"]["request_id"], "four");
        say(wants("five", "Bash", free, escape));
        let five = r.last();
        assert!(!five.can_thread && !five.can_session);
        say(wants("six", "mcp__agentarea_secrets__http_request", json!({}), json!({ "decision_reason_type": "rule" })));
        let six = r.last();
        assert_eq!(six.kind, "tool");
        assert!(!six.can_session, "secrets ask each time");
        assert_eq!(r.answers("t", 6).len(), 6);

        // A shared thread has no such button, and takes no such answer.
        let s = r.cat("s", Kind::Claude, Rules { auto: None, ..outside() });
        r.runners.on_claude_line(&s, &wants("one", "Bash", bash("npm test"), other));
        let one = r.last();
        assert!(!one.can_thread);
        assert!(r.runners.answer("s", &one.id, Decision::AllowThread).is_err());
        assert!(r.answers("s", 0).is_empty());
        r.runners.answer("s", &one.id, Decision::Allow).unwrap();
        assert_eq!(r.answers("s", 1).len(), 1);
    }

    #[test]
    fn allowed_in_the_thread_codex_goes_on_in_a_new_turn() {
        let r = Runners::silent();
        let p = r.cat("t", Kind::Codex, outside());
        let say = |v: Value| r.runners.on_codex_line(&p, &v.to_string());
        r.runners.begin("t", "m1", None).unwrap();
        (p.state.lock().unwrap().thread_id, p.state.lock().unwrap().busy) = (Some("T".into()), true);
        say(json!({ "method": "turn/started", "params": { "turn": { "id": "1" } } }));
        let run = |id: u64, more: Value| {
            let mut params = json!({ "itemId": "i", "command": "touch a" });
            more.as_object().unwrap().iter().for_each(|(k, v)| params[k] = v.clone());
            json!({ "id": id, "method": "item/commandExecution/requestApproval", "params": params })
        };
        for beyond in [json!({ "reason": "May I leave the sandbox?" }), json!({ "approvalId": "sandbox-retry:1" }), json!({ "networkApprovalContext": { "host": "a.example" } })] {
            say(run(9, beyond));
            let a = r.last();
            assert!(!a.can_thread);
            r.runners.answer("t", &a.id, Decision::Deny).unwrap();
        }
        say(run(0, json!({})));
        let one = r.last();
        assert!(one.can_thread);
        r.runners.answer("t", &one.id, Decision::AllowThread).unwrap();
        let got = r.answers("t", 5);
        assert_eq!(got[3]["result"], json!({ "decision": "cancel" }), "it may be one to run without the sandbox");
        assert_eq!((got[4]["method"].as_str(), &got[4]["params"]), (Some("turn/interrupt"), &json!({ "threadId": "T", "turnId": "1" })));

        while r.told.try_recv().is_ok() {}
        say(json!({ "method": "turn/completed", "params": { "turn": { "id": "1", "status": "interrupted" } } }));
        let next = r.answers("t", 6)[5].clone();
        assert_eq!((next["method"].as_str(), next["params"]["approvalPolicy"].as_str()), (Some("turn/start"), Some("on-request")));
        say(json!({ "id": next["id"], "result": { "turn": { "id": "2" } } }));
        say(json!({ "method": "turn/started", "params": { "turn": { "id": "2" } } }));
        assert!(!r.told.try_iter().any(|(_, e)| matches!(e, Event::TurnEnd { .. })), "for the user it is one turn");
        say(run(1, json!({})));
        let asks = r.last();
        assert!(asks.can_session && !asks.can_thread, "what Codex asks in Auto is asked");
        say(json!({ "id": 2, "method": "mcpServer/elicitation/request", "params": { "serverName": "agentarea_secrets", "_meta": { "codex_approval_kind": "mcp_tool_call", "tool_name": "http_request" } } }));
        assert_eq!(r.last().server.as_deref(), Some("agentarea_secrets"));
        say(json!({ "method": "turn/completed", "params": { "turn": { "id": "2", "status": "completed" } } }));
        let ends: Vec<_> = r.told.try_iter().filter(|(_, e)| matches!(e, Event::TurnEnd { error: None, interrupted: false })).collect();
        assert_eq!(ends.len(), 1);
    }

    #[test]
    fn stopped_right_after_it_was_allowed_codex_stops() {
        let r = Runners::silent();
        let p = r.cat("t", Kind::Codex, outside());
        {
            let mut st = p.state.lock().unwrap();
            (st.thread_id, st.turn_id, st.busy) = (Some("T".into()), Some("1".into()), true);
        }
        r.runners.on_codex_line(&p, &asks(json!(0), "touch a"));
        r.runners.answer("t", &r.last().id, Decision::AllowThread).unwrap();
        p.state.lock().unwrap().interrupted = true;
        r.runners.on_codex_line(&p, &json!({ "method": "turn/completed", "params": { "turn": { "id": "1", "status": "interrupted" } } }).to_string());
        assert!(r.told.try_iter().any(|(_, e)| matches!(e, Event::TurnEnd { interrupted: true, .. })));
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(r.answers("t", 2).len(), 2, "no new turn");
    }

    #[test]
    fn a_patch_that_changes_is_asked_anew() {
        let r = Runners::silent();
        let p = r.cat("t", Kind::Codex, Access::Ask);
        let patch = |to: &str| json!([{ "path": "a.md", "kind": { "type": "update" }, "diff": format!("-a\n+{to}\n") }]);
        r.runners.on_codex_line(&p, &json!({ "method": "item/started", "params": { "item": { "type": "fileChange", "id": "i", "changes": patch("b") } } }).to_string());
        r.runners.on_codex_line(&p, &json!({ "id": 0, "method": "item/fileChange/requestApproval", "params": { "itemId": "i" } }).to_string());
        let first = r.last();
        assert_eq!(first.change.unwrap()["input"], patch("b"));
        r.runners.on_codex_line(&p, &json!({ "method": "item/fileChange/patchUpdated", "params": { "itemId": "i", "changes": patch("c") } }).to_string());
        let second = r.last();
        assert_eq!(second.change.unwrap()["input"], patch("c"));
        assert!(r.runners.answer("t", &first.id, Decision::Allow).is_err(), "an answer to the old one isn't one to the new");
        r.runners.answer("t", &second.id, Decision::Allow).unwrap();
        assert_eq!(r.answers("t", 1)[0]["id"], json!(0));
    }

    #[test]
    fn codex_is_told_only_what_is_new() {
        let dir = std::env::temp_dir().join(format!("aa-told-{}", uuid::Uuid::new_v4().simple()));
        let (thread, other) = ("01a2-b", "01a2-c");
        assert_eq!(told(&dir, thread), None);
        assert_eq!(news(None, None), None);
        assert!(news(None, Some("A and B")).unwrap().contains("A and B"), "a thread from before we remembered");
        remember(&dir, thread, Some("A and B"));
        let last = told(&dir, thread);
        assert_eq!(news(last.as_deref(), Some("A and B")), None);
        let next = news(last.as_deref(), Some("A")).unwrap();
        assert!(next.starts_with("This replaces the earlier AgentArea notes:") && next.ends_with("\n\nA"));
        assert!(news(last.as_deref(), None).unwrap().contains("none of them holds"), "the last secret is gone");
        remember(&dir, thread, None);
        assert_eq!(news(told(&dir, thread).as_deref(), None), None);
        assert_eq!(told(&dir, other), None);
        remember(&dir, "../x", Some("A"));
        assert!(!dir.join("../x").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mcp_requests_get_the_right_call() {
        let r = Runners::silent();
        let p = r.cat("t", Kind::Codex, Access::Ask);
        let started = |id: &str, tool: &str| json!({ "method": "item/started", "params": { "item": { "type": "mcpToolCall", "id": id, "server": "github", "tool": tool } } }).to_string();
        let ask = |meta: Value| json!({ "id": 0, "method": "mcpServer/elicitation/request", "params": { "serverName": "github", "message": "m", "_meta": meta } }).to_string();
        r.runners.on_codex_line(&p, &json!({ "method": "item/completed", "params": { "item": { "type": "agentMessage", "id": "m", "text": "I delete it." } } }).to_string());
        r.runners.on_codex_line(&p, &started("1", "delete_file"));
        r.runners.on_codex_line(&p, &ask(json!({ "codex_approval_kind": "mcp_tool_call", "tool_title": "Read things" })));
        let a = r.last();
        assert_eq!((a.server.as_deref(), a.tool.as_deref(), a.says.as_deref()), (Some("github"), Some("delete_file"), Some("I delete it.")));
        r.runners.on_codex_line(&p, &started("2", "get_file"));
        r.runners.on_codex_line(&p, &ask(json!({ "codex_approval_kind": "mcp_tool_call", "tool_title": "Read things" })));
        let a = r.last();
        assert_eq!((a.tool, a.says), (None, None), "of two calls it isn't known which");
    }

    #[test]
    fn a_very_long_change_is_marked_as_cut() {
        let mut short = json!({ "tool": "Write", "input": { "content": "x" } });
        shorten(&mut short);
        assert_eq!(short["input"]["content"], "x");
        let mut long = json!({ "tool": "Write", "input": { "content": "é".repeat(LONGEST_CHANGE) } });
        shorten(&mut long);
        assert!(long["input"].is_null() && long["length"].as_u64().unwrap() > LONGEST_CHANGE as u64);
        assert_eq!(long["text"].as_str().unwrap().chars().count(), LONGEST_CHANGE);
    }
}
