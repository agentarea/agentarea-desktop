//! The git repository a thread works in, for sharing it (src/lib/share.ts):
//! where it stands, its uncommitted changes as a patch, and applying one that
//! came with a shared session.
//!
//! A repository's own config can name programs for git to run (fsmonitor,
//! filters, diff drivers, hooks), and the folder may hold anything. So git runs
//! with fixed arguments and no shell, every such setting is overridden, nothing
//! is fetched, and each call has a time and a size limit.
//!
//! git only reads here. What came from someone else is parsed, checked and put in
//! place by this file.

use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;

type R<T> = Result<T, String>;

const TIMEOUT: Duration = Duration::from_secs(20);
/// As MAX_PATCH in src/lib/share.ts.
const MAX_PATCH: usize = 512 << 10;
/// What came may be longer: hiding a secret can add characters.
const MAX_INCOMING: usize = 2 * MAX_PATCH;
const MAX_LIST: usize = 1 << 20;
const TOO_LONG: &str = "git had too much to say";

/// Settings that make git run a program or look elsewhere, as nothing.
const SAFE: [(&str, &str); 12] = [
    ("core.fsmonitor", "false"),
    ("core.hooksPath", if cfg!(windows) { "NUL" } else { "/dev/null" }),
    ("core.pager", "cat"),
    ("core.askPass", ""),
    ("core.sshCommand", "false"),
    ("core.protectHFS", "true"),
    ("core.protectNTFS", "true"),
    ("credential.helper", ""),
    ("diff.external", ""),
    ("diff.relative", "false"),
    // Names as they are, not `"\321\202.txt"`.
    ("core.quotePath", "false"),
    ("submodule.recurse", "false"),
];

fn git_bin() -> Option<PathBuf> {
    // On a Mac without the developer tools /usr/bin/git only opens a dialog
    // that offers to install them: look for the real ones.
    #[cfg(target_os = "macos")]
    let known = [
        "/opt/homebrew/bin/git",
        "/usr/local/bin/git",
        "/Library/Developer/CommandLineTools/usr/bin/git",
        "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
    ];
    #[cfg(not(target_os = "macos"))]
    let known: [&str; 0] = [];
    let name = if cfg!(windows) { "git.exe" } else { "git" };
    let path = std::env::var_os("PATH").unwrap_or_default();
    let on_path = std::env::split_paths(&path)
        .filter(|d| d.is_absolute() && !(cfg!(target_os = "macos") && d == Path::new("/usr/bin")))
        .map(|d| d.join(name));
    known.iter().map(PathBuf::from).chain(on_path).find(|p| p.is_file())
}

struct Git {
    bin: PathBuf,
    /// the repository's top folder
    root: PathBuf,
    /// settings of the repository's filters, turned off
    off: Vec<(OsString, &'static str)>,
}

impl Git {
    /// The repository `dir` is in; None without git or a repository. The home
    /// folder doesn't count: it may be one, but not the thread's.
    fn open(dir: &str) -> R<Option<Git>> {
        let dir = Path::new(dir);
        if !dir.is_absolute() {
            return Err("the folder is not an absolute path".into());
        }
        let Ok(dir) = dir.canonicalize() else { return Ok(None) };
        let home = std::env::var_os("HOME").and_then(|h| Path::new(&h).canonicalize().ok());
        let root = dir
            .ancestors()
            .take_while(|d| home.as_ref().is_none_or(|h| !h.starts_with(d)))
            .find(|d| d.join(".git").exists());
        let (Some(root), Some(bin)) = (root, git_bin()) else { return Ok(None) };
        let mut git = Git { bin, root: root.to_path_buf(), off: Vec::new() };
        // A filter is a program the repository names; there is no switch for all.
        let names = git.run(&["config", "--list", "--name-only", "-z"], None, MAX_LIST)?;
        for name in names.split(|b| *b == 0).filter(|n| n.starts_with(b"filter.")) {
            let value = match name.rsplit(|b| *b == b'.').next() {
                Some(b"clean" | b"smudge" | b"process") => "",
                Some(b"required") => "false",
                _ => continue,
            };
            git.off.push((os(name)?, value));
        }
        Ok(Some(git))
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(&self.bin);
        for (name, _) in std::env::vars_os() {
            if name.to_string_lossy().to_uppercase().starts_with("GIT_") {
                cmd.env_remove(name);
            }
        }
        cmd.args(["--no-pager", "--no-optional-locks"])
            .args(args)
            .current_dir(&self.root)
            // Said outright, so the config can't point at another folder.
            .env("GIT_DIR", self.root.join(".git"))
            .env("GIT_WORK_TREE", &self.root)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_TERMINAL_PROMPT", "0")
            // A partial clone would fetch what it lacks, by any program it names.
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("LC_ALL", "C");
        // By variables, not `-c`: a name with `=` in it would slip past that.
        let safe = SAFE.iter().map(|(k, v)| (OsStr::new(k), *v)).chain(self.off.iter().map(|(k, v)| (k.as_os_str(), *v)));
        let mut n = 0;
        for (key, value) in safe {
            cmd.env(format!("GIT_CONFIG_KEY_{n}"), key).env(format!("GIT_CONFIG_VALUE_{n}"), value);
            n += 1;
        }
        cmd.env("GIT_CONFIG_COUNT", n.to_string());
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000); // no console window
        cmd
    }

    fn run(&self, args: &[&str], input: Option<&[u8]>, max: usize) -> R<Vec<u8>> {
        limited(self.command(args), input, max, TIMEOUT)
    }

    /// Which of these the repository ignores: git's answer 1 is "none".
    fn ignored(&self, paths: &[&str]) -> R<Vec<String>> {
        let out = limited(self.command(&["check-ignore", "-z", "--stdin"]), Some(paths.join("\0").as_bytes()), MAX_LIST, TIMEOUT)?;
        Ok(out.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect())
    }

    /// One line, or None when git has no answer.
    fn line(&self, args: &[&str]) -> Option<String> {
        let out = self.run(args, None, 64 << 10).ok()?;
        let line = String::from_utf8(out).ok()?.lines().next()?.trim().to_string();
        (!line.is_empty()).then_some(line)
    }

    fn commit(&self) -> Option<String> {
        self.line(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
    }

    fn branch(&self) -> Option<String> {
        self.line(&["symbolic-ref", "--short", "--quiet", "HEAD"])
    }
}

#[cfg(unix)]
fn os(bytes: &[u8]) -> R<OsString> {
    Ok(std::os::unix::ffi::OsStrExt::from_bytes(bytes)).map(|s: &OsStr| s.to_os_string())
}
#[cfg(not(unix))]
fn os(bytes: &[u8]) -> R<OsString> {
    String::from_utf8(bytes.to_vec()).map(OsString::from).map_err(|_| "a setting's name can't be read".into())
}

/// Runs it to the end, or kills it at the time or size limit.
fn limited(mut cmd: Command, input: Option<&[u8]>, max: usize, timeout: Duration) -> R<Vec<u8>> {
    let one_is_none = cmd.get_args().any(|a| a == "check-ignore");
    let deadline = Instant::now() + timeout;
    let mut child = cmd
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("git didn't start: {e}"))?;
    if let (Some(mut stdin), Some(input)) = (child.stdin.take(), input.map(<[u8]>::to_vec)) {
        std::thread::spawn(move || drop(stdin.write_all(&input)));
    }
    let read = |from: Box<dyn Read + Send>, max: usize| {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut out = Vec::new();
            let done = from.take(max as u64 + 1).read_to_end(&mut out).map(|_| out);
            let _ = tx.send(done);
        });
        rx
    };
    let stdout = read(Box::new(child.stdout.take().expect("piped")), max);
    let stderr = read(Box::new(child.stderr.take().expect("piped")), 64 << 10);
    let result = (|| {
        let left = || deadline.saturating_duration_since(Instant::now());
        let out = stdout.recv_timeout(left()).map_err(|_| "git took too long")?.map_err(|e| e.to_string())?;
        if out.len() > max {
            return Err(TOO_LONG.to_string());
        }
        let said = stderr.recv_timeout(left()).map_err(|_| "git took too long")?.unwrap_or_default();
        loop {
            match child.try_wait().map_err(|e| e.to_string())? {
                Some(status) if status.success() || (one_is_none && status.code() == Some(1)) => return Ok(out),
                Some(_) => return Err(String::from_utf8_lossy(&said).trim().chars().take(600).collect()),
                None if left().is_zero() => return Err("git took too long".into()),
                None => std::thread::sleep(Duration::from_millis(5)),
            }
        }
    })();
    if result.is_err() {
        kill(&mut child);
    }
    result
}

fn kill(child: &mut std::process::Child) {
    // Still ours only while it hasn't been waited for.
    if matches!(child.try_wait(), Ok(None)) {
        #[cfg(unix)]
        let _ = Command::new("/bin/kill").args(["-KILL", "--", &format!("-{}", child.id())]).stderr(Stdio::null()).status();
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// The address without a login; None for one that says nothing to others (a
/// folder) or that runs a program (`ext::`).
fn public_remote(url: &str) -> Option<String> {
    let url = url.trim();
    if url.len() > 500 || url.starts_with('-') || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    if let Some((scheme, rest)) = url.split_once("://") {
        let scheme = scheme.to_ascii_lowercase();
        if !["https", "http", "ssh", "git"].contains(&scheme.as_str()) {
            return None;
        }
        let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
        let (login, host) = host.rsplit_once('@').map_or((None, host), |(l, h)| (Some(l), h));
        // ssh needs the name (`git@`); a password or a token goes.
        let login = login.filter(|_| scheme == "ssh").and_then(|l| l.split(':').next()).map(|l| format!("{l}@")).unwrap_or_default();
        let path = path.split(['?', '#']).next().unwrap_or_default();
        return (!host.is_empty()).then(|| format!("{scheme}://{login}{host}/{path}"));
    }
    // git@host:path
    let (host, path) = url.split_once(':')?;
    let plain = host.len() > 1 && host.chars().all(|c| c.is_ascii_alphanumeric() || "@.-_".contains(c));
    (plain && !path.starts_with(':')).then(|| url.to_string())
}

#[derive(Serialize, Debug, PartialEq, Default)]
pub struct RepoState {
    remote: Option<String>,
    branch: Option<String>,
    commit: Option<String>,
    /// whether the remote had the commit when it was last fetched or pushed to
    pushed: Option<bool>,
    changed: Vec<String>,
    /// files git doesn't track yet: never in the patch
    untracked: Vec<String>,
}

/// Which of the entries of `dir`, a real path, git ignores; none outside a repository.
pub(crate) fn ignored_in(dir: &Path, names: &[&str]) -> R<HashSet<String>> {
    let Some(git) = dir.to_str().map(Git::open).transpose()?.flatten() else { return Ok(HashSet::new()) };
    let Ok(below) = dir.strip_prefix(&git.root) else { return Ok(HashSet::new()) };
    // Never bare: a name could begin with what git reads as more than a name.
    let at = if below.as_os_str().is_empty() { "./".to_string() } else { format!("./{}/", below.to_string_lossy()) };
    let paths: Vec<String> = names.iter().map(|n| format!("{at}{n}")).collect();
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    if paths.is_empty() {
        return Ok(HashSet::new());
    }
    Ok(git.ignored(&paths)?.iter().filter_map(|p| p.strip_prefix(&at)).map(str::to_string).collect())
}

fn state(dir: &str) -> R<Option<RepoState>> {
    let Some(git) = Git::open(dir)? else { return Ok(None) };
    let remotes = git.run(&["remote"], None, 64 << 10)?;
    let remotes = String::from_utf8_lossy(&remotes).into_owned();
    let remote = remotes.lines().find(|r| *r == "origin").or(remotes.lines().next()).map(str::to_string);
    let commit = git.commit();
    let pushed = match (&remote, &commit) {
        (Some(r), Some(c)) => {
            let at = format!("refs/remotes/{r}/");
            Some(!git.run(&["for-each-ref", "--count=1", "--format=%(refname)", "--contains", c, &at], None, 64 << 10)?.is_empty())
        }
        _ => None,
    };
    let out = git
        .run(&["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal", "--ignore-submodules=all"], None, MAX_LIST)
        .map_err(|e| if e == TOO_LONG { "too many files have changed to list them".into() } else { e })?;
    let mut s = RepoState {
        remote: remote.and_then(|r| git.line(&["config", "--get", &format!("remote.{r}.url")])).and_then(|u| public_remote(&u)),
        branch: git.branch(),
        commit,
        pushed,
        ..Default::default()
    };
    for entry in out.split(|b| *b == 0).filter(|l| l.len() > 3) {
        let path = String::from_utf8_lossy(&entry[3..]).into_owned();
        if entry.starts_with(b"??") { &mut s.untracked } else { &mut s.changed }.push(path);
    }
    Ok(Some(s))
}

/// A changed file that isn't sent, and why.
#[derive(Serialize, Debug, PartialEq)]
pub struct LeftOut {
    path: String,
    why: &'static str,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OwnPatch {
    /// empty when every file was left out
    patch: String,
    left_out: Vec<LeftOut>,
}

const DIFF: [&str; 7] = ["diff", "HEAD", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative"];

/// Files whose content git changes on its way in, by the attributes here or at
/// the commit. The program that does it isn't run, and without it what it takes
/// out (secrets, often) would be in the patch.
fn filtered(git: &Git, paths: &[&str]) -> R<HashSet<String>> {
    let mut found = HashSet::new();
    let input = paths.join("\0");
    let args = ["check-attr", "-z", "--stdin", "filter", "working-tree-encoding"];
    let mut at_commit = args.to_vec();
    at_commit.insert(1, "--source=HEAD");
    for args in [&args[..], &at_commit] {
        let out = match git.run(args, Some(input.as_bytes()), 4 * MAX_LIST) {
            Ok(out) => out,
            // Before git 2.40: the files here say the same unless they changed.
            Err(_) if args.contains(&"--source=HEAD") && !paths.iter().any(|p| p.ends_with(".gitattributes")) => continue,
            Err(e) => return Err(format!("the filters of this repository can't be read: {e}")),
        };
        let fields: Vec<&[u8]> = out.split(|b| *b == 0).collect();
        for f in fields.chunks_exact(3).filter(|f| f[2] != b"unspecified" && f[2] != b"unset") {
            found.insert(String::from_utf8_lossy(f[0]).into_owned());
        }
    }
    Ok(found)
}

fn patch(dir: &str, commit: &str) -> R<OwnPatch> {
    let git = Git::open(dir)?.ok_or("the folder is no longer a git repository")?;
    if git.commit().as_deref() != Some(commit) {
        return Err("the repository moved to another commit; open this again".into());
    }
    let list = |how: &str| {
        let args = [&DIFF[..], &[how, "-z", "--no-abbrev", "--ignore-submodules=all", "--"]].concat();
        git.run(&args, None, MAX_LIST).map_err(|e| if e == TOO_LONG { "too many files have changed".to_string() } else { e })
    };
    let (raw, counts) = (list("--raw")?, list("--numstat")?);
    // Left out by both lists: what isn't text has no line counts.
    let binary: HashSet<&[u8]> = counts.split(|b| *b == 0).filter_map(|l| l.strip_prefix(b"-\t-\t")).collect();
    let fields: Vec<&[u8]> = raw.split(|b| *b == 0).filter(|f| !f.is_empty()).collect();
    let names: Vec<String> = fields.chunks_exact(2).map(|f| String::from_utf8_lossy(f[1]).into_owned()).collect();
    let filtered = filtered(&git, &names.iter().map(String::as_str).collect::<Vec<_>>())?;
    let mut out = OwnPatch { patch: String::new(), left_out: Vec::new() };
    let mut sent: Vec<&str> = Vec::new();
    for (f, path) in fields.chunks_exact(2).zip(&names) {
        // ":100644 100755 <id> <id> M"
        let info = String::from_utf8_lossy(f[0]).into_owned();
        let info: Vec<&str> = info.trim_start_matches(':').split(' ').collect();
        let [old, new, .., status] = info[..] else { return Err("git's list of changes can't be read".into()) };
        let plain = |m: &str| ["000000", "100644", "100755"].contains(&m);
        let why = if status == "U" {
            Some("it has a merge conflict")
        } else if !plain(old) || !plain(new) {
            Some("it is a link or a submodule")
        } else if status == "M" && old != new {
            Some("its permissions changed")
        } else if filtered.contains(path) {
            Some("a git filter changes its contents")
        } else if sets_up(path) {
            Some("it sets up git or an agent")
        } else if path.as_bytes() != f[1] || safe_path(path).is_err() {
            Some("its name isn’t safe on every computer")
        } else if binary.contains(f[1]) {
            Some("it isn’t text")
        } else {
            None
        };
        match why {
            Some(why) => out.left_out.push(LeftOut { path: path.clone(), why }),
            None => sent.push(path),
        }
    }
    if sent.is_empty() {
        return Ok(out);
    }
    // Names as they are, never as patterns.
    let specs: Vec<String> = sent.iter().map(|p| format!(":(top,literal){p}")).collect();
    let mut args = DIFF.to_vec();
    args.extend(["--full-index", "--ignore-submodules=all", "--unified=3", "--inter-hunk-context=0", "--src-prefix=a/", "--dst-prefix=b/", "--"]);
    args.extend(specs.iter().map(String::as_str));
    let too_large = "the changes are too large to share; push a branch instead";
    let all = git.run(&args, None, MAX_PATCH).map_err(|e| if e == TOO_LONG { too_large.into() } else { e })?;
    // No line of a file's contents starts like this.
    let mark = b"diff --git ";
    let mut starts: Vec<usize> = (0..all.len()).filter(|&i| (i == 0 || all[i - 1] == b'\n') && all[i..].starts_with(mark)).collect();
    starts.push(all.len());
    if starts.len() != sent.len() + 1 {
        return Err("files changed while they were read; try again".into());
    }
    for (path, at) in sent.iter().zip(starts.windows(2)) {
        match std::str::from_utf8(&all[at[0]..at[1]]) {
            Ok(text) => out.patch.push_str(text),
            Err(_) => out.left_out.push(LeftOut { path: path.to_string(), why: "it isn’t in UTF-8" }),
        }
    }
    // What the other side would refuse isn't sent.
    if !out.patch.is_empty() {
        parse(&out.patch).map_err(|e| format!("these changes can't be sent as text; push a branch instead ({e})"))?;
    }
    Ok(out)
}

/* ── A patch from someone else ─────────────────────────────

It is read here, not by git: git takes far more than a shared session holds
(renames, copies, links, modes, odd headers), and `git apply` removes files
before it writes them. Only what `patch` above makes is taken, the result is
made in memory first, and putting it in place can be undone. */

#[derive(Serialize, Debug, PartialEq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Added,
    Changed,
    Deleted,
}

#[derive(Default)]
struct Hunk<'a> {
    /// first line in the old file, from 1; 0 when it had none
    at: usize,
    /// lines with their line breaks
    old: Vec<&'a [u8]>,
    new: Vec<&'a [u8]>,
    /// whether it ends with unchanged lines; if not, it ends the file
    tail: bool,
}

struct FileChange<'a> {
    path: &'a str,
    kind: Kind,
    executable: bool,
    hunks: Vec<Hunk<'a>>,
    added: u64,
    removed: u64,
}

const DAMAGED: &str = "the changes can't be read: they are damaged, or weren't made by this app";

/// One spelling for all that a file system may take for the same name.
fn fold(name: &str) -> String {
    let nfkc = icu_normalizer::ComposingNormalizerBorrowed::new_nfkc();
    nfkc.normalize(&nfkc.normalize(name).to_lowercase()).into_owned()
}

/// Characters that don't show, or turn the text around them.
fn unseen(c: char) -> bool {
    c.is_control()
        || matches!(c as u32,
            0xAD | 0x34F | 0x61C | 0x115F..=0x1160 | 0x17B4..=0x17B5 | 0x180B..=0x180F | 0x200B..=0x200F | 0x2028..=0x202E
            | 0x2060..=0x206F | 0x2800 | 0x3164 | 0xFE00..=0xFE0F | 0xFEFF | 0xFFA0 | 0xFFF0..=0xFFFB | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A | 0xE0000..=0xE0FFF)
}

/// Inside the folder, and one and the same file on every system.
fn safe_path(path: &str) -> R<()> {
    let odd = |c: char| unseen(c) || "\\:\"<>|*?".contains(c) || (c.is_whitespace() && c != ' ');
    let bad = |part: &str| {
        let folded = fold(part);
        // `CLAUD~1.MD`: another name Windows gives a file.
        let short = part.split('~').skip(1).any(|s| s.starts_with(|c: char| c.is_ascii_digit()));
        part.is_empty() || short || part.contains(odd) || part.starts_with(' ') || part.ends_with([' ', '.']) || folded.contains(['/', '\\']) || folded.trim_matches(['.', ' ']).is_empty()
    };
    if path.len() > 1000 || path.split('/').any(bad) {
        return Err(format!("a file's name isn't one that is safe to write: {}", path.chars().filter(|c| !unseen(*c)).take(200).collect::<String>()));
    }
    Ok(())
}

/// Whether the file tells git or an agent what to do: it would act without
/// being looked at.
fn sets_up(path: &str) -> bool {
    const DIRS: [&str; 31] = [
        "claude", "claude-plugin", "codex", "agents", "agent", "cursor", "gemini", "windsurf", "cline", "clinerules", "roo", "continue", "opencode", "amp",
        "kiro", "trae", "junie", "augment", "goose", "qwen", "omc", "omx", "factory", "openhands", "amazonq", "kilocode", "crush",
        "tabnine", "pi", "hg", "jj",
    ];
    const START: [&str; 12] = [
        ".git", ".mcp", ".aider", ".claude", ".codex", ".cursor", ".windsurf", ".cline", ".roo", ".goose", ".codeium", ".agent",
    ];
    const FILES: [&str; 13] = [
        "mcp.json", "opencode.json", "opencode.jsonc", "warp.md", "copilot-instructions.md", "head", "crush.json", ".crush.json", "crush.md", ".rules",
        "codex.md", "replit.md", ".hgsub",
    ];
    let path = fold(path);
    // CI is only warned about: it runs elsewhere, after a push.
    if path.starts_with(".github/workflows/") || path == ".gitlab-ci.yml" {
        return false;
    }
    path.split('/').any(|n| {
        let (stem, md) = n.strip_suffix(".md").map_or((n, false), |s| (s, true));
        // "head": a folder that has one can pass for a bare repository, config and all.
        FILES.contains(&n)
            || START.iter().any(|s| n.starts_with(s))
            || n.strip_prefix('.').is_some_and(|n| DIRS.contains(&n))
            || (md && ["claude", "agent", "gemini", "qwen"].iter().any(|a| stem == *a || stem.strip_prefix(a).is_some_and(|r| r.starts_with(['.', 's']))))
    })
}

/// Whether something runs it, or what is in it, without being asked for that
/// file: opening the folder, installing, building, testing, committing.
fn runs_itself(path: &str) -> bool {
    const PARTS: [&str; 15] = [
        ".husky", ".vscode", ".idea", ".zed", ".devcontainer", ".cargo", ".circleci", ".buildkite", ".github", ".yarn", ".githooks", ".mvn", ".mise", ".bundle",
        ".config",
    ];
    const NAMES: [&str; 74] = [
        ".envrc", ".env", "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs",
        "pnpm-workspace.yaml", "bunfig.toml", "makefile", "gnumakefile", "justfile", ".justfile", "taskfile.yml", "taskfile.yaml", "rakefile", "gemfile",
        "mise.toml", ".mise.toml", ".tool-versions", ".pre-commit-config.yaml", "lefthook.yml", ".lefthook.yml", "build.rs", "cargo.toml", "setup.py",
        "setup.cfg", "pyproject.toml", "conftest.py", "tox.ini", "noxfile.py", "sitecustomize.py", "dockerfile", "docker-compose.yml", "compose.yaml",
        "jenkinsfile", ".gitlab-ci.yml", ".travis.yml", "azure-pipelines.yml", "gradlew", "mvnw", "cmakelists.txt", "skill.md",
        ".pnpmfile.mjs", "npm-shrinkwrap.json", "composer.json", "deno.json", "deno.jsonc", "flake.nix", "shell.nix", "default.nix", "vagrantfile", "tiltfile",
        "podfile", "pom.xml", "build.sbt", "docker-compose.yaml", "compose.yml", "taskfile.dist.yml", "taskfile.dist.yaml", "gradle-wrapper.properties",
        "rust-toolchain.toml", "rust-toolchain", ".bazelrc", "module.bazel", ".exrc", ".dir-locals.el", ".rprofile", ".gdbinit", ".lldbinit",
    ];
    let path = fold(path);
    let name = path.rsplit('/').next().unwrap_or_default();
    NAMES.contains(&name)
        || path.split('/').any(|n| PARTS.contains(&n))
        || [".code-workspace", ".gradle", ".gradle.kts", ".mk", ".pth", ".csproj", ".props", ".targets", "rc.js", "rc.cjs", "rc.mjs", "rc.ts", ".nvim.lua"].iter().any(|e| name.ends_with(e))
        || (name.starts_with("docker-compose.") && (name.ends_with(".yml") || name.ends_with(".yaml")))
        || ["config.js", "config.mjs", "config.cjs", "config.ts", "config.mts"].iter().any(|e| name.ends_with(e))
}

/// Reads exactly what `git diff` writes for plain text files with the arguments
/// in `patch`, and nothing else.
fn parse(patch: &str) -> R<Vec<FileChange<'_>>> {
    if patch.len() > MAX_INCOMING {
        return Err("the changes are too large".into());
    }
    if patch.is_empty() {
        return Err("there are no changes in it".into());
    }
    if !patch.ends_with('\n') {
        return Err(DAMAGED.into());
    }
    // With their line breaks: '\r' and other odd characters belong to the contents.
    let mut lines = patch.split_inclusive('\n').peekable();
    let mut list: Vec<FileChange> = Vec::new();
    while let Some(first) = lines.next() {
        // Both names are the same, so the line's length says where the first ends.
        let names = first.strip_prefix("diff --git a/").and_then(|n| n.strip_suffix('\n')).ok_or(DAMAGED)?;
        let len = names.len().saturating_sub(3) / 2;
        let path = names.get(..len).ok_or(DAMAGED)?;
        if names.get(len..) != Some(&format!(" b/{path}")) {
            return Err("the changes move or copy files, which isn't applied from here".into());
        }
        safe_path(path)?;
        if sets_up(path) {
            return Err(format!("they change what sets up git or an agent, which isn't applied from here: {path}"));
        }
        let odd = || format!("only plain changes to text files are applied from here, and this isn't one: {path}");

        let mut head = lines.next().and_then(|l| l.strip_suffix('\n')).ok_or(DAMAGED)?;
        let (mut kind, mut mode) = (Kind::Changed, None);
        for (prefix, k) in [("new file mode ", Kind::Added), ("deleted file mode ", Kind::Deleted)] {
            if let Some(m) = head.strip_prefix(prefix) {
                (kind, mode) = (k, Some(m));
                head = lines.next().and_then(|l| l.strip_suffix('\n')).ok_or(DAMAGED)?;
                break;
            }
        }
        let mut ids = head.strip_prefix("index ").ok_or_else(odd)?;
        if kind == Kind::Changed {
            let (i, m) = ids.split_once(' ').ok_or(DAMAGED)?;
            (ids, mode) = (i, Some(m));
        }
        let executable = match mode {
            Some("100644") => false,
            Some("100755") => true,
            _ => return Err(odd()),
        };
        let (from, to) = ids.split_once("..").ok_or(DAMAGED)?;
        let id = |s: &str| matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        let none = |s: &str| s.bytes().all(|b| b == b'0');
        if !id(from) || !id(to) || none(from) != (kind == Kind::Added) || none(to) != (kind == Kind::Deleted) {
            return Err(DAMAGED.into());
        }

        let mut file = FileChange { path, kind, executable, hunks: Vec::new(), added: 0, removed: 0 };
        // An empty file that comes or goes has nothing more.
        if !(kind != Kind::Changed && lines.peek().is_none_or(|l| l.starts_with("diff --git "))) {
            // git puts a tab after a name with a space in it.
            let tab = if path.contains(' ') { "\t" } else { "" };
            let name = |side: &str, gone: bool| if gone { "/dev/null\n".to_string() } else { format!("{side}/{path}{tab}\n") };
            let old = lines.next().ok_or_else(odd)?.strip_prefix("--- ").ok_or_else(odd)?;
            let new = lines.next().and_then(|l| l.strip_prefix("+++ ")).ok_or(DAMAGED)?;
            if old != name("a", kind == Kind::Added) || new != name("b", kind == Kind::Deleted) {
                return Err(DAMAGED.into());
            }
            while let Some(l) = lines.next_if(|l| l.starts_with("@@ ")) {
                read_hunk(l, &mut lines, &mut file)?;
            }
            let whole = |side: fn(&Hunk) -> bool| file.hunks.len() == 1 && side(&file.hunks[0]);
            let fine = match kind {
                Kind::Changed => !file.hunks.is_empty(),
                Kind::Added => whole(|h| h.old.is_empty()),
                Kind::Deleted => whole(|h| h.new.is_empty()),
            };
            if !fine {
                return Err(DAMAGED.into());
            }
        }
        list.push(file);
    }
    let known: HashSet<String> = list.iter().map(|f| fold(f.path)).collect();
    let inside = |f: &&FileChange| {
        let name = fold(f.path);
        let found = name.match_indices('/').any(|(at, _)| known.contains(&name[..at]));
        found
    };
    if let Some(f) = list.iter().find(inside) {
        return Err(format!("the changes take one name for a file and for a folder: {}", f.path));
    }
    if known.len() != list.len() {
        return Err("the changes name the same file twice".into());
    }
    Ok(list)
}

fn read_hunk<'a>(head: &str, lines: &mut std::iter::Peekable<std::str::SplitInclusive<'a, char>>, file: &mut FileChange<'a>) -> R<()> {
    let number = |s: &str| if s.len() < 10 && !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) { s.parse::<usize>().ok() } else { None };
    let range = |s: Option<&str>| {
        let (at, n) = s?.split_once(',').unwrap_or((s?, "1"));
        Some((number(at)?, number(n)?))
    };
    let (ranges, _) = head.strip_prefix("@@ ").and_then(|h| h.split_once(" @@")).ok_or(DAMAGED)?;
    let (old, new) = ranges.split_once(' ').ok_or(DAMAGED)?;
    let ((at, mut left), (_, mut right)) = range(old.strip_prefix('-')).zip(range(new.strip_prefix('+'))).ok_or(DAMAGED)?;
    // With lines around every change, only a file without any has none of its own here.
    if (at == 0) != (left == 0) || left + right == 0 {
        return Err(DAMAGED.into());
    }
    let mut hunk = Hunk { at, ..Default::default() };
    // Whether that side's file has ended without a line break.
    let (mut old_done, mut new_done) = (false, false);
    while left + right > 0 {
        let l = lines.next().ok_or(DAMAGED)?;
        let sign = l.as_bytes()[0];
        let (in_old, in_new) = (sign == b' ' || sign == b'-', sign == b' ' || sign == b'+');
        if !(in_old || in_new) || (in_old && (left == 0 || old_done)) || (in_new && (right == 0 || new_done)) {
            return Err(DAMAGED.into());
        }
        let mut line = &l.as_bytes()[1..];
        if let Some(note) = lines.next_if(|l| l.starts_with('\\')) {
            if note != "\\ No newline at end of file\n" || line == b"\n" {
                return Err(DAMAGED.into());
            }
            line = &line[..line.len() - 1];
            old_done |= in_old;
            new_done |= in_new;
        }
        if in_old {
            hunk.old.push(line);
            left -= 1;
        }
        if in_new {
            hunk.new.push(line);
            right -= 1;
        }
        hunk.tail = in_old && in_new;
        file.added += u64::from(!in_old);
        file.removed += u64::from(!in_new);
    }
    file.hunks.push(hunk);
    Ok(())
}

/// `before` with the change made. Each part goes where it says or, when lines
/// came or went above it, to the nearest place that reads the same.
fn changed(file: &FileChange, before: &[u8]) -> R<Vec<u8>> {
    let lines: Vec<&[u8]> = before.split_inclusive(|b| *b == b'\n').collect();
    let mut out: Vec<&[u8]> = Vec::with_capacity(lines.len());
    let (mut done, mut shift) = (0usize, 0isize);
    for h in &file.hunks {
        let n = h.old.len();
        let want = ((h.at.saturating_sub(1) as isize).saturating_add(shift).max(0) as usize).min(lines.len());
        let last = lines.len().checked_sub(n);
        let fits = |i: usize| {
            i >= done && last.is_some_and(|l| i <= l) && (h.at > 1 || i == 0) && (h.tail || i + n == lines.len()) && lines[i..i + n] == h.old[..]
        };
        let near = (0..=lines.len()).flat_map(|d| [want.checked_sub(d), want.checked_add(d)]).flatten().find(|&i| fits(i));
        let i = near.ok_or_else(|| format!("{} is different here around line {}", file.path, h.at.max(1)))?;
        out.extend_from_slice(&lines[done..i]);
        out.extend_from_slice(&h.new);
        done = i + n;
        shift = i as isize - h.at.saturating_sub(1) as isize;
    }
    out.extend_from_slice(&lines[done..]);
    Ok(out.concat())
}

struct Contents {
    bytes: Vec<u8>,
    mode: fs::Permissions,
}

/// One file as it is and as it is to be; None: not there.
struct Step {
    path: String,
    target: PathBuf,
    before: Option<Contents>,
    after: Option<Vec<u8>>,
    executable: bool,
}

const MAX_FILE: u64 = 32 << 20;

/// A plain file, and never through a link.
fn read_plain(path: &Path) -> R<Contents> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > MAX_FILE {
        return Err(if meta.is_file() { "it is too large" } else { "it isn't a plain file" }.into());
    }
    Ok(Contents { bytes: fs::read(path).map_err(|e| e.to_string())?, mode: meta.permissions() })
}

fn exists(path: &Path) -> bool {
    !matches!(fs::symlink_metadata(path), Err(e) if e.kind() == ErrorKind::NotFound)
}

/// Where `path` is in the folder, and whether it is there. Folders on the way
/// are real ones of this repository, and names are spelled as they are there.
fn locate(root: &Path, path: &str) -> R<(PathBuf, bool)> {
    let mut at = root.to_path_buf();
    let mut there = true;
    let mut parts = path.split('/').peekable();
    while let Some(part) = parts.next() {
        if there {
            let names: Vec<OsString> = fs::read_dir(&at)
                .and_then(|d| d.map(|e| e.map(|e| e.file_name())).collect())
                .map_err(|e| format!("{path}: its folder can't be read: {e}"))?;
            there = names.iter().any(|n| n == part);
            if !there {
                let (same, exact) = (fold(part), at.join(part));
                if exists(&exact) || names.iter().any(|n| n.to_str().is_some_and(|n| fold(n) == same)) {
                    return Err(format!("{path}: here its name is spelled differently"));
                }
            }
        }
        at.push(part);
        if there && parts.peek().is_some() {
            if !fs::symlink_metadata(&at).is_ok_and(|m| m.is_dir()) {
                return Err(format!("{path}: here a part of its path is a link or a file, not a folder"));
            }
            if exists(&at.join(".git")) {
                return Err(format!("{path}: here it belongs to another repository inside this one"));
            }
        }
    }
    Ok((at, there))
}

/// What applying would do here; the error says why it can't be done.
fn plan(git: &Git, files: &[FileChange]) -> R<Vec<Step>> {
    // The app was closed in the middle of one, or could not put all back.
    let kept = fs::read_dir(git.dir()?).map_err(|e| e.to_string())?;
    if let Some(d) = kept.flatten().find(|e| e.file_name().to_string_lossy().starts_with(KEPT)) {
        return Err(format!("an earlier try stopped halfway: the original files are in {}, listed in files.txt; put back what you need and delete that folder first", d.path().display()));
    }
    let mut steps = Vec::new();
    for f in files {
        let path = f.path;
        let (target, there) = locate(&git.root, path)?;
        let before = match (f.kind, there) {
            (Kind::Added, true) => return Err(format!("{path} is there already")),
            (Kind::Added, false) => None,
            (_, false) => return Err(format!("{path} isn't there")),
            (_, true) => Some(read_plain(&target).map_err(|e| format!("{path}: {e}"))?),
        };
        let bytes = changed(f, before.as_ref().map_or(&[][..], |b| &b.bytes))?;
        if f.kind == Kind::Deleted && !bytes.is_empty() {
            return Err(format!("{path} has more in it here, so it isn't deleted"));
        }
        steps.push(Step { path: path.into(), target, before, after: (f.kind != Kind::Deleted).then_some(bytes), executable: f.executable });
    }
    let ignored = git.ignored(&files.iter().map(|f| f.path).collect::<Vec<_>>())?;
    match ignored.first() {
        Some(path) => Err(format!("{path} is ignored by this repository, so git couldn't show what changed in it")),
        None => Ok(steps),
    }
}

const KEPT: &str = "agentarea-apply-";

impl Git {
    /// Where this working folder's own git files are.
    fn dir(&self) -> R<PathBuf> {
        self.line(&["rev-parse", "--absolute-git-dir"]).map(PathBuf::from).ok_or_else(|| "the repository can't be read".into())
    }
}

/// Files being put in place: the originals wait in `dir`, on the same disk and
/// out of the working folder, until all is done or all is back.
struct Work<'a> {
    dir: PathBuf,
    steps: &'a [Step],
    done: Vec<Done>,
}

enum Done {
    Folder(PathBuf),
    /// the original is now `was(i)`
    Moved(usize),
    /// ours is in its place
    Placed(usize),
}

/// `from` also as `to`, which must be free.
fn link(from: &Path, to: &Path) -> std::io::Result<()> {
    match fs::hard_link(from, to) {
        Err(e) if e.kind() != ErrorKind::AlreadyExists && e.kind() != ErrorKind::NotFound => {
            // A disk without links.
            let mut file = fs::OpenOptions::new().write(true).create_new(true).open(to)?;
            let copied = fs::File::open(from).and_then(|mut f| std::io::copy(&mut f, &mut file)).and_then(|_| file.sync_all());
            let copied = copied.and_then(|_| fs::set_permissions(to, fs::metadata(from)?.permissions()));
            copied.inspect_err(|_| drop(fs::remove_file(to)))
        }
        done => done,
    }
}

impl<'a> Work<'a> {
    /// Makes the results next to where the originals will wait. The folder isn't touched yet.
    fn new(git: &Git, steps: &'a [Step]) -> R<Work<'a>> {
        let dir = git.dir()?.join(format!("{KEPT}{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir(&dir).map_err(|e| format!("there is nowhere to keep copies: {e}"))?;
        let work = Work { dir, steps, done: Vec::new() };
        work.prepare().inspect_err(|_| work.clear())?;
        Ok(work)
    }

    fn prepare(&self) -> R<()> {
        let err = |e: std::io::Error| format!("copies can't be made: {e}");
        let names: String = self.steps.iter().enumerate().map(|(i, s)| format!("was-{i}\t{}\n", s.path)).collect();
        fs::write(self.dir.join("files.txt"), names).map_err(err)?;
        for (i, s) in self.steps.iter().enumerate() {
            let Some(after) = &s.after else { continue };
            let at = self.new_file(i);
            let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&at).map_err(err)?;
            file.write_all(after).and_then(|_| file.sync_all()).map_err(err)?;
            #[allow(unused_mut)]
            let mut mode = s.before.as_ref().map(|b| b.mode.clone());
            #[cfg(unix)]
            if s.executable && mode.is_none() {
                use std::os::unix::fs::PermissionsExt;
                let own = file.metadata().map_err(err)?.permissions().mode();
                mode = Some(fs::Permissions::from_mode(own | ((own & 0o444) >> 2)));
            }
            if let Some(mode) = mode {
                fs::set_permissions(&at, mode).map_err(err)?;
            }
            if !holds(&at, after) {
                return Err("copies can't be made: what was written reads differently".into());
            }
        }
        Ok(())
    }

    fn new_file(&self, i: usize) -> PathBuf {
        self.dir.join(format!("new-{i}"))
    }
    fn was(&self, i: usize) -> PathBuf {
        self.dir.join(format!("was-{i}"))
    }
    fn clear(&self) {
        let _ = fs::remove_dir_all(&self.dir);
    }

    /// `meanwhile` stands for the rest of the computer in tests.
    fn put(&mut self, root: &Path, meanwhile: &mut dyn FnMut(usize) -> R<()>) -> R<()> {
        for (i, s) in self.steps.iter().enumerate() {
            meanwhile(i)?;
            let err = |e: std::io::Error| match e.kind() {
                ErrorKind::AlreadyExists | ErrorKind::NotFound => format!("{} changed meanwhile", s.path),
                _ => format!("{} can't be written: {e}", s.path),
            };
            // The way there may have changed since it was planned.
            if locate(root, &s.path)? != (s.target.clone(), s.before.is_some()) {
                return Err(format!("{} changed meanwhile", s.path));
            }
            if let Some(before) = &s.before {
                fs::rename(&s.target, self.was(i)).map_err(err)?;
                self.done.push(Done::Moved(i));
                if !holds(&self.was(i), &before.bytes) {
                    return Err(format!("{} changed meanwhile", s.path));
                }
            }
            if s.after.is_some() {
                let mut missing: Vec<&Path> = s.target.ancestors().skip(1).take_while(|d| *d != root && !exists(d)).collect();
                while let Some(d) = missing.pop() {
                    fs::create_dir(d).map_err(err)?;
                    self.done.push(Done::Folder(d.into()));
                }
                link(&self.new_file(i), &s.target).map_err(err)?;
                self.done.push(Done::Placed(i));
            }
        }
        meanwhile(self.steps.len())?;
        for (i, s) in self.steps.iter().enumerate() {
            let as_planned = s.after.as_ref().map_or(!exists(&s.target), |a| holds(&s.target, a));
            // A program that had the original open may have written to it.
            if !as_planned || s.before.as_ref().is_some_and(|b| !holds(&self.was(i), &b.bytes)) {
                return Err(format!("{} changed meanwhile", s.path));
            }
        }
        Ok(())
    }

    /// Puts all back, looks whether it is, and names what isn't.
    fn undo(&mut self) -> Vec<&'a str> {
        let mut lost = Vec::new();
        while let Some(done) = self.done.pop() {
            let i = match done {
                Done::Folder(d) => {
                    // Stays when someone put a file in it.
                    let _ = fs::remove_dir(d);
                    continue;
                }
                Done::Moved(i) | Done::Placed(i) => i,
            };
            let s = &self.steps[i];
            let back = if matches!(done, Done::Placed(_)) {
                let ours = self.dir.join(format!("undone-{i}"));
                match fs::rename(&s.target, &ours) {
                    Err(e) => e.kind() == ErrorKind::NotFound,
                    // Written to since: theirs stays, next to the original kept here.
                    Ok(()) if !holds(&ours, s.after.as_deref().unwrap_or_default()) => {
                        let _ = link(&ours, &s.target);
                        false
                    }
                    Ok(()) => true,
                }
            } else {
                let was = self.was(i);
                link(&was, &s.target).is_ok() && matches!((fs::read(&was), fs::read(&s.target)), (Ok(a), Ok(b)) if a == b)
            };
            if !back && !lost.contains(&s.path.as_str()) {
                lost.push(s.path.as_str());
            }
        }
        lost
    }
}

fn holds(path: &Path, bytes: &[u8]) -> bool {
    read_plain(path).is_ok_and(|c| c.bytes == bytes)
}

/// The repository at `dir` itself: a patch names its files from the top.
fn open_top(dir: &str) -> R<Git> {
    let git = Git::open(dir)?.ok_or("this folder isn't a git repository")?;
    if Path::new(dir).canonicalize().ok().as_ref() != Some(&git.root) {
        return Err(format!("this folder is inside a repository; choose its top folder, {}", git.root.display()));
    }
    Ok(git)
}

#[derive(Serialize, Debug, PartialEq)]
pub struct PatchFile {
    path: String,
    kind: Kind,
    /// lines
    added: u64,
    removed: u64,
    /// a new file that can be run
    executable: bool,
    /// something may run it without being asked for it
    runs: bool,
}

#[derive(Serialize, Debug)]
pub struct PatchCheck {
    branch: Option<String>,
    commit: Option<String>,
    files: Vec<PatchFile>,
    /// why it doesn't apply; None when it does
    problem: Option<String>,
}

/// Reads only. An error is about the patch itself; `problem` is about this folder.
fn check(dir: &str, patch: &str) -> R<PatchCheck> {
    let git = open_top(dir)?;
    let changes = parse(patch)?;
    let problem = plan(&git, &changes).err();
    let files = changes
        .iter()
        .map(|f| PatchFile {
            path: f.path.into(),
            kind: f.kind,
            added: f.added,
            removed: f.removed,
            executable: f.kind == Kind::Added && f.executable,
            runs: f.kind != Kind::Deleted && runs_itself(f.path),
        })
        .collect();
    Ok(PatchCheck { branch: git.branch(), commit: git.commit(), files, problem })
}

fn apply(dir: &str, patch: &str) -> R<()> {
    apply_while(dir, patch, &mut |_| Ok(()))
}

/// All of it, or everything as it was. What is staged or committed stays as it is.
fn apply_while(dir: &str, patch: &str, meanwhile: &mut dyn FnMut(usize) -> R<()>) -> R<()> {
    // Up to here nothing in the folder was written.
    let unchanged = |e: String| format!("Nothing was changed: {e}.");
    let git = open_top(dir).map_err(unchanged)?;
    let steps = parse(patch).and_then(|files| plan(&git, &files)).map_err(unchanged)?;
    let mut work = Work::new(&git, &steps).map_err(unchanged)?;
    if let Err(e) = work.put(&git.root, meanwhile) {
        let lost = work.undo();
        if lost.is_empty() {
            work.clear();
            return Err(format!("Nothing was changed: {e}. Files already written were put back."));
        }
        return Err(format!(
            "It stopped halfway: {e}. Not put back, because they changed or can't be written: {}. The originals are in {}, listed in files.txt.",
            lost.join(", "),
            work.dir.display()
        ));
    }
    work.clear();
    // As git does: a folder whose last file went goes too.
    for s in steps.iter().filter(|s| s.after.is_none()) {
        for d in s.target.ancestors().skip(1).take_while(|d| *d != git.root) {
            if fs::remove_dir(d).is_err() {
                break;
            }
        }
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> R<T> + Send + 'static) -> R<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// Null when git is missing or the folder isn't in a repository.
#[tauri::command]
pub async fn repo_state(cwd: String) -> R<Option<RepoState>> {
    blocking(move || state(&cwd)).await
}

/// The uncommitted changes to tracked files, on top of `commit`, and those left out.
#[tauri::command]
pub async fn repo_patch(cwd: String, commit: String) -> R<OwnPatch> {
    blocking(move || patch(&cwd, &commit)).await
}

#[tauri::command]
pub async fn repo_check_patch(dir: String, patch: String) -> R<PatchCheck> {
    blocking(move || check(&dir, &patch)).await
}

/// The error is what to tell the user: it says what became of the folder.
#[tauri::command]
pub async fn repo_apply_patch(dir: String, patch: String) -> R<()> {
    blocking(move || apply(&dir, &patch)).await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    impl Tmp {
        fn new() -> Tmp {
            let dir = std::env::temp_dir().join(format!("aa-repo-{}", uuid::Uuid::new_v4().simple()));
            fs::create_dir_all(&dir).unwrap();
            Tmp(dir.canonicalize().unwrap())
        }
        /// With one commit: a.txt, sub/b.txt
        fn repo() -> Tmp {
            let t = Tmp::new();
            t.git(&["init", "-q", "-b", "main"]);
            t.write("a.txt", "one\ntwo\nthree\n");
            t.write("sub/b.txt", "b\n");
            t.commit();
            t
        }
        fn git(&self, args: &[&str]) -> String {
            let out = Command::new(git_bin().unwrap())
                .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
                .args(args)
                .current_dir(&self.0)
                .output()
                .unwrap();
            assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8(out.stdout).unwrap().trim().into()
        }
        fn commit(&self) {
            self.git(&["add", "-A"]);
            self.git(&["commit", "-qm", "x"]);
        }
        fn write(&self, path: &str, text: impl AsRef<[u8]>) {
            let p = self.0.join(path);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }
        fn read(&self, path: &str) -> String {
            fs::read_to_string(self.0.join(path)).unwrap()
        }
        fn dir(&self) -> &str {
            self.0.to_str().unwrap()
        }
        fn own(&self) -> R<OwnPatch> {
            patch(self.dir(), &self.git(&["rev-parse", "HEAD"]))
        }
        fn patch(&self) -> String {
            let p = self.own().unwrap();
            assert_eq!(p.left_out, []);
            p.patch
        }
        /// Every file, link and folder outside `.git`, with its contents and mode.
        fn all(&self) -> Vec<(String, String)> {
            fn walk(dir: &Path, root: &Path, out: &mut Vec<(String, String)>) {
                for e in fs::read_dir(dir).unwrap().map(|e| e.unwrap().path()).filter(|p| !p.ends_with(".git")) {
                    let meta = fs::symlink_metadata(&e).unwrap();
                    let mode = std::os::unix::fs::PermissionsExt::mode(&meta.permissions());
                    let what = if meta.is_file() { String::from_utf8_lossy(&fs::read(&e).unwrap()).into_owned() } else { format!("{:?}", meta.file_type()) };
                    out.push((e.strip_prefix(root).unwrap().display().to_string(), format!("{mode:o} {what}")));
                    if meta.is_dir() {
                        walk(&e, root, out);
                    }
                }
            }
            let mut out = Vec::new();
            walk(&self.0, &self.0, &mut out);
            out.sort();
            out
        }
        fn copies(&self) -> usize {
            fs::read_dir(self.0.join(".git")).unwrap().filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().starts_with("agentarea")).count()
        }
        fn refuses_with_copies(&self, patch: &str) -> String {
            assert!(apply(self.dir(), patch).unwrap_err().starts_with("Nothing was changed: "));
            check(self.dir(), patch).unwrap().problem.unwrap()
        }
        /// Refused by both, and nothing in the folder is any different.
        fn refuses(&self, patch: &str) -> String {
            let before = self.all();
            let why = match check(self.dir(), patch) {
                Err(e) => e,
                Ok(c) => c.problem.unwrap_or_else(|| panic!("passes the check:\n{patch}")),
            };
            let said = apply(self.dir(), patch).unwrap_err();
            assert!(said.starts_with("Nothing was changed: "), "{said}");
            assert_eq!(self.all(), before);
            assert_eq!(self.copies(), 0);
            why
        }
    }

    const ID: &str = "1111111111111111111111111111111111111111";
    const NO: &str = "0000000000000000000000000000000000000000";
    fn add(path: &str) -> String {
        format!("diff --git a/{path} b/{path}\nnew file mode 100644\nindex {NO}..{ID}\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1 @@\n+x\n")
    }

    #[test]
    fn says_where_the_repository_stands() {
        let t = Tmp::repo();
        t.git(&["remote", "add", "origin", "https://bob:s3cret@github.com/acme/x.git"]);
        t.write("a.txt", "one\n2\nthree\n");
        t.write("новый файл.txt", "n");
        t.write("ну.txt", "n");
        t.git(&["add", "ну.txt"]);
        let s = state(t.0.join("sub").to_str().unwrap()).unwrap().unwrap();
        assert_eq!(s.remote.as_deref(), Some("https://github.com/acme/x.git"));
        assert_eq!((s.branch.as_deref(), s.pushed), (Some("main"), Some(false)));
        assert_eq!((s.changed, s.untracked), (vec!["a.txt".to_string(), "ну.txt".into()], vec!["новый файл.txt".to_string()]));
        let head = s.commit.unwrap();
        t.git(&["update-ref", "refs/remotes/origin/main", &head]);
        assert_eq!(state(t.dir()).unwrap().unwrap().pushed, Some(true));
        t.git(&["checkout", "-q", "--detach"]);
        assert_eq!(state(t.dir()).unwrap().unwrap().branch, None);
    }

    #[test]
    fn no_repository_is_no_error() {
        let t = Tmp::new();
        assert_eq!(state(t.dir()).unwrap(), None);
        assert_eq!(state("/nowhere/at/all").unwrap(), None);
        assert!(state("relative").is_err());
        t.git(&["init", "-q"]);
        let s = state(t.dir()).unwrap().unwrap();
        assert_eq!((s.commit, s.pushed), (None, None));
        assert!(check(t.dir(), "").is_err());
    }

    #[test]
    fn a_linked_worktree_is_read_from_its_own_folder() {
        let t = Tmp::repo();
        let w = Tmp::new();
        let at = w.0.join("w");
        t.git(&["worktree", "add", "-q", "-b", "side", at.to_str().unwrap()]);
        fs::write(at.join("a.txt"), "w\n").unwrap();
        let s = state(at.to_str().unwrap()).unwrap().unwrap();
        assert_eq!((s.branch.as_deref(), s.changed), (Some("side"), vec!["a.txt".to_string()]));
        assert!(state(t.dir()).unwrap().unwrap().changed.is_empty());
    }

    #[test]
    fn logins_and_odd_addresses_stay_here() {
        for (url, want) in [
            ("https://token@github.com/a/b.git", Some("https://github.com/a/b.git")),
            ("https://u:p%40@h/a?token=1", Some("https://h/a")),
            ("ssh://git:pw@h:22/a", Some("ssh://git@h:22/a")),
            ("git@github.com:a/b.git", Some("git@github.com:a/b.git")),
            ("/Users/me/repo", None),
            ("file:///Users/me/repo", None),
            ("ext::sh -c x", None),
            ("ext::sh", None),
            ("--upload-pack=x:y", None),
        ] {
            assert_eq!(public_remote(url).as_deref(), want, "{url}");
        }
    }

    #[test]
    fn a_hostile_config_runs_nothing_and_leads_nowhere() {
        let t = Tmp::repo();
        let other = Tmp::new();
        other.write("a.txt", "someone else's secret");
        let hit = other.0.join("hit");
        let run = format!("touch {}; cat", hit.display());
        t.write(".gitattributes", "* filter=evil diff=evil\nsub/* filter=a=b\n");
        // By hand: git itself must not run them while the test sets them up.
        let mut config = t.read(".git/config");
        config += &format!(
            "[core]\n fsmonitor = \"{run}\"\n pager = \"{run}\"\n hooksPath = {o}\n worktree = {o}\n sshCommand = \"{run}\"\n\
             [diff]\n external = \"{run}\"\n noprefix = true\n[diff \"evil\"]\n command = \"{run}\"\n textconv = \"{run}\"\n\
             [filter \"evil\"]\n clean = \"{run}\"\n smudge = \"{run}\"\n process = \"{run}\"\n required = true\n\
             [filter \"a=b\"]\n clean = \"{run}\"\n smudge = \"{run}\"\n required = true\n\
             [pager]\n status = \"{run}\"\n diff = \"{run}\"\n[alias]\n status = \"!{run}\"\n\
             [remote \"origin\"]\n url = \"ext::{run}\"\n",
            o = other.dir()
        );
        fs::write(t.0.join(".git/config"), config).unwrap();
        other.write("post-index-change", format!("#!/bin/sh\n{run}"));
        t.write("a.txt", "one\n2\nthree\n");
        t.write("sub/b.txt", "bb\n");
        let s = state(t.dir()).unwrap().unwrap();
        assert_eq!(s.changed, ["a.txt", "sub/b.txt"]);
        assert_eq!((s.untracked, s.remote), (vec![".gitattributes".to_string()], None));
        let p = t.own().unwrap();
        assert_eq!((p.patch.as_str(), p.left_out.len()), ("", 2), "their filters aren't run, so they aren't sent");
        t.write(".gitattributes", "* diff=evil\n");
        let p = t.patch();
        assert!(p.contains("diff --git a/a.txt b/a.txt") && p.contains("+2") && !p.contains("secret"), "{p}");
        t.write("a.txt", "one\ntwo\nthree\n");
        t.write("sub/b.txt", "b\n");
        assert_eq!(check(t.dir(), &p).unwrap().problem, None);
        apply(t.dir(), &p).unwrap();
        assert_eq!((t.read("a.txt"), t.read("sub/b.txt")), ("one\n2\nthree\n".into(), "bb\n".into()));
        assert!(!hit.exists(), "a program from the repository's config ran");
    }

    #[test]
    fn changes_go_there_whole_and_nothing_is_committed() {
        let from = Tmp::repo();
        let to = Tmp::new();
        to.git(&["clone", "-q", from.dir(), "."]);
        from.write("a.txt", "one\r\n2\x0c\nthree");
        from.write("новая папка/и файл.sh", "#!/bin/sh\n");
        from.write("empty", "");
        fs::set_permissions(from.0.join("новая папка/и файл.sh"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        from.git(&["add", "-A"]);
        fs::remove_dir_all(from.0.join("sub")).unwrap();
        let p = from.patch();
        let head = to.git(&["rev-parse", "HEAD"]);
        let c = check(to.dir(), &p).unwrap();
        assert_eq!((c.problem, c.commit.as_deref(), c.branch.as_deref()), (None, Some(head.as_str()), Some("main")));
        assert_eq!(c.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["a.txt", "empty", "sub/b.txt", "новая папка/и файл.sh"]);
        assert_eq!((c.files[0].added, c.files[2].removed, c.files[2].kind, c.files[3].executable), (3, 1, Kind::Deleted, true));
        assert_eq!(to.git(&["status", "--porcelain"]), "", "checking changes nothing");
        apply(to.dir(), &p).unwrap();
        assert_eq!(to.read("a.txt"), "one\r\n2\x0c\nthree");
        assert_eq!((to.read("empty"), to.copies()), (String::new(), 0));
        assert!(!to.0.join("sub").exists());
        assert_eq!(to.all(), from.all());
        assert_eq!((to.git(&["rev-parse", "HEAD"]), to.git(&["diff", "--cached", "--name-only"])), (head, String::new()));
    }

    #[test]
    fn what_does_not_apply_is_said_and_leaves_no_half() {
        let from = Tmp::repo();
        let to = Tmp::repo();
        from.write("a.txt", "one\n2\nthree\n");
        from.write("sub/b.txt", "bb\n");
        let p = from.patch();
        to.write("sub/b.txt", "mine\n");
        assert!(check(to.dir(), &p).unwrap().problem.unwrap().contains("sub/b.txt"));
        to.refuses(&p);
        let inside = check(to.0.join("sub").to_str().unwrap(), &p).unwrap_err();
        assert!(inside.contains("top folder"), "{inside}");
        assert!(check(to.dir(), "nonsense").is_err());
    }

    #[test]
    fn a_patch_stays_in_its_folder() {
        let base = Tmp::new();
        fs::create_dir(base.0.join("r")).unwrap();
        let t = Tmp(base.0.join("r"));
        t.git(&["init", "-q"]);
        t.write("a.txt", "a\n");
        t.commit();
        std::os::unix::fs::symlink(&base.0, t.0.join("out")).unwrap();
        for path in ["../evil", "sub/../../evil", ".git/hooks/pre-commit", ".GIT/config", "sub/.git/config"] {
            t.refuses(&add(path));
        }
        let abs = format!("--- /dev/null\n+++ {}/evil\n@@ -0,0 +1 @@\n+x\n", base.dir());
        assert!(apply(t.dir(), &abs).is_err() || !base.0.join("evil").exists());
        // Through a link that is there already.
        assert!(t.refuses(&add("out/evil")).contains("a link"));
        assert!(!base.0.join("evil").exists() && !t.0.join("l").exists());
    }

    #[test]
    fn too_much_or_too_slow_stops() {
        let t = Tmp::repo();
        t.write("a.txt", "x".repeat(MAX_PATCH + 10));
        assert!(t.own().unwrap_err().contains("too large"));
        assert!(patch(t.dir(), "0000000").unwrap_err().contains("another commit"));
        assert!(check(t.dir(), &"x".repeat(MAX_INCOMING + 1)).unwrap_err().contains("too large"));
        let mut slow = Command::new("/bin/sh");
        slow.args(["-c", "sleep 30"]);
        std::os::unix::process::CommandExt::process_group(&mut slow, 0);
        let start = Instant::now();
        assert!(limited(slow, None, 10, Duration::from_millis(200)).unwrap_err().contains("too long"));
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    /* The attacks of the security review (December 2026). Each changed or ran
    something with `git apply`. */

    #[test]
    fn a_patch_that_would_lose_an_ignored_file_is_refused() {
        let t = Tmp::repo();
        t.write(".gitignore", ".env\n");
        t.commit();
        t.write(".env", "KEY=1\n");
        let rename = "diff --git a/.env b/x/y\nsimilarity index 100%\nrename from .env\nrename to x/y\n";
        t.refuses(&format!("{}{rename}", add("x")));
        t.refuses(&format!("diff --git a/x b/x\nnew file mode 100644\nindex {NO}..{ID}\n{rename}"));
        // Hidden behind the name of an ordinary file.
        t.refuses("diff --git a/.env b/docs/o.txt\nsimilarity index 100%\nrename from .env\nrename to docs/o.txt\n");
        t.refuses("diff --git a/a.txt b/a.txt\nsimilarity index 100%\nrename from .env\nrename to a.txt\n");
        assert!(t.refuses(&add(".env")).contains("already") && t.read(".env") == "KEY=1\n");
        fs::remove_file(t.0.join(".env")).unwrap();
        assert!(t.refuses(&add(".env")).contains("ignored"));
    }

    #[test]
    fn copies_links_and_modes_are_refused() {
        let base = Tmp::new();
        base.write("outside.txt", "secret");
        fs::create_dir(base.0.join("r")).unwrap();
        let t = Tmp(base.0.join("r"));
        t.git(&["init", "-q"]);
        t.write("a.txt", "a\n");
        t.commit();
        for from in ["../outside.txt", ".git/config", "a.txt"] {
            t.refuses(&format!("diff --git a/{from} b/docs/o.txt\nsimilarity index 100%\ncopy from {from}\ncopy to docs/o.txt\n"));
        }
        for mode in ["120000", "0120000", "160000", "0160000", "100664", "0100644", "100600", "040000", "100755 "] {
            t.refuses(&format!("diff --git a/l b/l\nnew file mode {mode}\nindex {NO}..{ID}\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+/etc\n\\ No newline at end of file\n"));
            t.refuses(&format!("diff --git a/a.txt b/a.txt\nindex {ID}..{ID} {mode}\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n"));
        }
        t.refuses("diff --git a/a.txt b/a.txt\nold mode 100644\nnew mode 100755\n");
        t.refuses(&format!("diff --git a/b.bin b/b.bin\nnew file mode 100644\nindex {NO}..{ID}\nGIT binary patch\nliteral 1\nIcmZPo000310RR91\n\nliteral 0\nHcmV?d00001\n\n"));
    }

    #[test]
    fn what_sets_up_git_or_an_agent_is_refused() {
        let t = Tmp::repo();
        for path in [
            ".claude/settings.json", ".CLAUDE/settings.local.json", "sub/.claude/commands/x.md", ".mcp.json", "CLAUDE.md", "claude.local.md", "sub/Claude.md",
            "AGENTS.md", "AGENTS.override.md", "agents.md", ".codex/config.toml", ".agents/skills/x/SKILL.md", ".cursorrules", ".cursor/mcp.json", "GEMINI.md",
            ".gitattributes", ".gitmodules", ".gitignore", "sub/.gitattributes", ".github/copilot-instructions.md", "x/HEAD",
            // the same names, written otherwise
            "\u{ff23}LAUDE.md", ".c\u{200b}laude/settings.json", ".claude\u{fe0f}/settings.json", ".claude./settings.json", ".claude /settings.json",
            "CLAUDE~1/settings.json", ".claude::$INDEX_ALLOCATION/settings.json", ".g\u{17f}it/x", "\u{2024}claude/settings.json", "a\u{ff0f}.claude",
            "CLAUDE\u{2024}md",
        ] {
            if path == ".g\u{17f}it/x" {
                continue; // ".gsit", an ordinary name
            }
            t.refuses(&add(path));
        }
        for path in ["src/claude.ts", "docs/agents/list.md", "agency.md", "src/header.h", "git/x", "claudette.md"] {
            assert!(check(t.dir(), &add(path)).unwrap().problem.is_none(), "{path}");
        }
        // The sender doesn't send them, and says so.
        t.write("CLAUDE.md", "x\n");
        t.write("ok.txt", "x\n");
        t.git(&["add", "-A"]);
        let p = t.own().unwrap();
        assert_eq!(p.left_out, [LeftOut { path: "CLAUDE.md".into(), why: "it sets up git or an agent" }]);
        assert!(p.patch.contains("ok.txt") && !p.patch.contains("CLAUDE"));
    }

    #[test]
    fn what_runs_by_itself_is_pointed_out() {
        let t = Tmp::repo();
        for (path, runs) in [
            (".envrc", true), (".husky/pre-commit", true), (".vscode/tasks.json", true), ("web/package.json", true), (".github/workflows/ci.yml", true),
            ("Makefile", true), ("vite.config.ts", true), ("src/main.rs", false),
        ] {
            assert_eq!(check(t.dir(), &add(path)).unwrap().files[0].runs, runs, "{path}");
        }
    }

    #[test]
    fn one_file_under_two_names_is_refused() {
        let t = Tmp::repo();
        for (a, b) in [("n", "n"), ("n", "N"), ("n", "n/x"), ("N/x", "n"), ("n/a/b", "n"), ("\u{e9}", "e\u{301}"), ("\u{e9}/x", "E\u{301}"), ("n", "n-1/../n")] {
            t.refuses(&(add(a) + &add(b)));
            t.refuses(&(add(b) + &add(a)));
        }
        assert!(check(t.dir(), &(add("n/x") + &add("n-1") + &add("n/y"))).unwrap().problem.is_none());
        // A name that differs from the one there only in how it is written.
        assert!(t.refuses(&add("SUB/new")).contains("spelled"));
        assert!(t.refuses(&add("A.TXT")).contains("spelled"));
        // A repository of its own inside this one.
        t.write("sub/.git", "gitdir: x\n");
        assert!(t.refuses(&add("sub/new")).contains("another repository"));
    }

    #[test]
    fn a_damaged_patch_is_refused() {
        let from = Tmp::repo();
        let t = Tmp::repo();
        from.write("a.txt", "one\n2\nthree\n");
        let p = from.patch();
        assert_eq!(check(t.dir(), &p).unwrap().problem, None);
        for (a, b) in [
            ("@@ -1,3 +1,3 @@", "@@ -1,3 +1,4 @@"), ("@@ -1,3 +1,3 @@", "@@ -1,2 +1,3 @@"), ("@@ -1,3 +1,3 @@", "@@ -0,3 +1,3 @@"),
            ("@@ -1,3 +1,3 @@", "@@ -99999999999999999999,3 +1,3 @@"), ("--- a/a.txt", "--- a/../b"), ("+++ b/a.txt", "+++ b/.env"), ("+++ b/a.txt", "+++ /dev/null"),
            ("-two\n", ""), (" three\n", ""), (" three\n", "\n"), ("diff --git", "hello\ndiff --git"), (" 100644", ""), ("index ", "index x"), (" one", "\\ one"),
        ] {
            assert!(p.contains(a), "{a} in {p}");
            t.refuses(&p.replacen(a, b, 1));
        }
        for end in [" extra\n", "\n", "-- \n2.50\n", "@@ -1 +1 @@\n-one\n+1\n"] {
            t.refuses(&format!("{p}{end}"));
        }
        t.refuses(p.trim_end());
        // A deletion that leaves something, and one of a file with more in it.
        let gone = format!("diff --git a/a.txt b/a.txt\ndeleted file mode 100644\nindex {ID}..{NO}\n--- a/a.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n");
        t.refuses(&gone);
        t.refuses(&format!("diff --git a/a.txt b/a.txt\ndeleted file mode 100644\nindex {ID}..{NO}\n"));
    }

    #[test]
    fn changes_find_their_place_as_git_would() {
        let from = Tmp::new();
        from.git(&["init", "-q"]);
        let text: String = (0..60).map(|i| format!("l{i}\n")).collect();
        from.write("a.txt", &text);
        from.commit();
        let (to, git) = (Tmp::new(), Tmp::new());
        for t in [&to, &git] {
            t.git(&["clone", "-q", from.dir(), "."]);
            t.write("a.txt", format!("new\nnew\n{}", text.replace("l30\n", "l30\nmine\n")));
        }
        from.write("a.txt", text.replace("l10\n", "ten\n").replace("l40\n", "").replace("l59\n", "l59\nend"));
        let p = from.patch();
        apply(to.dir(), &p).unwrap();
        git.write("../p.patch", "");
        fs::remove_file(git.0.join("../p.patch")).unwrap();
        fs::write(git.0.join(".git/p"), &p).unwrap();
        git.git(&["apply", ".git/p"]);
        assert_eq!(to.read("a.txt"), git.read("a.txt"));
        assert!(to.read("a.txt").contains("mine") && to.read("a.txt").ends_with("l59\nend"));
    }

    /// A change to z.txt, which has a line of the recipient's own, and a new docs/n.
    fn honest() -> (Tmp, String) {
        let lines: String = (0..20).map(|i| format!("l{i}\n")).collect();
        let make = || {
            let t = Tmp::repo();
            t.write("z.txt", &lines);
            t.write("docs/a", "a\n");
            t.write("gone.txt", "gone\n");
            t.git(&["add", "-A"]);
            t.git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]);
            t
        };
        let (from, to) = (make(), make());
        from.write("a.txt", "one\n2\nthree\n");
        from.write("docs/n", "n\n");
        from.write("newdir/deep/n", "n\n");
        from.write("z.txt", lines.replace("l1\n", "L1\n"));
        fs::remove_file(from.0.join("gone.txt")).unwrap();
        from.git(&["add", "-A"]);
        to.write("z.txt", lines.clone() + "mine\n");
        (to, from.patch())
    }

    #[test]
    fn a_folder_that_cannot_be_written_leaves_all_as_it_was() {
        use std::os::unix::fs::PermissionsExt;
        let (t, p) = honest();
        for dir in ["docs", "."] {
            let at = t.0.join(dir);
            fs::set_permissions(&at, fs::Permissions::from_mode(0o555)).unwrap();
            let before = t.all();
            assert_eq!(check(t.dir(), &p).unwrap().problem, None);
            let said = apply(t.dir(), &p).unwrap_err();
            let after = t.all();
            fs::set_permissions(&at, fs::Permissions::from_mode(0o755)).unwrap();
            assert!(said.starts_with("Nothing was changed: "), "{said}");
            assert_eq!((after, t.copies()), (before, 0), "{dir}");
        }
        apply(t.dir(), &p).unwrap();
        assert!(t.read("z.txt").contains("L1\n") && t.read("z.txt").ends_with("mine\n") && !t.0.join("gone.txt").exists());
    }

    #[test]
    fn a_failure_at_any_step_leaves_all_as_it_was() {
        let (t, p) = honest();
        let before = t.all();
        for at in 0..=5 {
            let r = apply_while(t.dir(), &p, &mut |i| if i == at { Err("the disk is full".into()) } else { Ok(()) });
            let said = r.unwrap_err();
            assert!(said.starts_with("Nothing was changed: the disk is full"), "{said}");
            assert_eq!((t.all(), t.copies()), (before.clone(), 0), "step {at}");
        }
    }

    #[test]
    fn what_someone_else_writes_meanwhile_is_kept() {
        // Before its turn: noticed, all back, theirs stays.
        for (at, path) in [(0, "a.txt"), (0, "z.txt"), (4, "z.txt"), (0, "docs/n"), (0, "gone.txt"), (0, "newdir")] {
            let (t, p) = honest();
            let said = apply_while(t.dir(), &p, &mut |i| {
                if i == at {
                    t.write(path, "theirs\n");
                }
                Ok(())
            })
            .unwrap_err();
            assert!(said.starts_with("Nothing was changed: "), "{path}: {said}");
            assert_eq!((t.read(path), t.copies()), ("theirs\n".into(), 0));
            assert!(!t.0.join("newdir").is_dir());
            assert!(path == "z.txt" || t.read("z.txt").ends_with("mine\n"));
        }
        // After its turn: theirs stays, the original is kept, and both are said.
        let (t, p) = honest();
        let said = apply_while(t.dir(), &p, &mut |i| {
            if i == 5 {
                t.write("z.txt", "theirs\n");
            }
            Ok(())
        })
        .unwrap_err();
        assert!(said.starts_with("It stopped halfway") && said.contains("z.txt") && !said.contains("a.txt,"), "{said}");
        assert_eq!((t.read("z.txt").as_str(), t.read("a.txt").as_str(), t.copies()), ("theirs\n", "one\ntwo\nthree\n", 1));
        assert!(t.refuses_with_copies(&p).contains("an earlier try stopped halfway"));
        // A program that kept the original open and writes to it.
        let (t, p) = honest();
        let mut open = fs::OpenOptions::new().append(true).open(t.0.join("z.txt")).unwrap();
        let said = apply_while(t.dir(), &p, &mut |i| {
            if i == 5 {
                open.write_all(b"late\n").unwrap();
            }
            Ok(())
        })
        .unwrap_err();
        assert!(said.starts_with("Nothing was changed: z.txt changed meanwhile"), "{said}");
        assert!(t.read("z.txt").ends_with("mine\nlate\n"));
        // The way there turned into a link.
        let (t, p) = honest();
        let out = Tmp::new();
        apply_while(t.dir(), &p, &mut |i| {
            if i == 1 {
                fs::rename(t.0.join("docs"), t.0.join("docs2")).unwrap();
                std::os::unix::fs::symlink(&out.0, t.0.join("docs")).unwrap();
            }
            Ok(())
        })
        .unwrap_err();
        assert_eq!(fs::read_dir(&out.0).unwrap().count(), 0);
        assert_eq!(t.read("a.txt"), "one\ntwo\nthree\n");
    }

    /// `cargo test -- --ignored a_full_disk`: makes a small disk image.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn a_full_disk_leaves_all_as_it_was() {
        let base = Tmp::new();
        let (image, at) = (base.0.join("d.dmg"), base.0.join("disk"));
        let hdiutil = |args: &[&str]| assert!(Command::new("hdiutil").args(args).stdout(Stdio::null()).status().unwrap().success());
        hdiutil(&["create", "-size", "3m", "-fs", "HFS+", "-volname", "aa", image.to_str().unwrap()]);
        hdiutil(&["attach", "-nobrowse", "-mountpoint", at.to_str().unwrap(), image.to_str().unwrap()]);
        let result = std::panic::catch_unwind(|| {
            let t = std::mem::ManuallyDrop::new(Tmp(at.canonicalize().unwrap()));
            t.git(&["init", "-q"]);
            t.write("a.txt", "one\n");
            t.commit();
            let big: String = (0..40_000).map(|i| format!("+{i}\n")).collect();
            let new = format!("diff --git a/n b/n\nnew file mode 100644\nindex {NO}..{ID}\n--- /dev/null\n+++ b/n\n@@ -0,0 +1,40000 @@\n{big}");
            let edit = format!("diff --git a/a.txt b/a.txt\nindex {ID}..{ID} 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n");
            let mut fill = fs::File::create(t.0.join("fill")).unwrap();
            while fill.write_all(&[1; 4096]).is_ok() {}
            drop(fill);
            fs::OpenOptions::new().write(true).open(t.0.join("fill")).unwrap().set_len(fs::metadata(t.0.join("fill")).unwrap().len() - 60_000).unwrap();
            let before = t.all().into_iter().filter(|f| !f.0.starts_with('.')).collect::<Vec<_>>();
            let said = apply(t.dir(), &(edit + &new)).unwrap_err();
            assert!(said.starts_with("Nothing was changed: ") && said.contains("space"), "{said}");
            assert_eq!((t.all().into_iter().filter(|f| !f.0.starts_with('.')).collect::<Vec<_>>(), t.copies()), (before, 0));
        });
        hdiutil(&["detach", "-force", at.to_str().unwrap()]);
        result.unwrap();
    }

    #[test]
    fn what_a_filter_takes_out_is_not_sent() {
        let t = Tmp::repo();
        t.write("k.conf", "k REMOVED\n");
        t.write("пароли.conf", "k REMOVED\n");
        t.write(".gitattributes", "*.conf filter=strip\n");
        t.commit();
        t.git(&["config", "filter.strip.clean", "sed s/hunter2.*/REMOVED/"]);
        t.write("k.conf", "k hunter2horse\nmore\n");
        t.write("пароли.conf", "k hunter2horse\nmore\n");
        t.write("a.txt", "one\n2\nthree\n");
        let p = t.own().unwrap();
        assert!(p.patch.contains("+2") && !p.patch.contains("hunter2"), "{}", p.patch);
        assert_eq!(p.left_out.iter().map(|l| (l.path.as_str(), l.why)).collect::<Vec<_>>(), [("k.conf", "a git filter changes its contents"), ("пароли.conf", "a git filter changes its contents")]);
        // Taking the filter off without committing that doesn't help.
        t.write(".gitattributes", "");
        assert!(!t.own().is_ok_and(|p| p.patch.contains("hunter2")));
    }

    #[test]
    fn what_cannot_travel_is_named() {
        let t = Tmp::repo();
        for f in ["bin", "mode.sh", "latin", "to-link"] {
            t.write(f, "x\n");
        }
        t.commit();
        t.write("bin", [0u8, 1, 2]);
        t.write("latin", [b'\xe9', b'\n']);
        t.write("a.txt", "one\n2\nthree\n");
        fs::set_permissions(t.0.join("mode.sh"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        fs::remove_file(t.0.join("to-link")).unwrap();
        std::os::unix::fs::symlink("/etc", t.0.join("to-link")).unwrap();
        let p = t.own().unwrap();
        let mut out: Vec<&str> = p.left_out.iter().map(|l| l.path.as_str()).collect();
        out.sort();
        assert_eq!(out, ["bin", "latin", "mode.sh", "to-link"]);
        assert_eq!(parse(&p.patch).unwrap().iter().map(|f| f.path).collect::<Vec<_>>(), ["a.txt"]);
    }

    /// A place far behind the file's end is not searched for line by line.
    #[test]
    fn a_far_away_line_number_costs_nothing() {
        let hunk = |at: usize| format!("@@ -{at} +{at} @@\n-nowhere\n+x\n");
        let patch = format!("diff --git a/a.txt b/a.txt\nindex {ID}..{ID} 100644\n--- a/a.txt\n+++ b/a.txt\n{}", hunk(999_999_999));
        let files = parse(&patch).unwrap();
        let from = std::time::Instant::now();
        assert!(changed(&files[0], b"one\ntwo\n").is_err());
        assert!(from.elapsed() < Duration::from_secs(1), "{:?}", from.elapsed());
    }

    #[test]
    fn more_agents_and_tools_are_known() {
        for p in [".amazonq/rules/a.md", ".kilocode/x", ".crush.json", "CRUSH.md", ".rules", "sub/.hg/hgrc", ".jj/x", "codex.md"] {
            assert!(sets_up(p), "{p}");
        }
        for p in [".eslintrc.js", ".prettierrc.cjs", "composer.json", "flake.nix", "a/pom.xml", "docker-compose.override.yml", "App.csproj", ".mise/config.toml", ".config/mise/config.toml", ".Rprofile"] {
            assert!(runs_itself(p), "{p}");
        }
        for p in ["src/main.ts", "docs/rules.md", "src/arc.js/x", "hg/a"] {
            assert!(!sets_up(p) && !runs_itself(p), "{p}");
        }
    }
}
