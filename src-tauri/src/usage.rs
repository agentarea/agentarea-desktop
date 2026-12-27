//! How much of the user's Claude and ChatGPT (Codex) subscription is left:
//! the 5-hour and weekly windows each CLI's account is limited by.
//!
//! - **Claude**: `GET api.anthropic.com/api/oauth/usage` — what Claude Code's
//!   own `/usage` reads — with Claude Code's OAuth token from its keychain item
//!   (`~/.claude/.credentials.json` off macOS). The token stays in this process;
//!   the UI gets percentages only.
//! - **Codex**: `account/rateLimits/read` on a short-lived `codex app-server`
//!   with the app's private CODEX_HOME (the user's own login).

use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

use crate::{keychain, runners};

#[derive(Serialize, Debug, PartialEq)]
pub struct Window {
    /// "5-hour", "Weekly", "Weekly · Opus", …
    pub label: String,
    pub used_percent: f64,
    /// When the window resets: unix seconds (Codex) or an RFC 3339 string (Claude).
    pub resets_at: Value,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Limits {
    /// `ok`; `signed_out`: the CLI isn't installed or signed in (nothing to show);
    /// `error`: it is, but the limits couldn't be read.
    pub state: &'static str,
    /// Subscription, as the provider names it: "max", "pro", "plus", …
    pub plan: Option<String>,
    pub windows: Vec<Window>,
    pub message: Option<String>,
}

impl Limits {
    fn signed_out(message: impl Into<String>) -> Limits {
        Limits { state: "signed_out", plan: None, windows: Vec::new(), message: Some(message.into()) }
    }
    fn error(message: impl Into<String>) -> Limits {
        Limits { state: "error", plan: None, windows: Vec::new(), message: Some(message.into()) }
    }
}

// ── Claude ─────────────────────────────────────────────────────────────────

const CLAUDE_USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_KEYCHAIN_SERVICE: &str = "Claude Code-credentials";

struct ClaudeLogin {
    token: String,
    plan: Option<String>,
    expired: bool,
}

fn claude_login() -> Result<Option<ClaudeLogin>, String> {
    let raw = if cfg!(target_os = "macos") {
        let user = std::env::var("USER").unwrap_or_default();
        keychain::get(CLAUDE_KEYCHAIN_SERVICE, &user)?
    } else {
        let home = std::env::var("HOME").unwrap_or_default();
        std::fs::read_to_string(Path::new(&home).join(".claude/.credentials.json")).ok()
    };
    Ok(raw.as_deref().and_then(parse_claude_login))
}

fn parse_claude_login(raw: &str) -> Option<ClaudeLogin> {
    let v: Value = serde_json::from_str(raw).ok()?;
    let o = &v["claudeAiOauth"];
    let token = o["accessToken"].as_str().filter(|t| !t.is_empty())?.to_string();
    let now_ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
    let expired = o["expiresAt"].as_f64().is_some_and(|at| at <= now_ms);
    Some(ClaudeLogin { token, plan: o["subscriptionType"].as_str().map(str::to_string), expired })
}

/// The windows in a `/api/oauth/usage` reply; ones the account doesn't have are null.
fn parse_claude_usage(v: &Value) -> Vec<Window> {
    [("five_hour", "5-hour"), ("seven_day", "Weekly"), ("seven_day_opus", "Weekly · Opus"), ("seven_day_sonnet", "Weekly · Sonnet")]
        .into_iter()
        .filter_map(|(key, label)| {
            let w = &v[key];
            let used = w["utilization"].as_f64()?;
            Some(Window { label: label.into(), used_percent: used, resets_at: w["resets_at"].clone() })
        })
        .collect()
}

#[tauri::command]
pub async fn claude_limits() -> Limits {
    let login = match tauri::async_runtime::spawn_blocking(claude_login).await {
        Ok(Ok(Some(l))) => l,
        Ok(Ok(None)) => return Limits::signed_out("Not signed in to Claude Code"),
        Ok(Err(e)) => return Limits::error(e),
        Err(e) => return Limits::error(e.to_string()),
    };
    if login.expired {
        // Claude Code refreshes it on its next run; we don't touch its login.
        return Limits { plan: login.plan, ..Limits::error("Claude sign-in needs a refresh: run a Claude thread") };
    }
    let client = match reqwest::Client::builder().timeout(Duration::from_secs(10)).build() {
        Ok(c) => c,
        Err(e) => return Limits::error(e.to_string()),
    };
    let res = client
        .get(CLAUDE_USAGE_URL)
        .bearer_auth(&login.token)
        .header("anthropic-beta", "oauth-2025-04-20")
        .header("user-agent", concat!("agentarea-desktop/", env!("CARGO_PKG_VERSION")))
        .send()
        .await;
    let res = match res {
        Ok(r) => r,
        Err(e) => return Limits { plan: login.plan, ..Limits::error(format!("Claude usage: {e}")) },
    };
    let status = res.status();
    if !status.is_success() {
        let msg = if status.as_u16() == 429 { "Claude usage: asked too often, try again later".into() } else { format!("Claude usage: HTTP {status}") };
        return Limits { plan: login.plan, ..Limits::error(msg) };
    }
    match res.json::<Value>().await {
        Ok(v) => Limits { state: "ok", plan: login.plan, windows: parse_claude_usage(&v), message: None },
        Err(e) => Limits { plan: login.plan, ..Limits::error(format!("Claude usage: {e}")) },
    }
}

// ── Codex ──────────────────────────────────────────────────────────────────

fn window_label(minutes: u64) -> String {
    match minutes {
        300 => "5-hour".into(),
        10080 => "Weekly".into(),
        1440 => "Daily".into(),
        m if m % 1440 == 0 => format!("{}-day", m / 1440),
        m if m % 60 == 0 => format!("{}-hour", m / 60),
        m => format!("{m}-minute"),
    }
}

fn codex_windows(limit: &Value, prefix: Option<&str>) -> Vec<Window> {
    ["primary", "secondary"]
        .into_iter()
        .filter_map(|k| {
            let w = &limit[k];
            let used = w["usedPercent"].as_f64()?;
            let label = window_label(w["windowDurationMins"].as_u64().unwrap_or(0));
            let label = match prefix {
                Some(p) => format!("{label} · {p}"),
                None => label,
            };
            Some(Window { label, used_percent: used, resets_at: w["resetsAt"].clone() })
        })
        .collect()
}

/// `account/rateLimits/read`'s result: the main `codex` limit, then any other
/// (per-model) limit the account has, named after it.
fn parse_codex_limits(result: &Value) -> Limits {
    let main = &result["rateLimits"];
    let mut windows = codex_windows(main, None);
    let main_id = main["limitId"].as_str().unwrap_or("codex");
    if let Some(by_id) = result["rateLimitsByLimitId"].as_object() {
        for (id, limit) in by_id.iter().filter(|(id, _)| id.as_str() != main_id) {
            let name = limit["limitName"].as_str().unwrap_or(id);
            windows.extend(codex_windows(limit, Some(name)));
        }
    }
    let plan = main["planType"].as_str().or(result["planType"].as_str()).map(str::to_string);
    Limits { state: "ok", plan, windows, message: None }
}

pub fn codex_limits_blocking(program: &Path, home: &Path) -> Limits {
    if !home.join("auth.json").exists() {
        return Limits::signed_out("Not signed in to Codex");
    }
    match runners::codex_rpc_once(program, home, "account/rateLimits/read", Value::Null) {
        Ok(result) => parse_codex_limits(&result),
        Err(e) if e.starts_with("codex: ") => Limits::signed_out(e),
        Err(e) => Limits::error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_usage_keeps_the_windows_the_account_has() {
        let v = json!({
            "five_hour": { "utilization": 8.0, "resets_at": "2026-12-13T03:29:59+00:00" },
            "seven_day": { "utilization": 1.0, "resets_at": "2026-12-19T19:59:59+00:00" },
            "seven_day_opus": null,
            "seven_day_sonnet": { "utilization": 40.5, "resets_at": null },
        });
        let w = parse_claude_usage(&v);
        assert_eq!(w.iter().map(|w| w.label.as_str()).collect::<Vec<_>>(), ["5-hour", "Weekly", "Weekly · Sonnet"]);
        assert_eq!(w[0].used_percent, 8.0);
        assert_eq!(w[0].resets_at, json!("2026-12-13T03:29:59+00:00"));
    }

    #[test]
    fn claude_login_from_keychain_json() {
        let l = parse_claude_login(r#"{"claudeAiOauth":{"accessToken":"t","expiresAt":1,"subscriptionType":"max"}}"#).unwrap();
        assert_eq!((l.token.as_str(), l.plan.as_deref(), l.expired), ("t", Some("max"), true));
        assert!(parse_claude_login(r#"{"claudeAiOauth":{"accessToken":""}}"#).is_none());
        assert!(parse_claude_login("not json").is_none());
    }

    #[test]
    fn codex_limits_name_the_windows() {
        let r = json!({
            "rateLimits": {
                "limitId": "codex", "planType": "plus",
                "primary": { "usedPercent": 0, "windowDurationMins": 300, "resetsAt": 1797133148 },
                "secondary": { "usedPercent": 1, "windowDurationMins": 10080, "resetsAt": 1797692418 },
            },
            "rateLimitsByLimitId": {
                "codex": { "limitId": "codex" },
                "codex_spark": { "limitId": "codex_spark", "limitName": "Spark",
                    "primary": { "usedPercent": 12.5, "windowDurationMins": 300, "resetsAt": 1 } },
            },
        });
        let l = parse_codex_limits(&r);
        assert_eq!(l.plan.as_deref(), Some("plus"));
        assert_eq!(l.windows.iter().map(|w| w.label.as_str()).collect::<Vec<_>>(), ["5-hour", "Weekly", "5-hour · Spark"]);
        assert_eq!(l.windows[1].resets_at, json!(1797692418));
    }

    #[test]
    fn window_labels() {
        assert_eq!(window_label(300), "5-hour");
        assert_eq!(window_label(10080), "Weekly");
        assert_eq!(window_label(4320), "3-day");
        assert_eq!(window_label(120), "2-hour");
    }
}
