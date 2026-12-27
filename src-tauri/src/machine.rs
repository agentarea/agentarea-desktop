//! This Mac as the user's personal machine in an AgentArea workspace: the
//! platform's `agentarea dataplane --personal` kept running as a child, so tasks
//! the user writes in AgentArea are done by the CLIs signed in here.
//!
//! One process per scope (deployment, workspace and account), each with a folder
//! of its own under `machine/` in the app data, private to the user:
//!
//! - `state/`: the machine's key, which the binary keeps after its first start;
//! - `harness/`: where the binary keeps the CLIs' profiles;
//! - `folders.json`: the folders threads work in, by a random key. AgentArea is
//!   told the key only.
//!
//! The join token is given in a 0600 file, removed as soon as the machine has
//! joined or exited. What the process does is read from its log.

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::local_mcp::{child_path, kill};

/// Where the platform's binary is. It is too big to ship with the app, and the
/// platform's releases don't carry it yet.
const BIN_ENV: &str = "AGENTAREA_BIN";
const CLIS: [&str; 2] = ["claude", "codex"];
/// How long a stopped machine has to end its CLIs before it is killed.
const STOP_GRACE: Duration = Duration::from_secs(5);
const TICK: Duration = Duration::from_millis(100);
const RETRY_CAP: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, Serialize)]
pub struct Status {
    /// "off" | "starting" | "connected" | "failed"
    state: &'static str,
    reason: Option<String>,
    /// It has a key of its own: starting it needs no join token.
    joined: bool,
    machine_id: Option<String>,
    /// Why it can't be started here at all.
    unavailable: Option<String>,
}

#[derive(Clone, Serialize)]
struct StatusEvent {
    scope: String,
    status: Status,
}

type Sink = Arc<dyn Fn(&str, Status) + Send + Sync>;

struct Setup {
    bin: PathBuf,
    api: String,
    dir: PathBuf,
    /// The CLIs found here, by name, with their folders.
    clis: Vec<(&'static str, PathBuf)>,
    retry: Duration,
}

struct Machine {
    setup: Setup,
    stop: AtomicBool,
    /// Its thread has ended: nothing runs and nothing will be started again.
    done: AtomicBool,
    /// Present until reaped, so its pid is never someone else's.
    child: Mutex<Option<Child>>,
    seen: Mutex<(&'static str, Option<String>)>,
}

pub struct Machines {
    running: Mutex<HashMap<String, Arc<Machine>>>,
    sink: Sink,
}

fn private_dir(dir: &Path) -> Result<(), String> {
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    b.create(dir).map_err(|e| format!("machine folder: {e}"))
}

/// Write a file only this user can read, whole or not at all.
fn put(path: &Path, contents: &str) -> Result<(), String> {
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    opts.open(&tmp)
        .and_then(|mut f| f.write_all(contents.as_bytes()).and_then(|_| f.sync_all()))
        .and_then(|_| std::fs::rename(&tmp, path))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("{}: {e}", path.file_name().unwrap_or_default().to_string_lossy())
        })
}

fn state_file(dir: &Path) -> PathBuf {
    dir.join("state/dataplane.json")
}

fn join_file(dir: &Path) -> PathBuf {
    dir.join("join-token")
}

fn machine_id(dir: &Path) -> Option<String> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(state_file(dir)).ok()?).ok()?;
    v["id"].as_str().map(String::from)
}

/// The `agentarea` process an app left behind when it was killed still runs the
/// user's CLIs: end it. One whose app is alive is left alone.
fn clear_leftover(dir: &Path) -> Result<(), String> {
    let pid_file = dir.join("pid");
    let Some(pid) = std::fs::read_to_string(&pid_file).ok().and_then(|s| s.trim().parse::<i32>().ok()).filter(|p| *p > 1) else {
        return Ok(());
    };
    let ours = || {
        let out = Command::new("/bin/ps").args(["-ww", "-o", "ppid=,command=", "-p", &pid.to_string()]).output().ok()?;
        let line = String::from_utf8_lossy(&out.stdout).trim().to_string();
        line.contains(&*dir.to_string_lossy()).then(|| line.starts_with("1 "))
    };
    match ours() {
        None => {}
        Some(false) => return Err("Another AgentArea Desktop is already running this Mac's machine".into()),
        Some(true) => {
            let _ = signal(pid, 15);
            let until = Instant::now() + STOP_GRACE;
            while ours().is_some() && Instant::now() < until {
                std::thread::sleep(TICK);
            }
            if ours().is_some() {
                let _ = signal(-pid, 9);
            }
        }
    }
    let _ = std::fs::remove_file(&pid_file);
    Ok(())
}

fn signal(pid: i32, sig: i32) -> i32 {
    unsafe { kill(pid, sig) }
}

impl Machine {
    fn status(&self) -> Status {
        let (state, reason) = self.seen.lock().map(|s| s.clone()).unwrap_or(("failed", None));
        let id = machine_id(&self.setup.dir);
        Status { state, reason, joined: id.is_some(), machine_id: id, unavailable: None }
    }

    fn command(&self) -> Command {
        let s = &self.setup;
        let mut cmd = Command::new(&s.bin);
        cmd.args(["dataplane", "--api", &s.api, "--personal", "--role", "harness"]);
        for (cli, _) in &s.clis {
            cmd.args(["--harness", cli]);
        }
        cmd.arg("--state-dir").arg(s.dir.join("state"));
        cmd.arg("--harness-dir").arg(s.dir.join("harness"));
        cmd.arg("--folders").arg(s.dir.join("folders.json"));
        if join_file(&s.dir).exists() {
            cmd.arg("--join-file").arg(join_file(&s.dir));
        }
        let path: Vec<String> = s.clis.iter().map(|(_, dir)| dir.display().to_string()).chain([child_path(&s.bin)]).collect();
        cmd.env("PATH", path.join(":"))
            .env_remove("AGENTAREA_DATAPLANE_JOIN_TOKEN")
            // The user's shell must not take the sandbox off for a machine they didn't start.
            .env_remove("AGENTAREA_DATAPLANE_ALLOW_UNSANDBOXED")
            .current_dir(&s.dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
        cmd
    }

    fn start(&self) -> Result<mpsc::Receiver<String>, String> {
        let mut slot = self.child.lock().map_err(|_| "poisoned")?;
        if self.stop.load(Ordering::SeqCst) {
            return Err("stopped".into());
        }
        let mut child = self.command().spawn().map_err(|e| format!("Couldn't start agentarea: {e}"))?;
        let _ = put(&self.setup.dir.join("pid"), &child.id().to_string());
        let stderr = child.stderr.take().expect("piped stderr");
        *slot = Some(child);
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    return;
                }
            }
        });
        Ok(rx)
    }

    /// Whether the process has ended (and is reaped).
    fn ended(&self) -> bool {
        let Ok(mut slot) = self.child.lock() else { return true };
        if slot.as_mut().is_some_and(|c| matches!(c.try_wait(), Ok(None))) {
            return false;
        }
        *slot = None;
        true
    }

    /// One life of the process; why it ended.
    fn run_once(&self, report: &dyn Fn(&'static str, Option<String>)) -> String {
        let log = match self.start() {
            Ok(log) => log,
            Err(e) => return e,
        };
        let mut why = None;
        let mut hear = |line: String| match read_log(&line) {
            Some(Heard::State(state, reason)) => report(state, reason),
            Some(Heard::Exit(reason)) => why = why.take().or(Some(reason)),
            None => {}
        };
        loop {
            match log.recv_timeout(TICK) {
                Ok(line) => hear(line),
                Err(mpsc::RecvTimeoutError::Disconnected) => std::thread::sleep(TICK),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            if state_file(&self.setup.dir).exists() {
                let _ = std::fs::remove_file(join_file(&self.setup.dir));
            }
            if self.ended() {
                break;
            }
        }
        while let Ok(line) = log.recv_timeout(TICK) {
            hear(line);
        }
        let _ = std::fs::remove_file(join_file(&self.setup.dir));
        let _ = std::fs::remove_file(self.setup.dir.join("pid"));
        why.unwrap_or_else(|| "agentarea stopped unexpectedly".into())
    }

    /// Keep the process running until stopped, revoked, or it can't join.
    fn supervise(&self, report: &dyn Fn(&'static str, Option<String>)) {
        let mut delay = self.setup.retry;
        while !self.stop.load(Ordering::SeqCst) {
            let began = Instant::now();
            let why = self.run_once(report);
            if self.stop.load(Ordering::SeqCst) {
                break;
            }
            if why.contains("data plane revoked") {
                // The key is dead for good; with it gone only the user can join again.
                let _ = std::fs::remove_file(state_file(&self.setup.dir));
                return report("failed", Some("This Mac was removed from the workspace".into()));
            }
            report("failed", Some(why));
            if !state_file(&self.setup.dir).exists() {
                return;
            }
            if began.elapsed() > RETRY_CAP {
                delay = self.setup.retry;
            }
            let until = Instant::now() + delay;
            while Instant::now() < until && !self.stop.load(Ordering::SeqCst) {
                std::thread::sleep(TICK.min(delay));
            }
            delay = (delay * 2).min(RETRY_CAP);
        }
        report("off", None);
    }
}

enum Heard {
    State(&'static str, Option<String>),
    /// The process's last words.
    Exit(String),
}

fn read_log(line: &str) -> Option<Heard> {
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        let said = line.strip_prefix("agentarea: ")?;
        return Some(Heard::Exit(if said.starts_with("usage:") {
            "This agentarea binary can't run a personal machine; it needs a newer one".into()
        } else {
            said.chars().take(300).collect()
        }));
    };
    let error = v["error"].as_str().unwrap_or_default();
    match v["msg"].as_str()? {
        "data plane connected" => Some(Heard::State("connected", None)),
        "data plane socket ended; reconnecting" if error.contains("key refused") => {
            Some(Heard::State("failed", Some(format!("AgentArea refused this Mac: {error}"))))
        }
        "data plane socket ended; reconnecting" => Some(Heard::State("starting", Some(format!("Reconnecting: {error}")))),
        _ => None,
    }
}

impl Machines {
    pub fn new(sink: impl Fn(&str, Status) + Send + Sync + 'static) -> Machines {
        Machines { running: Mutex::default(), sink: Arc::new(sink) }
    }

    /// Tells the webview through `machine-status` events.
    pub fn emitting(app: AppHandle) -> Machines {
        Machines::new(move |scope, status| {
            let _ = app.emit("machine-status", StatusEvent { scope: scope.into(), status });
        })
    }

    fn get(&self, scope: &str) -> Option<Arc<Machine>> {
        self.running.lock().ok()?.get(scope).cloned()
    }

    fn start(&self, scope: &str, setup: Setup, join_token: Option<&str>) -> Result<Status, String> {
        let mut running = self.running.lock().map_err(|_| "poisoned")?;
        if let Some(m) = running.get(scope).filter(|m| !m.done.load(Ordering::SeqCst)) {
            return Ok(m.status());
        }
        if setup.clis.is_empty() {
            return Err("Neither Claude Code nor Codex was found on this Mac".into());
        }
        let dir = &setup.dir;
        for d in [dir.clone(), dir.join("state"), dir.join("harness")] {
            private_dir(&d)?;
        }
        clear_leftover(dir)?;
        let _ = std::fs::remove_file(join_file(dir));
        if !dir.join("folders.json").exists() {
            put(&dir.join("folders.json"), "{}")?;
        }
        if !state_file(dir).exists() {
            put(&join_file(dir), join_token.ok_or("This Mac hasn't joined the workspace")?)?;
        }
        let m = Arc::new(Machine {
            setup,
            stop: AtomicBool::new(false),
            done: AtomicBool::new(false),
            child: Mutex::new(None),
            seen: Mutex::new(("starting", None)),
        });
        running.insert(scope.into(), m.clone());
        let status = m.status();
        let (scope, sink) = (scope.to_string(), self.sink.clone());
        std::thread::spawn(move || {
            m.supervise(&|state, reason| {
                if let Ok(mut seen) = m.seen.lock() {
                    *seen = (state, reason);
                }
                sink(&scope, m.status());
            });
            m.done.store(true, Ordering::SeqCst);
        });
        Ok(status)
    }

    fn stop(&self, scope: &str) {
        if let Some(m) = self.running.lock().ok().and_then(|mut r| r.remove(scope)) {
            stop(&[m]);
        }
    }

    /// Called on app exit and sign-out.
    pub fn stop_all(&self) {
        let all: Vec<_> = self.running.lock().map(|mut r| r.drain().map(|(_, m)| m).collect()).unwrap_or_default();
        stop(&all);
    }
}

/// SIGTERM lets each end its CLIs; past the grace the whole group is killed.
fn stop(machines: &[Arc<Machine>]) {
    let tell = |sig: i32, group: bool| {
        for m in machines {
            m.stop.store(true, Ordering::SeqCst);
            if let Some(c) = m.child.lock().ok().as_ref().and_then(|c| c.as_ref()) {
                let pid = c.id() as i32;
                signal(if group { -pid } else { pid }, sig);
            }
        }
    };
    let done = |grace: Duration| {
        let until = Instant::now() + grace;
        while !machines.iter().all(|m| m.done.load(Ordering::SeqCst)) {
            if Instant::now() > until {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        true
    };
    tell(15, false);
    if !done(STOP_GRACE) {
        tell(9, true);
        done(Duration::from_secs(1));
    }
}

/// The key AgentArea knows `path` by, kept in `folders.json` for the machine to
/// resolve. `key` is what the thread used before, if it did.
fn folder_key(dir: &Path, path: &Path, key: Option<String>) -> Result<String, String> {
    static WRITING: Mutex<()> = Mutex::new(());
    let _one = WRITING.lock().map_err(|_| "poisoned")?;
    let path = path.canonicalize().map_err(|e| format!("The thread's folder: {e}"))?;
    if !path.is_dir() {
        return Err("The thread's folder is not a folder".into());
    }
    let path = path.to_str().ok_or("The thread's folder has a name that is not text")?.to_string();
    let file = dir.join("folders.json");
    let mut folders: BTreeMap<String, String> = match std::fs::read_to_string(&file) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("folders.json: {e}"))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(e) => return Err(format!("folders.json: {e}")),
    };
    let key = key
        .filter(|k| k.len() == 32 && k.chars().all(|c| c.is_ascii_hexdigit()) && folders.get(k).is_none_or(|p| *p == path))
        .unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
    if folders.get(&key) != Some(&path) {
        folders.insert(key.clone(), path);
        private_dir(dir)?;
        put(&file, &serde_json::to_string(&folders).map_err(|e| e.to_string())?)?;
    }
    Ok(key)
}

fn scope_dir(app: &AppHandle, scope: &str) -> Result<PathBuf, String> {
    let hash = ring::digest::digest(&ring::digest::SHA256, scope.as_bytes());
    let name: String = hash.as_ref().iter().take(8).map(|b| format!("{b:02x}")).collect();
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("machine").join(name))
}

fn binary() -> Result<PathBuf, String> {
    let bin = std::env::var_os(BIN_ENV).filter(|v| !v.is_empty()).map(PathBuf::from).ok_or_else(|| {
        format!("It needs the agentarea program, which can't be downloaded from here yet. Set {BIN_ENV} to its path.")
    })?;
    if bin.is_absolute() && bin.is_file() {
        Ok(bin)
    } else {
        Err(format!("There is no agentarea program at {}", bin.display()))
    }
}

/// The CLIs installed here, with the folder each is in: the binary finds them by name on PATH.
fn installed() -> Vec<(&'static str, PathBuf)> {
    CLIS.into_iter()
        .filter_map(|name| {
            let bin = crate::cli_bin(name);
            let found = bin.is_absolute() && bin.is_file() && bin.file_name().is_some_and(|f| f == name);
            let dir = if found {
                bin.parent().map(PathBuf::from)
            } else {
                std::env::split_paths(&std::env::var_os("PATH")?).find(|d| d.join(name).is_file())
            };
            Some((name, dir?))
        })
        .collect()
}

#[tauri::command]
pub async fn machine_status(app: AppHandle, scope: String) -> Result<Status, String> {
    let dir = scope_dir(&app, &scope)?;
    blocking(move || {
        let mut status = app.state::<Machines>().get(&scope).map(|m| m.status()).unwrap_or_else(|| {
            let id = machine_id(&dir);
            Status { state: "off", reason: None, joined: id.is_some(), machine_id: id, unavailable: None }
        });
        status.unavailable = binary().err();
        status
    })
    .await
}

/// Start the scope's machine; `join_token` is needed until it has joined.
#[tauri::command]
pub async fn machine_start(app: AppHandle, scope: String, api: String, join_token: Option<String>) -> Result<Status, String> {
    let setup = Setup { bin: binary()?, api, dir: scope_dir(&app, &scope)?, clis: installed(), retry: Duration::from_secs(1) };
    blocking(move || app.state::<Machines>().start(&scope, setup, join_token.as_deref())).await?
}

#[tauri::command]
pub async fn machine_stop(app: AppHandle, scope: String) -> Result<(), String> {
    blocking(move || app.state::<Machines>().stop(&scope)).await
}

#[tauri::command]
pub async fn machine_stop_all(app: AppHandle) -> Result<(), String> {
    blocking(move || app.state::<Machines>().stop_all()).await
}

/// Stop the machine and drop its key and its folders: it is no longer in the workspace.
#[tauri::command]
pub async fn machine_forget(app: AppHandle, scope: String) -> Result<(), String> {
    let dir = scope_dir(&app, &scope)?;
    blocking(move || {
        app.state::<Machines>().stop(&scope);
        for f in [state_file(&dir), dir.join("folders.json")] {
            match std::fs::remove_file(&f) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("forget this machine: {e}")),
                _ => {}
            }
        }
        Ok(())
    })
    .await?
}

#[tauri::command]
pub async fn machine_folder(app: AppHandle, scope: String, path: String, key: Option<String>) -> Result<String, String> {
    let dir = scope_dir(&app, &scope)?;
    blocking(move || folder_key(&dir, Path::new(&path), key)).await?
}

async fn blocking<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job).await.map_err(|e| e.to_string())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const TOKEN: &str = "aadpm_secret";

    struct Rig {
        dir: PathBuf,
        bin: PathBuf,
        machines: Machines,
        heard: mpsc::Receiver<Status>,
    }

    /// `script` stands in for the binary; `$STATE` and `$JOIN` are its files.
    fn rig(script: &str) -> Rig {
        let root = std::env::temp_dir().join(format!("aa-machine-{}", uuid::Uuid::new_v4().simple()));
        let dir = root.join("m");
        std::fs::create_dir_all(&root).unwrap();
        let bin = root.join("agentarea");
        let head = format!("#!/bin/sh\nD='{}'\nSTATE=$D/state/dataplane.json\nJOIN=$D/join-token\necho run >> $D/runs\n", dir.display());
        std::fs::write(&bin, head + script).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let (tx, heard) = mpsc::channel();
        let tx = Mutex::new(tx);
        let machines = Machines::new(move |_, s| drop(tx.lock().unwrap().send(s)));
        Rig { dir, bin, machines, heard }
    }

    impl Rig {
        fn start(&self, token: Option<&str>) -> Result<Status, String> {
            let clis = vec![("claude", PathBuf::from("/x/bin")), ("codex", PathBuf::from("/y/bin"))];
            let setup = Setup { bin: self.bin.clone(), api: "https://api.test".into(), dir: self.dir.clone(), clis, retry: Duration::from_millis(50) };
            self.machines.start("s", setup, token)
        }

        fn wait(&self, state: &str) -> Status {
            let until = Instant::now() + Duration::from_secs(10);
            loop {
                let s = self.heard.recv_timeout(until.saturating_duration_since(Instant::now())).unwrap_or_else(|_| panic!("never {state}"));
                if s.state == state {
                    return s;
                }
            }
        }

        fn read(&self, name: &str) -> String {
            std::fs::read_to_string(self.dir.join(name)).unwrap_or_default()
        }

        fn runs(&self) -> usize {
            self.read("runs").lines().count()
        }
    }

    impl Drop for Rig {
        fn drop(&mut self) {
            self.machines.stop_all();
            let _ = std::fs::remove_dir_all(self.dir.parent().unwrap());
        }
    }

    const JOIN: &str = "[ -f $JOIN ] && { ls -l $JOIN > $D/mode; cat $JOIN > $D/token; echo '{\"id\":\"m1\"}' > $STATE; }\n";
    const CONNECT: &str = "echo '{\"msg\":\"data plane connected\"}' >&2\nexec sleep 60\n";

    #[test]
    fn joins_by_a_private_file_and_stops() {
        let r = rig(&format!("echo \"$@\" > $D/args\nps -o pid= -p $$ > $D/me\n{JOIN}{CONNECT}"));
        assert_eq!(r.start(Some(TOKEN)).unwrap().state, "starting");
        let s = r.wait("connected");
        assert_eq!((s.joined, s.machine_id.as_deref()), (true, Some("m1")));
        assert_eq!(r.read("token"), TOKEN);
        assert!(r.read("mode").starts_with("-rw-------"), "{}", r.read("mode"));
        let args = r.read("args");
        assert!(!args.contains(TOKEN) && args.contains("--personal --role harness --harness claude --harness codex"), "{args}");
        assert!(!args.contains("unsandboxed"));
        std::thread::sleep(TICK * 3);
        assert!(!join_file(&r.dir).exists());
        assert_eq!(std::fs::metadata(&r.dir).unwrap().permissions().mode() & 0o777, 0o700);

        // Starting it again is the same process.
        assert_eq!(r.start(None).unwrap().state, "connected");
        assert_eq!(r.runs(), 1);
        let pid: i32 = r.read("me").trim().parse().unwrap();
        r.machines.stop("s");
        assert_eq!(r.wait("off").machine_id.as_deref(), Some("m1"));
        assert_ne!(signal(pid, 0), 0);
        // The key is kept: no token this time.
        r.start(None).unwrap();
        r.wait("connected");
    }

    #[test]
    fn restarts_after_a_crash_but_not_when_it_never_joined() {
        let r = rig(&format!("{JOIN}[ $(wc -l < $D/runs) -lt 3 ] && {{ echo 'agentarea: boom' >&2; exit 1; }}\n{CONNECT}"));
        r.start(Some(TOKEN)).unwrap();
        assert_eq!(r.wait("failed").reason.as_deref(), Some("boom"));
        r.wait("connected");
        assert_eq!(r.runs(), 3);

        let r = rig("echo 'agentarea: join refused (401)' >&2\nexit 1\n");
        assert!(r.start(None).is_err());
        r.start(Some(TOKEN)).unwrap();
        let s = r.wait("failed");
        assert_eq!((s.reason.as_deref(), s.joined), (Some("join refused (401)"), false));
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(r.runs(), 1);
        assert!(!join_file(&r.dir).exists());
    }

    #[test]
    fn a_revoked_machine_loses_its_key() {
        let r = rig(&format!("{JOIN}echo 'agentarea: data plane key refused: data plane revoked: x' >&2\nexit 1\n"));
        r.start(Some(TOKEN)).unwrap();
        let s = r.wait("failed");
        assert!(!s.joined && s.reason.unwrap().contains("removed from the workspace"));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(r.runs(), 1);
        assert!(r.start(None).is_err());
    }

    #[test]
    fn ends_what_a_killed_app_left_running() {
        let r = rig("");
        private_dir(&r.dir).unwrap();
        let script = r.dir.join("machine.sh");
        std::fs::write(&script, "sleep 60; true\n").unwrap();
        let mut child = Command::new("/bin/sh").arg(&script).spawn().unwrap();
        put(&r.dir.join("pid"), &child.id().to_string()).unwrap();
        // Its parent is alive: another app's.
        assert!(r.start(Some(TOKEN)).is_err());
        assert!(matches!(child.try_wait(), Ok(None)));
        let _ = child.kill();
        let _ = child.wait();

        let out = Command::new("/bin/sh").arg("-c").arg(format!("/bin/sh '{}' >/dev/null 2>&1 & echo $!", script.display())).output().unwrap();
        let pid = String::from_utf8_lossy(&out.stdout).trim().to_string();
        put(&r.dir.join("pid"), &pid).unwrap();
        assert_eq!(signal(pid.parse().unwrap(), 0), 0);
        clear_leftover(&r.dir).unwrap();
        assert_ne!(signal(pid.parse().unwrap(), 0), 0);
        assert!(!r.dir.join("pid").exists());
    }

    #[test]
    fn reads_the_binarys_log() {
        let state = |line: &str| match read_log(line) {
            Some(Heard::State(s, r)) => (s, r.unwrap_or_default()),
            Some(Heard::Exit(r)) => ("exit", r),
            None => ("", String::new()),
        };
        assert_eq!(state(r#"{"level":"INFO","msg":"Harnesses ready"}"#).0, "");
        assert_eq!(state(r#"{"msg":"data plane socket ended; reconnecting","error":"EOF"}"#), ("starting", "Reconnecting: EOF".into()));
        assert_eq!(state(r#"{"msg":"data plane socket ended; reconnecting","error":"data plane key refused by x (401)"}"#).0, "failed");
        assert!(state("agentarea: usage: dataplane --api url").1.contains("newer"));
        assert_eq!(state("       dataplane --setup-codex").0, "");
    }

    #[test]
    fn folders_are_known_by_a_random_key() {
        let root = std::env::temp_dir().join(format!("aa-folders-{}", uuid::Uuid::new_v4().simple()));
        let (dir, shop, other) = (root.join("m"), root.join("shop"), root.join("other"));
        std::fs::create_dir_all(&shop).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let key = folder_key(&dir, &shop, None).unwrap();
        assert!(key.len() == 32 && !key.contains("shop"));
        assert_eq!(folder_key(&dir, &shop, Some(key.clone())).unwrap(), key);
        // A key never moves to another folder, and a second thread gets its own.
        assert_ne!(folder_key(&dir, &other, Some(key.clone())).unwrap(), key);
        assert_ne!(folder_key(&dir, &shop, None).unwrap(), key);
        assert!(folder_key(&dir, &root.join("gone"), None).is_err());
        let file = dir.join("folders.json");
        let saved: BTreeMap<String, String> = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!((saved.len(), saved[&key].clone()), (3, shop.canonicalize().unwrap().display().to_string()));
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        // An unreadable file is not replaced: it holds the folders of other threads.
        std::fs::write(&file, "{").unwrap();
        assert!(folder_key(&dir, &shop, None).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }
}
