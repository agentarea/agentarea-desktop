//! What an agent may read without asking in a thread that carries text from
//! outside (a shared session, an event): its folder and the data folders the
//! user connected. Such text may ask for files the user never meant to show.
//!
//! Both CLIs hide the places where people keep files and open again what is
//! needed. Claude Code's file tools then refuse; its shell and Codex work in the
//! system's sandbox. To read more, the agent has to run a command outside the
//! sandbox, and that asks. "Full access" has no sandbox and no such limit.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// The same places Claude Code hides.
const PEOPLES: [&str; 8] = ["/Users", "/home", "/root", "/Volumes", "/mnt", "/media", "/run/media", "/srv"];

/// Installed tools and their downloads, and git's settings.
const TOOLS: [&str; 27] = [
    ".nvm", ".bun", ".volta", ".asdf", ".pyenv", ".rbenv", ".rustup", ".cargo/bin", ".cargo/registry", ".cargo/git", ".deno/bin", ".local/bin",
    ".local/share/mise", ".local/share/uv/python", ".local/share/uv/tools", ".local/share/pnpm", ".local/share/fnm", ".local/state/fnm_multishells", "Library/pnpm",
    "Library/Application Support/fnm", "go/bin", "go/pkg", "miniconda3", ".gitconfig", ".config/git/config", ".config/git/ignore",
    ".config/git/attributes",
];

/// Where such a tool may keep a login or a private address inside its own
/// folder; `*` is one name. Next to these, everything stays open.
const LOGINS: [&str; 18] = [
    // npm's settings for a whole Node installation
    ".nvm/versions/node/*/etc", ".volta/tools/image/node/*/etc", ".asdf/installs/nodejs/*/etc", ".local/share/mise/installs/node/*/etc",
    ".local/share/fnm/node-versions/*/installation/etc", "Library/Application Support/fnm/node-versions/*/installation/etc",
    ".local/share/pnpm/nodejs/*/etc", "Library/pnpm/nodejs/*/etc", ".bun/install/global/.npmrc", ".bun/install/global/bunfig.toml",
    // pip's and conda's
    ".pyenv/versions/*/pip.conf", ".asdf/installs/python/*/pip.conf", ".local/share/mise/installs/python/*/pip.conf", "miniconda3/pip.conf",
    "miniconda3/.condarc", "miniconda3/condarc", "miniconda3/etc",
    // addresses of private repositories, with the login in them
    "go/pkg/mod/cache/vcs",
];

/// The existing paths that `pattern` names under `home`.
fn matching(home: &Path, pattern: &str) -> Vec<PathBuf> {
    pattern.split('/').fold(vec![home.to_path_buf()], |found, part| {
        found
            .iter()
            .flat_map(|d| match part {
                "*" => children(d),
                _ => vec![d.join(part)],
            })
            .filter(|p| p.exists())
            .collect()
    })
}

fn children(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).collect()
}

/// `path` without `closed`: neither CLI can close something inside what is open.
fn around(path: PathBuf, closed: &[PathBuf]) -> Vec<PathBuf> {
    if closed.contains(&path) {
        return Vec::new();
    }
    if !closed.iter().any(|c| c.starts_with(&path)) {
        return vec![path];
    }
    children(&path).into_iter().flat_map(|p| around(p, closed)).collect()
}

/// Whether a git settings file has a login in it: a header, a password or token
/// in an address. Git then does without that file (`GIT_CONFIG_GLOBAL`).
fn has_login(file: &Path) -> bool {
    let Ok(text) = std::fs::read(file) else { return false };
    let text = String::from_utf8_lossy(&text).to_lowercase();
    // Anywhere, also in a comment or in a command a setting runs.
    let plain = text.contains("extraheader")
        || text.contains("password")
        || text.split("://").skip(1).any(|rest| rest.split(['/', '"', '\n', ' ']).next().is_some_and(|host| host.contains('@')));
    plain || text.lines().map(str::trim).filter(|l| !l.starts_with(['#', ';'])).any(|l| {
        let (name, value) = l.split_once('=').unwrap_or((l, ""));
        // `askpass` and `credential.helper` name a program.
        let secret = ["extraheader", "pass", "pwd", "token", "secret"].iter().any(|w| name.contains(w)) && !name.contains("askpass");
        let address = |v: &str| v.split("://").last().unwrap_or(v).split(['/', '"', ' ', '\t']).next().is_some_and(|host| host.contains('@'));
        // helper = "!f() { echo token=…; }; f"
        let command = value.trim().trim_start_matches('"').starts_with('!') && ["token", "secret", "passwd", "authorization"].iter().any(|w| value.contains(w));
        // [url "https://me:token@host/"], proxy = me:pass@host
        secret || command || (l.contains("://") && l.split("://").skip(1).any(address)) || (name.contains("proxy") && address(value.trim().trim_start_matches('"')))
    })
}

/// The user's git settings, if the agent may not see them.
pub fn hides_git_settings() -> bool {
    let home = home();
    [".gitconfig", ".config/git/config"].iter().any(|f| has_login(&home.join(f)))
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

fn tools(home: &Path) -> Vec<PathBuf> {
    let closed: Vec<PathBuf> = LOGINS.iter().flat_map(|l| matching(home, l)).collect();
    TOOLS.iter().map(|t| home.join(t)).filter(|p| p.exists() && !(p.is_file() && has_login(p))).flat_map(|p| around(p, &closed)).collect()
}

/// The repository's data when it lies outside `cwd`: the thread works in a
/// subfolder, or in a linked worktree.
fn git_dir(cwd: &Path) -> Option<PathBuf> {
    let git = cwd.is_absolute().then(|| cwd.ancestors())?
        .map(|d| d.join(".git"))
        .find(|g| g.exists())?;
    if git.is_dir() {
        return (git.parent() != Some(cwd)).then_some(git);
    }
    // A file may name any folder: only one that git made for this one counts.
    let text = std::fs::read_to_string(&git).ok()?;
    let named = git.parent()?.join(text.strip_prefix("gitdir:")?.trim()).canonicalize().ok()?;
    let kept = named.parent().filter(|d| d.ends_with(".git/worktrees") || d.ends_with(".git/modules"))?;
    let common = kept.parent()?;
    let ours = if kept.ends_with("worktrees") {
        let back = std::fs::read_to_string(named.join("gitdir")).ok()?;
        named.join(back.trim()).canonicalize().ok()? == git.canonicalize().ok()?
    } else {
        // A submodule lies inside the repository that keeps its data.
        git.starts_with(common.parent()?)
    };
    if !ours {
        return None;
    }
    (named.join("HEAD").is_file() && common.join("HEAD").is_file()).then(|| common.to_path_buf())
}

/// What stays readable besides the thread's folder. `data`: the folders the user connected.
pub fn readable(cwd: &Path, data: &[String]) -> Vec<PathBuf> {
    let real = cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf());
    let mut out = tools(&home());
    out.extend(git_dir(&real));
    for d in data.iter().map(Path::new) {
        out.push(d.to_path_buf());
        out.extend(d.canonicalize().ok().filter(|r| r != d));
    }
    out
}

/// Added to Claude's `--settings`.
pub fn claude(settings: &mut Value, readable: &[PathBuf]) {
    settings["permissions"]["blockReadsOutsideWorkingDirectories"] = json!(true);
    // No rule for commands and edits, in Ask either: the folder's settings aren't
    // read here, so what goes unasked is only what Claude's mode lets through (in
    // Ask, commands it knows to only read, in the folder). A rule would also hold
    // on after "Allow in this thread".
    settings["permissions"]["ask"] = json!(["mcp__agentarea_secrets", "Bash(dangerouslyDisableSandbox:true)"]);
    settings["sandbox"]["filesystem"] = json!({ "allowRead": readable });
}

/// Codex's `-c` values, in place of `sandbox_mode`: the two don't go together.
/// `program`: Codex starts itself again inside the sandbox.
pub fn codex(readable: &[PathBuf], program: &Path) -> [String; 2] {
    let own = program.ancestors().skip(1).filter(|d| d.file_name().is_some_and(|n| n.to_string_lossy().contains("codex") && n != ".codex")).last();
    let mut rules: Vec<(String, String)> = vec![(":root".into(), "\"read\"".into())];
    rules.extend(PEOPLES.iter().filter(|p| Path::new(p).exists()).map(|p| (p.to_string(), "\"deny\"".into())));
    rules.extend(readable.iter().map(PathBuf::as_path).chain(own.or(program.parent())).map(|p| (p.display().to_string(), "\"read\"".into())));
    rules.push((":tmpdir".into(), "\"write\"".into()));
    rules.push((":slash_tmp".into(), "\"write\"".into()));
    // As in Codex's own workspace mode: what sets up git and agents isn't written.
    rules.push((":workspace_roots".into(), r#"{"."="write",".git"="read",".codex"="read",".agents"="read"}"#.into()));
    let mut seen = std::collections::HashSet::new();
    let rules: Vec<String> = rules.into_iter().filter(|(p, _)| seen.insert(p.clone())).map(|(p, v)| format!("{}={v}", json!(p))).collect();
    [format!("permissions.thread={{filesystem={{{}}}}}", rules.join(",")), "default_permissions=\"thread\"".into()]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tools_logins_stay_closed() {
        let home = std::env::temp_dir().join(format!("aa-tools-{}", uuid::Uuid::new_v4().simple()));
        let logins = [
            ".local/share/uv/credentials/c.toml", ".nvm/versions/node/v24/etc/npmrc", ".pyenv/versions/3/pip.conf", "miniconda3/.condarc",
            "go/pkg/mod/cache/vcs/x/config", ".gitconfig",
        ];
        let open = [
            ".local/share/uv/python/p/bin/python3", ".nvm/nvm.sh", ".nvm/versions/node/v24/bin/node", ".nvm/versions/node/v22/bin/node", ".pyenv/versions/3/bin/python",
            "miniconda3/bin/conda", "go/pkg/mod/cache/download/m", "go/pkg/mod/a/a.go", ".cargo/registry/src/a", ".config/git/config",
        ];
        for f in logins.iter().chain(&open) {
            std::fs::create_dir_all(home.join(f).parent().unwrap()).unwrap();
            std::fs::write(home.join(f), "[user]\nemail = a@b.c\n[url \"https://github.com/\"]\ninsteadOf = gh:\n").unwrap();
        }
        std::fs::write(home.join(".gitconfig"), "[url \"https://me:tok@github.com/\"]\ninsteadOf = https://github.com/\n").unwrap();
        for (text, login) in [
            ("[github]\ntoken = abc", true), ("[sendemail]\nsmtpPass = abc", true), ("[http]\nproxy = me:pw@proxy:80", true),
            ("[http]\nextraHeader = Authorization: x", true), ("[http \"https://a.b\"]\nproxy = http://me:pw@proxy", true),
            ("[user]\nemail = a@b.c\n[url \"git@github.com:\"]\ninsteadOf = https://github.com/\n[core]\naskPass = /usr/bin/x\n[credential]\nhelper = osxkeychain", false),
            ("[http]\nproxy = http://proxy:80\n# token = x", false),
            ("[credential \"https://github.com\"]\n\thelper = \"!f() { echo username=me; echo password=ghp_abc; }; f\"", true),
            ("[credential]\n\thelper = !echo password=ghp_abc", true),
            ("[credential]\n\thelper = \"!f() { echo username=me; \\\necho password=ghp_abc; }; f\"", true),
            ("[alias]\n\tup = !curl --user-password me:pw host", true),
            ("[alias]\n\tx = !curl -H 'PRIVATE-TOKEN: glpat-abc' https://h/", true),
            ("[http]\n# password = hunter2", true), ("# [url \"https://me:tok@github.com/\"]", true),
            ("[credential]\n\thelper = store --file ~/.gc\n\thelper = !/opt/homebrew/bin/gh auth git-credential", false),
        ] {
            std::fs::write(home.join("settings"), text).unwrap();
            assert_eq!(has_login(&home.join("settings")), login, "{text}");
        }
        let list = tools(&home);
        let seen = |f: &str| list.iter().any(|d| home.join(f).starts_with(d));
        assert_eq!(logins.iter().filter(|f| seen(f)).collect::<Vec<_>>(), Vec::<&&str>::new());
        assert_eq!(open.iter().filter(|f| !seen(f)).collect::<Vec<_>>(), Vec::<&&str>::new());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn only_a_real_worktree_opens_another_folder() {
        let dir = std::env::temp_dir().canonicalize().unwrap().join(format!("aa-reach-{}", uuid::Uuid::new_v4().simple()));
        let put = |p: &str, s: &str| {
            std::fs::create_dir_all(dir.join(p).parent().unwrap()).unwrap();
            std::fs::write(dir.join(p), s).unwrap();
        };
        put("repo/.git/HEAD", "x");
        put("repo/.git/worktrees/w/HEAD", "x");
        put("repo/sub/a", "");
        put("w/.git", &format!("gitdir: {}\n", dir.join("repo/.git/worktrees/w").display()));
        put("repo/.git/worktrees/w/gitdir", &format!("{}\n", dir.join("w/.git").display()));
        put("rel/.git", "gitdir: ../repo/.git/worktrees/rel\n");
        put("repo/.git/worktrees/rel/HEAD", "x");
        put("repo/.git/worktrees/rel/gitdir", "../../../../rel/.git\n");
        put("repo/.git/modules/m/HEAD", "x");
        put("repo/m/.git", "gitdir: ../.git/modules/m\n");
        put("thief/.git", &format!("gitdir: {}\n", dir.join("repo/.git/worktrees/w").display()));
        put("thief2/.git", "gitdir: ../repo/.git/modules/m\n");
        put("secret/HEAD", "x");
        put("bad/.git", &format!("gitdir: {}\n", dir.join("secret").display()));
        assert_eq!(git_dir(&dir.join("repo")), None);
        assert_eq!(git_dir(&dir.join("repo/sub")), Some(dir.join("repo/.git")));
        assert_eq!(git_dir(&dir.join("w")), Some(dir.join("repo/.git")));
        assert_eq!(git_dir(&dir.join("rel")), Some(dir.join("repo/.git")));
        assert_eq!(git_dir(&dir.join("repo/m")), Some(dir.join("repo/.git")));
        for hostile in ["bad", "thief", "thief2"] {
            assert_eq!(git_dir(&dir.join(hostile)), None, "{hostile}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
