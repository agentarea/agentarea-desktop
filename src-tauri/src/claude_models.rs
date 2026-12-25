//! The models Claude Code offers, as it lists them itself: names with their
//! versions, what an alias stands for now, and each one's thinking levels. It
//! says so when it is started, without asking a model anything.
//!
//! The same answer tells about the user's account. Only the models are taken
//! from it; neither the rest nor what the CLI prints goes to the page or a log.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

const PATIENCE: Duration = Duration::from_secs(20);
/// To end by itself, after an answer.
const GRACE: Duration = Duration::from_secs(1);
/// Of its output is read; the answer is around 50 KB.
const LONGEST: u64 = 4 << 20;

#[derive(Serialize, Debug, PartialEq)]
pub struct ClaudeModel {
    /// for `--model`; "default": none is given
    value: String,
    name: String,
    about: Option<String>,
    /// the full id `value` stands for today
    resolved: Option<String>,
    efforts: Vec<String>,
    /// an older one, shown apart
    more: bool,
}

fn parse(answer: &Value) -> Vec<ClaudeModel> {
    let models = answer["response"]["response"]["models"].as_array();
    let text = |v: &Value| v.as_str().filter(|s| !s.is_empty() && s.len() < 300).map(String::from);
    models
        .into_iter()
        .flatten()
        .filter_map(|m| {
            // One that can't be given to a thread isn't offered.
            let value = text(&m["value"]).filter(|v| !v.starts_with('-') && crate::check_name(v).is_ok())?;
            Some(ClaudeModel {
                name: text(&m["displayName"]).unwrap_or_else(|| value.clone()),
                about: text(&m["description"]),
                resolved: text(&m["resolvedModel"]),
                efforts: m["supportedEffortLevels"].as_array().into_iter().flatten().filter_map(text).filter(|e| crate::check_name(e).is_ok()).collect(),
                more: m["overflow"] == true,
                value,
            })
        })
        .collect()
}

/// Asks a CLI that is started for this only. Empty when it doesn't tell: an old
/// one, one that isn't there, or one that takes too long.
fn ask(program: &Path, dir: &Path, patience: Duration) -> Vec<ClaudeModel> {
    let child = Command::new(program)
        .args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"])
        // As for threads, nothing of the user's own setup.
        .args(["--strict-mcp-config", "--setting-sources", "", "--settings", r#"{"disableAllHooks":true}"#])
        .current_dir(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut child) = child else { return Vec::new() };
    let stdout = child.stdout.take().expect("piped stdout");
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout.take(LONGEST)).lines().map_while(Result::ok) {
            let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
            if msg["type"] == "control_response" {
                let _ = tx.send(parse(&msg));
                return;
            }
        }
    });
    if let Some(mut stdin) = child.stdin.take() {
        let _ = writeln!(stdin, "{}", json!({ "type": "control_request", "request_id": "1", "request": { "subtype": "initialize" } }));
        // Closed here: one that doesn't know the question has nothing to wait for.
    }
    let models = rx.recv_timeout(patience).unwrap_or_default();
    // One that answered may still be writing the user's own settings file.
    let end = Instant::now() + if models.is_empty() { Duration::ZERO } else { GRACE };
    while Instant::now() < end && matches!(child.try_wait(), Ok(None)) {
        std::thread::sleep(Duration::from_millis(10));
    }
    let _ = child.kill();
    let _ = child.wait();
    models
}

/// Empty: not known, and the page keeps to what it had.
#[tauri::command]
pub async fn claude_models(app: AppHandle) -> Vec<ClaudeModel> {
    let Ok(data) = app.path().app_data_dir() else { return Vec::new() };
    tauri::async_runtime::spawn_blocking(move || {
        // Always the same folder: the CLI remembers each one it was started in.
        let dir = data.join("claude-models");
        if std::fs::create_dir_all(&dir).is_err() {
            return Vec::new();
        }
        ask(&crate::cli_bin("claude"), &dir, PATIENCE)
    })
    .await
    .unwrap_or_default()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    /// What Claude Code 2.1.354 answered, some models left out and the account made up.
    const ANSWER: &str = r#"{"type":"control_response","response":{"subtype":"success","request_id":"1","response":{"commands":[{"name":"x"}],"account":{"email":"ann@example.com","organization":"Ann Ltd","subscriptionType":"max"},"stored_login_organization_uuid":"0f0f","pid":7,"models":[
        {"value":"default","resolvedModel":"claude-opus-5-6","displayName":"Default (recommended)","description":"Opus 5.6 · For complex work and everyday tasks","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},
        {"value":"opus","resolvedModel":"claude-opus-5-6","displayName":"Opus 5.6","description":"For complex work and everyday tasks","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},
        {"value":"claude-haiku-4-5-20251001","resolvedModel":"claude-haiku-4-5-20251001","displayName":"Haiku 4.5","description":"Fastest for quick answers","overflow":true,"supportsThinkingOff":true},
        {"value":"--resume","displayName":"Not a name"}]}}}"#;

    struct Cli(PathBuf);
    impl Cli {
        /// A CLI that does this.
        fn new(does: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("aa-claude-models-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("answer"), ANSWER.replace('\n', "")).unwrap();
            std::fs::write(dir.join("claude"), format!("#!/bin/bash\n{does}\n")).unwrap();
            std::fs::set_permissions(dir.join("claude"), std::fs::Permissions::from_mode(0o755)).unwrap();
            Self(dir)
        }
        fn ask(&self, patience: Duration) -> Vec<ClaudeModel> {
            ask(&self.0.join("claude"), &self.0, patience)
        }
        fn wrote(&self, file: &str) -> String {
            std::fs::read_to_string(self.0.join(file)).unwrap_or_default()
        }
    }
    impl Drop for Cli {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn takes_the_models_and_nothing_else() {
        let cli = Cli::new(r#"printf '%s\n' "$@" > args; cat > asked; echo 'not json'; echo '{"type":"system"}'; cat answer; echo; sleep 0.2; echo x > ended"#);
        let models = cli.ask(PATIENCE);
        assert_eq!(models.iter().map(|m| m.value.as_str()).collect::<Vec<_>>(), ["default", "opus", "claude-haiku-4-5-20251001"]);
        assert_eq!(models[0].resolved.as_deref(), Some("claude-opus-5-6"));
        assert_eq!((models[1].name.as_str(), models[1].efforts.len(), models[1].more), ("Opus 5.6", 5, false));
        assert_eq!((models[2].name.as_str(), models[2].efforts.len(), models[2].more), ("Haiku 4.5", 0, true));
        assert_eq!(cli.wrote("ended"), "x\n", "it was left to end by itself");
        let out = serde_json::to_string(&models).unwrap();
        assert!(!["ann", "Ann", "0f0f", "commands"].iter().any(|s| out.contains(s)), "{out}");
        let asked: Value = serde_json::from_str(&cli.wrote("asked")).unwrap();
        assert_eq!(asked["request"]["subtype"], "initialize");
        let args = cli.wrote("args");
        assert!(args.contains("--strict-mcp-config\n--setting-sources\n\n--settings\n{\"disableAllHooks\":true}\n"), "{args}");
    }

    #[test]
    fn an_old_cli_tells_nothing_and_isnt_waited_for() {
        for does in [
            "cat > /dev/null",
            "echo \"error: unknown option '--setting-sources'\" >&2; exit 1",
            r#"cat > /dev/null; echo '{"type":"control_response","response":{"subtype":"error","request_id":"1","error":"Unsupported"}}'"#,
            r#"cat > /dev/null; echo '{"type":"control_response","response":{"subtype":"success","request_id":"1","response":{"commands":[]}}}'"#,
        ] {
            let from = Instant::now();
            assert_eq!(Cli::new(does).ask(PATIENCE), [], "{does}");
            assert!(from.elapsed() < PATIENCE / 2, "{does}");
        }
        assert_eq!(ask(Path::new("/none/claude"), &std::env::temp_dir(), PATIENCE), []);
    }

    #[test]
    fn a_hanging_cli_is_ended() {
        let cli = Cli::new("echo $$ > pid; exec sleep 60");
        let from = Instant::now();
        assert_eq!(cli.ask(Duration::from_secs(1)), []);
        assert!(from.elapsed() < Duration::from_secs(10));
        let pid = cli.wrote("pid");
        assert!(!pid.trim().is_empty());
        assert!(!Command::new("/bin/kill").args(["-0", pid.trim()]).stderr(Stdio::null()).status().unwrap().success(), "still there");
    }

    /// The real one: `cargo test claude_models -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn the_installed_cli_answers() {
        let dir = Cli::new("");
        let models = ask(&crate::cli_bin("claude"), &dir.0, PATIENCE);
        println!("{}", models.iter().map(|m| format!("{} = {}", m.value, m.name)).collect::<Vec<_>>().join("\n"));
        assert!(models.iter().any(|m| m.value == "default" && m.resolved.is_some()));
    }
}
