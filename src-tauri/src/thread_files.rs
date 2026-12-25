//! The files of a local thread's folder, for the panel beside it
//! (src/lib/localFiles.ts): one folder at a time, one file at a time, read only.
//!
//! The page names a thread, never a folder: where the thread works comes from
//! the saved threads. That keeps threads and accounts from being mixed up; it
//! is no wall against the page, which saves the threads itself. A path inside
//! the folder is followed to where it really is, links and all, and refused
//! when that is outside. Opening a file is up to open_local.rs.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::Engine;
use serde::Serialize;
use tauri::AppHandle;

use crate::{open_local, repo, threads_db};

type R<T> = Result<T, String>;

/// Entries of one folder that are shown, and that are looked at to choose them.
const MAX_SHOWN: usize = 2_000;
const MAX_SEEN: usize = 50_000;
const MAX_TEXT: u64 = 1 << 20;
const MAX_IMAGE: u64 = 10 << 20;
const OUTSIDE: &str = "It is outside this thread’s folder.";
const GONE: &str = "It isn’t there any more.";

#[derive(Debug, Serialize)]
pub struct Entry {
    name: String,
    dir: bool,
    /// a link that leads out of the folder, or nowhere
    away: bool,
    /// git ignores it
    ignored: bool,
    size: u64,
    /// ms
    modified: u64,
}

#[derive(Debug, Serialize)]
pub struct Folder {
    entries: Vec<Entry>,
    /// there are more
    cut: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Content {
    Text { text: String },
    /// base64
    Image { mime: &'static str, data: String },
    Binary,
    Large { size: u64 },
}

/// The folder of the thread, if one of `accounts` (the names of the account in
/// use) may see it. A thread made without an account is anyone's here.
fn folder_of(rows: Vec<threads_db::Whereabouts>, accounts: &[String], own: impl FnOnce() -> R<PathBuf>) -> R<PathBuf> {
    if rows.is_empty() {
        return Err("This thread isn’t saved yet. Its files show after the first message.".into());
    }
    let mut mine: Vec<_> = rows.into_iter().filter(|r| r.owner.as_deref().is_none_or(|o| o.is_empty() || accounts.iter().any(|a| a == o))).collect();
    let Some(row) = mine.pop() else { return Err("This thread belongs to another account.".into()) };
    if mine.iter().any(|r| r.cwd != row.cwd || r.runner != row.runner) {
        return Err("This thread is saved twice, with different folders.".into());
    }
    if !matches!(row.runner.as_deref(), Some("claude" | "codex")) {
        return Err("This thread doesn’t work in a folder on this computer.".into());
    }
    let dir = match row.cwd {
        Some(dir) => PathBuf::from(dir),
        None => own()?,
    };
    if !dir.is_absolute() {
        return Err("The thread’s folder isn’t a full path.".into());
    }
    match dir.canonicalize() {
        Ok(real) if is_git_dir(&real) || real.components().any(|c| is_git(c.as_os_str())) => Err("The thread works in git’s own folder. Its files aren’t shown.".into()),
        Ok(real) if real.is_dir() => Ok(real),
        _ => Err(format!("The thread’s folder isn’t there: {}", dir.display())),
    }
}

/// As `default_session_dir`, but looking doesn't make it.
fn own_dir(session_id: &str) -> R<PathBuf> {
    let home = std::env::var_os("HOME").ok_or("HOME not set")?;
    Ok(PathBuf::from(home).join("AgentArea").join(&session_id[..session_id.len().min(8)]))
}

async fn root(app: AppHandle, session_id: &str, accounts: &[String]) -> R<PathBuf> {
    crate::check_id(session_id)?;
    let rows = threads_db::whereabouts(app, session_id.to_string()).await?;
    folder_of(rows, accounts, || own_dir(session_id))
}

fn said(e: std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => GONE.into(),
        std::io::ErrorKind::PermissionDenied => "This computer doesn’t allow the app to read it.".into(),
        _ => e.to_string(),
    }
}

fn is_git(name: &std::ffi::OsStr) -> bool {
    name.eq_ignore_ascii_case(".git")
}

/// Git's data under another name, as git itself knows it: it may hold a login.
fn is_git_dir(dir: &Path) -> bool {
    dir.join("HEAD").is_file() && dir.join("objects").is_dir() && dir.join("refs").is_dir()
}

/// Where a path of the page really is; `root` is a real path. Never outside it,
/// and never in git's own folder.
fn inside(root: &Path, path: &str) -> R<PathBuf> {
    let rel = Path::new(path);
    if path.contains('\0') || (cfg!(windows) && path.contains([':', '\\'])) || rel.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(OUTSIDE.into());
    }
    let real = root.join(rel).canonicalize().map_err(said)?;
    let below = real.strip_prefix(root).map_err(|_| OUTSIDE)?;
    let in_git = real.ancestors().take(below.components().count()).any(is_git_dir);
    if in_git || below.components().chain(rel.components()).any(|c| is_git(c.as_os_str())) {
        return Err("Git’s own files aren’t shown.".into());
    }
    Ok(real)
}

fn list(root: &Path, path: &str) -> R<Folder> {
    let dir = inside(root, path)?;
    let mut entries = Vec::new();
    let mut cut = false;
    for (n, entry) in fs::read_dir(&dir).map_err(said)?.enumerate() {
        if n >= MAX_SEEN {
            cut = true;
            break;
        }
        let Ok(entry) = entry else { continue };
        // One that isn't text can't be asked for again.
        let Ok(name) = entry.file_name().into_string() else { continue };
        if is_git(name.as_ref()) {
            continue;
        }
        let Ok(mut kind) = entry.file_type() else { continue };
        let mut away = false;
        if kind.is_symlink() {
            match entry.path().canonicalize().ok().filter(|p| p.starts_with(root)).and_then(|p| p.metadata().ok()) {
                Some(m) => kind = m.file_type(),
                None => away = true,
            }
        }
        entries.push(Entry { name, dir: kind.is_dir(), away, ignored: false, size: 0, modified: 0 });
    }
    entries.sort_by_cached_key(|e| (!e.dir, e.name.to_lowercase()));
    cut |= entries.len() > MAX_SHOWN;
    entries.truncate(MAX_SHOWN);
    entries.retain(|e| !e.dir || !is_git_dir(&dir.join(&e.name)));
    for e in entries.iter_mut().filter(|e| !e.away) {
        let Ok(m) = dir.join(&e.name).metadata() else { continue };
        e.size = m.len();
        e.modified = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
    }
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    // Only how they look: without git's answer they show as any other.
    let ignored = repo::ignored_in(&dir, &names).unwrap_or_default();
    for e in &mut entries {
        e.ignored = ignored.contains(&e.name);
    }
    Ok(Folder { entries, cut })
}

/// Opened, and only then known to be a plain file inside: what was checked may
/// have been swapped for a link meanwhile.
fn open(root: &Path, path: &str) -> R<File> {
    let real = inside(root, path)?;
    if !real.metadata().map_err(said)?.is_file() {
        return Err("It isn’t a file.".into());
    }
    let file = open_local::open_file(&real).map_err(said)?;
    let opened = file.metadata().map_err(said)?;
    if inside(root, path)? != real || !opened.is_file() || !same(&opened, &real.metadata().map_err(said)?) {
        return Err("It changed while it was opened. Try again.".into());
    }
    Ok(file)
}

#[cfg(unix)]
fn same(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (a.dev(), a.ino()) == (b.dev(), b.ino())
}
#[cfg(not(unix))]
fn same(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    a.len() == b.len() && a.modified().ok() == b.modified().ok()
}

/// By its first bytes: a name says nothing. SVG is text.
fn image(head: &[u8]) -> Option<&'static str> {
    let brand = |b: &[u8]| head.get(4..8) == Some(b"ftyp") && head.get(8..12) == Some(b);
    Some(match head {
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, ..] => "image/png",
        [0xff, 0xd8, 0xff, ..] => "image/jpeg",
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => "image/gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "image/webp",
        [0, 0, 1, 0, n, 0, ..] if *n > 0 => "image/x-icon",
        _ if brand(b"avif") => "image/avif",
        _ if brand(b"heic") || brand(b"heix") => "image/heic",
        _ => return None,
    })
}

fn read(root: &Path, path: &str) -> R<Content> {
    let mut file = open(root, path)?;
    let size = file.metadata().map_err(said)?.len();
    let mut bytes = Vec::new();
    file.by_ref().take(8 << 10).read_to_end(&mut bytes).map_err(said)?;
    let mime = image(&bytes);
    if mime.is_none() && bytes.contains(&0) {
        return Ok(Content::Binary);
    }
    let max = if mime.is_some() { MAX_IMAGE } else { MAX_TEXT };
    if size > max {
        return Ok(Content::Large { size });
    }
    // It may be growing.
    file.take(max + 1 - bytes.len() as u64).read_to_end(&mut bytes).map_err(said)?;
    if bytes.len() as u64 > max {
        return Ok(Content::Large { size: bytes.len() as u64 });
    }
    Ok(match (mime, String::from_utf8(bytes)) {
        (Some(mime), bytes) => {
            let bytes = bytes.map_or_else(|e| e.into_bytes(), String::into_bytes);
            Content::Image { mime, data: base64::engine::general_purpose::STANDARD.encode(bytes) }
        }
        (None, Ok(text)) if !text.contains('\0') => Content::Text { text },
        _ => Content::Binary,
    })
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> R<T> + Send + 'static) -> R<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// What is directly in a folder of the thread's folder; '' is that folder itself.
#[tauri::command]
pub async fn thread_files_list(app: AppHandle, session_id: String, accounts: Vec<String>, path: String) -> R<Folder> {
    let root = root(app, &session_id, &accounts).await?;
    blocking(move || list(&root, &path)).await
}

#[tauri::command]
pub async fn thread_files_read(app: AppHandle, session_id: String, accounts: Vec<String>, path: String) -> R<Content> {
    let root = root(app, &session_id, &accounts).await?;
    blocking(move || read(&root, &path)).await
}

/// Opens the file outside the app, or shows it in Finder: with `reveal`, and
/// when opening could run it.
#[tauri::command]
pub async fn thread_files_open(app: AppHandle, session_id: String, accounts: Vec<String>, path: String, reveal: bool) -> R<()> {
    let root = root(app.clone(), &session_id, &accounts).await?;
    let agents = open_local::agent_folders(app).await;
    blocking(move || open_local::open(&inside(&root, &path)?, reveal, &agents)).await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    impl Tmp {
        /// `in/` is the thread's folder, `in-side/` and `out.txt` are beside it.
        fn new() -> Tmp {
            let dir = std::env::temp_dir().join(format!("aa-files-{}", uuid::Uuid::new_v4().simple()));
            fs::create_dir_all(dir.join("in/sub/deep")).unwrap();
            fs::create_dir_all(dir.join("in-side")).unwrap();
            let t = Tmp(dir.canonicalize().unwrap());
            for (path, text) in [("out.txt", "OUT"), ("in-side/x.txt", "OUT"), ("in/a.txt", "a"), ("in/sub/b.txt", "b"), ("in/sub/deep/c.txt", "c")] {
                t.put(path, text);
            }
            t
        }
        fn put(&self, path: &str, bytes: impl AsRef<[u8]>) {
            fs::create_dir_all(self.0.join(path).parent().unwrap()).unwrap();
            fs::write(self.0.join(path), bytes).unwrap();
        }
        fn link(&self, to: impl AsRef<Path>, at: &str) {
            symlink(to, self.0.join(at)).unwrap();
        }
        fn root(&self) -> PathBuf {
            self.0.join("in")
        }
        fn read(&self, path: &str) -> R<Content> {
            read(&self.root(), path)
        }
        fn names(&self, path: &str) -> Vec<String> {
            list(&self.root(), path).unwrap().entries.into_iter().map(|e| e.name).collect()
        }
    }
    fn text(s: &str) -> R<Content> {
        Ok(Content::Text { text: s.into() })
    }

    #[test]
    fn a_path_stays_in_the_folder() {
        let t = Tmp::new();
        assert_eq!(t.read("a.txt"), text("a"));
        assert_eq!(t.read("sub/deep/c.txt"), text("c"));
        let abs = t.0.join("out.txt");
        let own = t.0.join("in/a.txt");
        for bad in ["../out.txt", "sub/../../out.txt", "sub/../a.txt", "..", "/etc/hosts", "./../out.txt", "../in-side/x.txt", "a\0b", abs.to_str().unwrap(), own.to_str().unwrap()] {
            assert_eq!(t.read(bad), Err(OUTSIDE.into()), "{bad:?}");
            assert_eq!(list(&t.root(), bad).unwrap_err(), OUTSIDE, "{bad:?}");
        }
        assert_eq!(t.read("none.txt"), Err(GONE.into()));
        assert_eq!(t.read("a.txt/x"), Err(GONE.into()));
        assert!(t.read("").is_err() && t.read("sub").is_err());
    }

    #[test]
    fn links_count_by_where_they_lead() {
        let t = Tmp::new();
        t.link("sub/b.txt", "in/near");
        t.link("sub", "in/near-dir");
        t.link("../out.txt", "in/far");
        t.link(t.0.join("in-side"), "in/far-dir");
        t.link("far", "in/far-twice");
        t.link("nowhere", "in/broken");
        t.link("loop", "in/loop");
        assert_eq!(t.read("near"), text("b"));
        assert_eq!(t.read("near-dir/deep/c.txt"), text("c"));
        for bad in ["far", "far-dir/x.txt", "far-twice"] {
            assert_eq!(t.read(bad), Err(OUTSIDE.into()), "{bad}");
        }
        assert_eq!(list(&t.root(), "far-dir").unwrap_err(), OUTSIDE);
        assert!(t.read("broken").is_err() && t.read("loop").is_err());
        let all = list(&t.root(), "").unwrap().entries;
        let by = |name: &str| all.iter().find(|e| e.name == name).map(|e| (e.dir, e.away, e.size)).unwrap();
        assert_eq!(by("near"), (false, false, 1));
        assert!(by("near-dir").0 && !by("near-dir").1);
        // Nothing is told of what is outside, not even its size or kind.
        for bad in ["far", "far-dir", "far-twice", "broken", "loop"] {
            assert_eq!(by(bad), (false, true, 0), "{bad}");
        }
    }

    #[test]
    fn gits_own_files_are_hidden() {
        let t = Tmp::new();
        t.put("in/.git/config", "secret");
        t.put("in/.gitignore", "x");
        t.link(".git", "in/way");
        assert_eq!(t.names(""), ["sub", "way", ".gitignore", "a.txt"]);
        // As with worktrees beside a bare repository.
        for d in ["objects", "refs"] {
            fs::create_dir_all(t.root().join("sub/.bare").join(d)).unwrap();
        }
        t.put("in/sub/.bare/HEAD", "ref: refs/heads/main");
        t.put("in/sub/.bare/config", "secret");
        t.put("in/sub/.git", "gitdir: ./.bare");
        assert_eq!(t.names("sub"), ["deep", "b.txt"]);
        for bad in [".git/config", ".GIT/config", "way/config", "sub/.bare/config", "sub/.bare/refs", "sub/.git"] {
            assert!(t.read(bad).is_err(), "{bad}");
        }
        assert!(list(&t.root(), ".git").is_err() && list(&t.root(), "way").is_err());
    }

    #[test]
    fn one_level_with_what_git_ignores() {
        let t = Tmp::new();
        let git = |args: &[&str]| assert!(std::process::Command::new("git").args(args).current_dir(t.root()).status().unwrap().success());
        git(&["init", "-q"]);
        t.put("in/.gitignore", "build/\n*.log\n--*\n");
        for f in ["in/build/x", "in/sub/new\nline.log", "in/sub/--help", "in/sub/план.txt", "in/sub/-z"] {
            t.put(f, "x");
        }
        let ignored = |path: &str| -> Vec<String> { list(&t.root(), path).unwrap().entries.into_iter().filter(|e| e.ignored).map(|e| e.name).collect() };
        assert_eq!(ignored(""), ["build"]);
        assert_eq!(ignored("sub"), ["--help", "new\nline.log"]);
        assert_eq!(ignored("build"), ["x"]);
        assert_eq!(t.names("sub"), ["deep", "--help", "-z", "b.txt", "new\nline.log", "план.txt"]);
    }

    #[test]
    fn a_big_folder_is_cut_and_says_so() {
        let t = Tmp::new();
        for i in 0..MAX_SHOWN + 5 {
            t.put(&format!("in/many/{i:05}"), "");
        }
        t.put("in/many/zz/x", "");
        let f = list(&t.root(), "many").unwrap();
        assert!(f.cut && f.entries.len() == MAX_SHOWN && f.entries[0].name == "zz");
        assert!(!list(&t.root(), "sub").unwrap().cut);
    }

    #[test]
    fn says_what_a_file_is() {
        let t = Tmp::new();
        t.put("in/empty", "");
        t.put("in/bin", [1, 2, 0, 3]);
        t.put("in/latin", [b'a', 0xe9, b'b']);
        t.put("in/late", [vec![b'a'; 9 << 10], vec![0]].concat());
        t.put("in/pic.txt", b"\x89PNG\r\n\x1a\n\0\0");
        t.put("in/fake.png", "<script>");
        t.put("in/page.html", "<script>1</script>");
        t.put("in/just", vec![b'a'; MAX_TEXT as usize]);
        t.put("in/large", vec![b'a'; MAX_TEXT as usize + 1]);
        assert_eq!(t.read("empty"), text(""));
        for f in ["bin", "latin", "late"] {
            assert_eq!(t.read(f), Ok(Content::Binary), "{f}");
        }
        assert!(matches!(t.read("pic.txt"), Ok(Content::Image { mime: "image/png", .. })));
        assert_eq!(t.read("fake.png"), text("<script>"));
        assert_eq!(t.read("page.html"), text("<script>1</script>"));
        assert!(matches!(t.read("just"), Ok(Content::Text { .. })));
        assert_eq!(t.read("large"), Ok(Content::Large { size: MAX_TEXT + 1 }));
        // Reading a pipe would wait forever.
        assert!(std::process::Command::new("mkfifo").arg(t.root().join("pipe")).status().unwrap().success());
        assert!(t.read("pipe").is_err());
    }

    #[test]
    fn looking_makes_no_folder() {
        let id = "0f0f0f0f-0000";
        let dir = own_dir(id).unwrap();
        assert!(dir.ends_with("AgentArea/0f0f0f0f") && !dir.exists());
    }

    #[test]
    fn the_folder_comes_from_the_saved_thread() {
        let t = Tmp::new();
        let row = |cwd: Option<PathBuf>, runner: &str, owner: Option<&str>| threads_db::Whereabouts {
            cwd: cwd.map(|p| p.display().to_string()),
            runner: Some(runner.into()),
            owner: owner.map(String::from),
        };
        let ann = ["ann".to_string(), "ann@test".to_string()];
        let of = |rows, accounts: &[String]| folder_of(rows, accounts, || Ok(t.0.join("in-side")));
        let here = || Some(t.root());
        for owner in [None, Some(""), Some("ann"), Some("ann@test")] {
            assert_eq!(of(vec![row(here(), "claude", owner)], &ann), Ok(t.root()), "{owner:?}");
        }
        assert_eq!(of(vec![row(None, "codex", None)], &[]), Ok(t.0.join("in-side")));
        let refused = |rows, accounts: &[String], why: &str| assert!(of(rows, accounts).unwrap_err().contains(why), "{why}");
        refused(vec![], &ann, "isn’t saved yet");
        refused(vec![row(here(), "claude", Some("bob"))], &ann, "another account");
        refused(vec![row(here(), "claude", Some("ann"))], &[], "another account");
        refused(vec![row(here(), "cloud", None)], &ann, "doesn’t work in a folder");
        refused(vec![row(Some("in".into()), "claude", None)], &ann, "full path");
        refused(vec![row(Some(t.0.join("gone")), "claude", None)], &ann, "isn’t there");
        refused(vec![row(Some(t.0.join("out.txt")), "claude", None)], &ann, "isn’t there");
        refused(vec![row(here(), "claude", None), row(Some(t.0.clone()), "claude", None)], &ann, "twice");
        for d in ["bare/objects", "bare/refs", "repo/.git/hooks"] {
            fs::create_dir_all(t.0.join(d)).unwrap();
        }
        t.put("bare/HEAD", "x");
        refused(vec![row(Some(t.0.join("bare")), "claude", None)], &ann, "git’s own");
        refused(vec![row(Some(t.0.join("repo/.git/hooks")), "claude", None)], &ann, "git’s own");
        // Another account's copy doesn't stand in the way of one's own.
        assert_eq!(of(vec![row(Some(t.0.clone()), "claude", Some("bob")), row(here(), "claude", Some("ann"))], &ann), Ok(t.root()));
    }
}
