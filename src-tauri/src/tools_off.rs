//! Skills and tools a local thread runs without (src/lib/toolsOff.ts), as CLI
//! flags. Nothing off = no flags: the CLI runs with what it has.
//!
//! Claude Code: skills via `skillOverrides` in `--settings`, built-in and MCP
//! tools via `--disallowedTools` (a denied tool is left out of the model's list).
//! Codex: skills via `skills.config`, MCP tools via `mcp_servers.<s>.disabled_tools`,
//! and the few built-ins it can drop through config or `--disable <feature>`.

use std::collections::BTreeMap;

use serde::Deserialize;

#[derive(Debug, Default, Clone, Deserialize, Hash)]
#[serde(default)]
pub struct ToolsOff {
    pub skills: Vec<String>,
    pub tools: Vec<String>,
    pub servers: Vec<String>,
    pub mcp: BTreeMap<String, Vec<String>>,
}

const MAX_ITEMS: usize = 4000;

/// Codex built-ins that can be dropped, and how.
const CODEX_BUILTINS: &[(&str, &[&str])] = &[
    ("web_search", &["-c", "web_search=\"disabled\""]),
    ("view_image", &["--disable", "view_image"]),
    ("image_generation", &["--disable", "image_generation"]),
    ("goals", &["--disable", "goals"]),
    ("sleep", &["--disable", "sleep_tool"]),
];

/// A server name: also a TOML key segment for Codex, so no dots.
fn server_name(v: &str) -> bool {
    !v.is_empty() && v.len() <= 128 && v.chars().all(|c| c.is_ascii_alphanumeric() || "_-".contains(c))
}

/// Tool names as MCP servers and the CLIs spell them.
fn tool_name(v: &str) -> bool {
    !v.is_empty() && v.len() <= 200 && v.chars().all(|c| c.is_ascii_alphanumeric() || "_-.".contains(c))
}

/// Skill names go into JSON / TOML strings, escaped; only control characters are refused.
fn skill_name(v: &str) -> bool {
    !v.is_empty() && v.len() <= 200 && !v.chars().any(char::is_control)
}

/// `mcp__<server>__<tool>`: Claude Code keeps only `[A-Za-z0-9_-]` in both parts.
fn claude_mcp(server: &str, tool: Option<&str>) -> String {
    let clean = |s: &str| s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect::<String>();
    match tool {
        Some(t) => format!("mcp__{}__{}", clean(server), clean(t)),
        None => format!("mcp__{}", clean(server)),
    }
}

impl ToolsOff {
    pub fn check(&self) -> Result<(), String> {
        let n = self.skills.len() + self.tools.len() + self.servers.len() + self.mcp.values().map(Vec::len).sum::<usize>();
        if n > MAX_ITEMS {
            return Err("too many tools switched off".into());
        }
        if let Some(s) = self.skills.iter().find(|s| !skill_name(s)) {
            return Err(format!("invalid skill name: {s:?}"));
        }
        if let Some(t) = self.tools.iter().chain(self.mcp.values().flatten()).find(|t| !tool_name(t)) {
            return Err(format!("invalid tool name: {t:?}"));
        }
        if let Some(s) = self.servers.iter().chain(self.mcp.keys()).find(|s| !server_name(s)) {
            return Err(format!("invalid server name: {s:?}"));
        }
        Ok(())
    }

    pub fn server_off(&self, name: &str) -> bool {
        self.servers.iter().any(|s| s == name)
    }

    /// Claude: `skillOverrides` for `--settings` (None when no skill is off).
    pub fn claude_skill_overrides(&self) -> Option<serde_json::Value> {
        (!self.skills.is_empty()).then(|| self.skills.iter().map(|s| (s.clone(), serde_json::json!("off"))).collect::<serde_json::Map<_, _>>().into())
    }

    /// Claude: deny rules for `--disallowedTools`.
    pub fn claude_denied(&self) -> Vec<String> {
        let mut out = self.tools.clone();
        out.extend(self.servers.iter().map(|s| claude_mcp(s, None)));
        for (server, tools) in self.mcp.iter().filter(|(s, _)| !self.server_off(s)) {
            out.extend(tools.iter().map(|t| claude_mcp(server, Some(t))));
        }
        out
    }

    /// Codex: `-c` / `--disable` arguments. `known(server)` says whether the
    /// server is configured for this process: a `-c` on any other name would
    /// define a half server and fail the start. Servers the app adds itself are
    /// left out by the caller instead of switched off here.
    pub fn codex_args(&self, known: impl Fn(&str) -> bool, app_server: impl Fn(&str) -> bool) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        if !self.skills.is_empty() {
            let entries: Vec<String> = self
                .skills
                .iter()
                .map(|s| format!("{{name={},enabled=false}}", serde_json::Value::String(s.clone())))
                .collect();
            out.extend(["-c".into(), format!("skills.config=[{}]", entries.join(","))]);
        }
        for t in &self.tools {
            if let Some((_, args)) = CODEX_BUILTINS.iter().find(|(name, _)| name == t) {
                out.extend(args.iter().map(|a| a.to_string()));
            }
        }
        for s in self.servers.iter().filter(|s| !app_server(s) && known(s)) {
            out.extend(["-c".into(), format!("mcp_servers.{s}.enabled=false")]);
        }
        for (s, tools) in self.mcp.iter().filter(|(s, t)| !t.is_empty() && !self.server_off(s) && known(s)) {
            let list = serde_json::to_string(tools).unwrap_or_else(|_| "[]".into());
            out.extend(["-c".into(), format!("mcp_servers.{s}.disabled_tools={list}")]);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn off() -> ToolsOff {
        ToolsOff {
            skills: vec!["pdf".into(), "team:review".into()],
            tools: vec!["WebFetch".into(), "web_search".into()],
            servers: vec!["agentarea_secrets".into()],
            mcp: BTreeMap::from([
                ("agentarea".into(), vec!["github__create_issue".into()]),
                ("agentarea_secrets".into(), vec!["use_secret".into()]),
            ]),
        }
    }

    #[test]
    fn nothing_off_passes_nothing() {
        let o = ToolsOff::default();
        assert!(o.check().is_ok());
        assert!(o.claude_skill_overrides().is_none());
        assert!(o.claude_denied().is_empty());
        assert!(o.codex_args(|_| true, |_| false).is_empty());
    }

    #[test]
    fn claude_flags() {
        let o = off();
        assert_eq!(o.claude_skill_overrides().unwrap(), serde_json::json!({ "pdf": "off", "team:review": "off" }));
        assert_eq!(
            o.claude_denied(),
            ["WebFetch", "web_search", "mcp__agentarea_secrets", "mcp__agentarea__github__create_issue"]
        );
    }

    #[test]
    fn codex_flags() {
        let o = off();
        let args = o.codex_args(|s| s == "agentarea" || s == "agentarea_secrets", |s| s.starts_with("agentarea"));
        assert_eq!(
            args,
            [
                "-c",
                r#"skills.config=[{name="pdf",enabled=false},{name="team:review",enabled=false}]"#,
                "-c",
                "web_search=\"disabled\"",
                "-c",
                r#"mcp_servers.agentarea.disabled_tools=["github__create_issue"]"#,
            ]
        );
        // a server not configured gets no -c (it would be half-defined)
        let stray = ToolsOff { servers: vec!["gone".into()], mcp: BTreeMap::from([("gone".into(), vec!["x".into()])]), ..Default::default() };
        assert!(stray.codex_args(|_| false, |_| false).is_empty());
    }

    #[test]
    fn refuses_names_that_could_escape() {
        let bad = |f: fn(&mut ToolsOff)| {
            let mut o = ToolsOff::default();
            f(&mut o);
            o.check().is_err()
        };
        assert!(bad(|o| o.tools.push("Bash Write".into())));
        assert!(bad(|o| o.servers.push("a.b".into())));
        assert!(bad(|o| o.servers.push("a=1".into())));
        assert!(bad(|o| { o.mcp.insert("ok".into(), vec!["x,y".into()]); }));
        assert!(bad(|o| o.skills.push("a\nb".into())));
        assert!(!bad(|o| o.skills.push("superpowers:brainstorming".into())));
    }
}
