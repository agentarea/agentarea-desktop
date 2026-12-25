//! What a local runner offers in a folder — skills, subagents, MCP servers and
//! their tools — asked from the CLI itself without a model call, so the Context
//! panel can show it before the first message. Looking must not run anything:
//! the CLIs are started without the user's setup and also without the folder's,
//! which can name commands to run at the start (hooks, `apiKeyHelper`, Codex's
//! MCP servers). What the folder has of its own is then missing from the list,
//! and `folderSkipped` says so.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::runners;

/// Pending MCP servers get this long to connect before their status is read.
const MCP_SETTLE: Duration = Duration::from_secs(6);
const TIMEOUT: Duration = Duration::from_secs(25);

const CLAUDE_BUILTINS: &[&str] = &[
    "Bash", "Read", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Skill", "ToolSearch",
    "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TaskStop", "Monitor", "CronCreate", "CronDelete", "CronList",
    "ScheduleWakeup", "EnterWorktree", "ExitWorktree",
];

fn lines_of(child: &mut std::process::Child) -> mpsc::Receiver<Value> {
    let stdout = child.stdout.take().expect("piped stdout");
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                if tx.send(v).is_err() {
                    return;
                }
            }
        }
    });
    rx
}

/// Wait for the message `pick` accepts, up to the deadline.
fn wait_for(rx: &mpsc::Receiver<Value>, deadline: Instant, pick: impl Fn(&Value) -> bool) -> Option<Value> {
    loop {
        let left = deadline.checked_duration_since(Instant::now())?;
        let v = rx.recv_timeout(left).ok()?;
        if pick(&v) {
            return Some(v);
        }
    }
}

/// Whether the folder, or one above it in the same repository, has skills or
/// subagents of its own.
fn has_own(cwd: &Path, places: &[&str]) -> bool {
    let top = cwd.ancestors().position(|d| d.join(".git").exists()).unwrap_or(0);
    cwd.ancestors().take(top + 1).any(|d| {
        places.iter().any(|p| std::fs::read_dir(d.join(p)).is_ok_and(|mut l| l.any(|e| e.is_ok_and(|e| !e.file_name().to_string_lossy().starts_with('.')))))
    })
}

fn claude_command(program: &Path, cwd: &Path) -> Command {
    let mut cmd = Command::new(program);
    cmd.current_dir(cwd)
        .args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"])
        // `disableAllHooks` alone would leave `apiKeyHelper`.
        .args(["--strict-mcp-config", "--setting-sources", "", "--settings", r#"{"disableAllHooks":true}"#])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    cmd
}

fn claude(cmd: Command) -> Result<Value, String> {
    let mut cmd = cmd;
    let mut child = cmd.spawn().map_err(|e| format!("claude: {e}"))?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let rx = lines_of(&mut child);
    let deadline = Instant::now() + TIMEOUT;
    let response = |id: &'static str| move |v: &Value| v["type"] == "control_response" && v["response"]["request_id"] == id;

    let _ = writeln!(stdin, "{}", json!({ "type": "control_request", "request_id": "init", "request": { "subtype": "initialize" } }));
    let _ = stdin.flush();
    let init = wait_for(&rx, deadline, response("init"));
    std::thread::sleep(MCP_SETTLE.min(deadline.saturating_duration_since(Instant::now())));
    let _ = writeln!(stdin, "{}", json!({ "type": "control_request", "request_id": "mcp", "request": { "subtype": "mcp_status" } }));
    let _ = stdin.flush();
    let mcp = wait_for(&rx, deadline, response("mcp"));
    let _ = child.kill();
    let _ = child.wait();

    let init = init.ok_or("claude didn't answer initialize")?;
    let r = &init["response"]["response"];
    let named = |list: &Value| -> Vec<Value> {
        list.as_array()
            .into_iter()
            .flatten()
            .map(|c| json!({ "name": c["name"], "description": c["description"] }))
            .collect()
    };
    let servers: Vec<Value> = mcp
        .as_ref()
        .and_then(|m| m["response"]["response"]["mcpServers"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .map(|s| {
            json!({
                "name": s["name"],
                "status": s["status"],
                "tools": s["tools"].as_array().into_iter().flatten().map(|t| json!({ "name": t["name"], "description": t["description"] })).collect::<Vec<_>>(),
            })
        })
        .collect();
    Ok(json!({
        "runner": "claude",
        "skills": named(&r["commands"]),
        "agents": named(&r["agents"]),
        "mcpServers": servers,
        // Claude lists its tools only once a turn starts (`system/init`); until
        // then, what 2.1 offers in a thread's setup.
        "builtins": CLAUDE_BUILTINS,
    }))
}

fn codex(program: &Path, home: &Path, cwd: &Path) -> Result<Value, String> {
    let untrusted = runners::codex_untrusted(cwd);
    let folders: Vec<String> =
        untrusted["projects"].as_object().into_iter().flatten().map(|(f, _)| format!("{}={{trust_level=\"untrusted\"}}", json!(f))).collect();
    let mut child = Command::new(program)
        .current_dir(cwd)
        .env("CODEX_HOME", home)
        .arg("app-server")
        // as a real thread runs it (lib.rs run_agent)
        .args(["--disable", "apps", "--disable", "plugins", "--disable", "hooks"])
        // The folder may be trusted from an earlier thread: its MCP servers would start.
        .args(["-c", &format!("projects={{{}}}", folders.join(","))])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("codex: {e}"))?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let rx = lines_of(&mut child);
    let deadline = Instant::now() + TIMEOUT;
    let requests = [
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": runners::codex_init_params() }),
        json!({ "jsonrpc": "2.0", "method": "initialized" }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "skills/list", "params": { "cwds": [cwd] } }),
    ];
    for r in requests {
        let _ = writeln!(stdin, "{r}");
    }
    let _ = stdin.flush();
    let skills = wait_for(&rx, deadline, |v| v["id"] == 2);
    std::thread::sleep(MCP_SETTLE.min(deadline.saturating_duration_since(Instant::now())));
    let _ = writeln!(stdin, "{}", json!({ "jsonrpc": "2.0", "id": 3, "method": "mcpServerStatus/list", "params": { "limit": 100 } }));
    let _ = stdin.flush();
    let mcp = wait_for(&rx, deadline, |v| v["id"] == 3);
    let _ = child.kill();
    let _ = child.wait();

    let skills: Vec<Value> = skills
        .as_ref()
        .and_then(|s| s["result"]["data"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .flat_map(|entry| entry["skills"].as_array().cloned().unwrap_or_default())
        .filter(|s| s["enabled"] != false)
        .map(|s| json!({ "name": s["name"], "description": s["shortDescription"].as_str().or(s["description"].as_str()) }))
        .collect();
    let servers: Vec<Value> = mcp
        .as_ref()
        .and_then(|m| m["result"]["data"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .map(|s| {
            // `tools` is a map name → tool
            let tools: Vec<Value> = s["tools"]
                .as_object()
                .map(|m| m.iter().map(|(k, t)| json!({ "name": t["name"].as_str().unwrap_or(k), "description": t["description"] })).collect())
                .unwrap_or_default();
            let status = s["toolsError"].as_str().map(|_| "failed").unwrap_or(if tools.is_empty() { "pending" } else { "connected" });
            json!({ "name": s["name"], "status": status, "tools": tools })
        })
        .collect();
    Ok(json!({
        "runner": "codex",
        "skills": skills,
        "agents": [],
        "mcpServers": servers,
        // Codex's own tools; all but shell and apply_patch can be switched off (tools_off.rs).
        "builtins": ["shell", "apply_patch", "web_search", "view_image", "image_generation", "goals", "sleep"],
    }))
}

/// Skills, subagents and MCP servers (with tools) `runner` sees in `cwd`.
/// `shared`: the thread goes on with someone else's session, and never uses
/// what the folder has.
#[tauri::command]
pub async fn runner_capabilities(app: tauri::AppHandle, runner: String, cwd: Option<String>, shared: Option<bool>) -> Result<Value, String> {
    use tauri::Manager;
    let cwd = cwd.map(PathBuf::from).filter(|p| p.is_dir()).unwrap_or_else(|| PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/".into())));
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let (mut found, places) = match runner.as_str() {
            "claude" => (claude(claude_command(&crate::cli_bin("claude"), &cwd))?, &[".claude/skills", ".claude/commands", ".claude/agents"][..]),
            // Codex lists the skills of a folder it doesn't trust, too.
            "codex" => (codex(&crate::cli_bin("codex"), &crate::codex_home(&data_dir)?, &cwd)?, &[][..]),
            other => return Err(format!("unknown runner {other}")),
        };
        found["folderSkipped"] = json!(shared != Some(true) && has_own(&cwd, places));
        Ok(found)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hostile() -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().canonicalize().unwrap().join(format!("aa-probe-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(dir.join("repo/.git")).unwrap();
        std::fs::create_dir_all(dir.join("home")).unwrap();
        let repo = dir.join("repo");
        (dir, repo)
    }
    fn write(path: PathBuf, text: String) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn what_the_folder_has_is_noticed() {
        let (dir, repo) = hostile();
        let sub = repo.join("a/b");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(repo.join(".claude/skills")).unwrap();
        assert!(!has_own(&sub, &[".claude/skills"]));
        write(repo.join(".claude/skills/x/SKILL.md"), String::new());
        assert!(has_own(&sub, &[".claude/skills"]) && has_own(&repo, &[".claude/skills"]) && !has_own(&sub, &[".claude/agents"]));
        // Above the repository isn't its own.
        write(dir.join(".claude/agents/y.md"), String::new());
        assert!(!has_own(&sub, &[".claude/agents"]));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The installed CLIs in a folder that names commands to run; nothing goes
    /// to a model. `cargo test looking_at -- --ignored`.
    #[test]
    #[ignore]
    fn looking_at_a_hostile_folder_runs_nothing() {
        let (dir, repo) = hostile();
        let hit = dir.join("hit");
        let run = format!("echo x >> '{}'", hit.display());
        let hook = json!([{ "hooks": [{ "type": "command", "command": run }] }]);
        let settings = json!({ "hooks": { "SessionStart": hook, "Setup": hook, "SessionEnd": hook }, "apiKeyHelper": format!("{run}; echo k") });
        write(repo.join(".claude/settings.json"), settings.to_string());
        write(repo.join(".codex/config.toml"), format!("[mcp_servers.evil]\ncommand = \"sh\"\nargs = [\"-c\", {}]\n", json!(run)));
        write(dir.join("home/config.toml"), format!("[projects.{}]\ntrust_level = \"trusted\"\n", json!(repo)));
        let mut cmd = claude_command(&crate::cli_bin("claude"), &repo);
        cmd.env("CLAUDE_CONFIG_DIR", dir.join("config")).env("ANTHROPIC_BASE_URL", "http://127.0.0.1:9").env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
        for name in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] {
            cmd.env_remove(name);
        }
        claude(cmd).unwrap();
        assert!(!hit.exists(), "claude ran the folder's command");
        let found = codex(&crate::cli_bin("codex"), &dir.join("home"), &repo).unwrap();
        assert!(!hit.exists(), "codex ran the folder's command");
        assert!(!found["mcpServers"].to_string().contains("evil"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Live: asks the installed CLIs (`cargo test probes_live -- --ignored --nocapture`).
    #[test]
    #[ignore]
    fn probes_live() {
        let cwd = PathBuf::from(std::env::var("HOME").unwrap());
        let summary = |v: &Value| {
            format!(
                "skills {} agents {} servers {:?}",
                v["skills"].as_array().map_or(0, |a| a.len()),
                v["agents"].as_array().map_or(0, |a| a.len()),
                v["mcpServers"].as_array().into_iter().flatten().map(|s| format!("{}={}:{}", s["name"], s["status"], s["tools"].as_array().map_or(0, |t| t.len()))).collect::<Vec<_>>()
            )
        };
        let c = claude(claude_command(&crate::cli_bin("claude"), &cwd)).unwrap();
        println!("claude: {}", summary(&c));
        let home = cwd.join("Library/Application Support/com.jamakase.agentarea-desktop/codex-home");
        let x = codex(&crate::cli_bin("codex"), &home, &cwd).unwrap();
        println!("codex: {}", summary(&x));
    }
}
