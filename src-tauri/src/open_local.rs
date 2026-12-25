//! Opening a file or folder of this computer that a chat or a thread's folder
//! names. Agents write those names and the files, also ones that follow text
//! from outsiders, so a click must never run anything.
//!
//! Only kinds that are merely shown open, in the app the user has for the kind,
//! named outright: a file can carry a choice of its own, and `open` with the
//! file alone would follow it. All else is shown in Finder. On Windows and
//! Linux everything is only shown in its folder.

use std::fs::{self, File};
use std::path::{Path, PathBuf};

/// Kinds that are only shown. No scripts, pages, SVG, archives or installers.
#[cfg(target_os = "macos")]
const TEXT: [&str; 24] = [
    "md", "markdown", "txt", "log", "json", "jsonl", "yaml", "yml", "toml", "csv", "tsv", "ts", "tsx", "jsx", "css", "scss", "rs", "go", "swift",
    "kt", "c", "h", "cpp", "sql",
];
#[cfg(target_os = "macos")]
const PREVIEWED: [&str; 10] = ["png", "jpg", "jpeg", "gif", "webp", "avif", "heic", "bmp", "tiff", "pdf"];
#[cfg(target_os = "macos")]
const OTHER: [&str; 11] = ["docx", "xlsx", "pptx", "mp4", "mov", "m4v", "mp3", "m4a", "wav", "aac", "flac"];
#[cfg(target_os = "macos")]
const TEXTEDIT: &str = "/System/Applications/TextEdit.app";
#[cfg(target_os = "macos")]
const PREVIEW: &str = "/System/Applications/Preview.app";

/// Editors and viewers, by bundle id: they show what they are given. Terminals
/// also offer to read code, and browsers PDF; they run a file that was swapped
/// for another before they got to it.
#[cfg(target_os = "macos")]
const KNOWN: [&str; 34] = [
    "com.apple.TextEdit", "com.apple.dt.Xcode", "com.microsoft.VSCode", "com.microsoft.VSCodeInsiders", "com.vscodium", "com.todesktop.230313mzl4w4u92", "com.exafunction.windsurf",
    "dev.zed.Zed", "com.sublimetext.3", "com.sublimetext.4", "com.barebones.bbedit", "com.panic.Nova", "com.macromates.TextMate", "com.coteditor.CotEditor", "abnerworks.Typora",
    "com.jetbrains.intellij", "com.jetbrains.intellij.ce", "com.jetbrains.WebStorm", "com.jetbrains.pycharm", "com.jetbrains.goland", "com.jetbrains.rustrover",
    "com.apple.Preview", "com.apple.QuickTimePlayerX", "com.apple.Music", "org.videolan.vlc", "com.colliderli.iina",
    "com.apple.iWork.Numbers", "com.apple.iWork.Pages", "com.apple.iWork.Keynote", "com.microsoft.Word", "com.microsoft.Excel", "com.microsoft.Powerpoint",
    "com.adobe.Reader", "com.adobe.Acrobat.Pro",
];

#[cfg(target_os = "macos")]
#[derive(Debug, PartialEq)]
enum Choice {
    /// this app, by its path
    App(String),
    /// only pointed at: folders, programs, and all that isn't known to be harmless
    Finder,
}

/// Opened, never waiting: a pipe put there would wait for someone to write.
pub fn open_file(real: &Path) -> std::io::Result<File> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)] // O_NONBLOCK
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut opts, if cfg!(target_os = "linux") { 0o4000 } else { 0x4 });
    opts.open(real)
}

/// `real`: with every link resolved.
#[cfg(target_os = "macos")]
fn choose(real: &Path, agents: &[PathBuf]) -> Choice {
    let Ok(file) = open_file(real) else { return Choice::Finder };
    let Ok(m) = file.metadata() else { return Choice::Finder };
    let runs = std::os::unix::fs::PermissionsExt::mode(&m.permissions()) & 0o111 != 0;
    let asks = mac::has(&file, c"com.apple.LaunchServices.OpenWith") || mac::has(&file, c"com.apple.ResourceFork");
    let ext = real.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !m.is_file() || runs || asks {
        return Choice::Finder;
    }
    let Some(app) = app_of(&ext, agents) else { return Choice::Finder };
    // Still the file that was looked at, and not a link put in its place. What
    // happens after this is up to an app that only shows it.
    let id = |m: &fs::Metadata| (std::os::unix::fs::MetadataExt::dev(m), std::os::unix::fs::MetadataExt::ino(m));
    let still = fs::symlink_metadata(real).is_ok_and(|now| id(&now) == id(&m)) && real.canonicalize().is_ok_and(|now| now == real);
    if still { Choice::App(app) } else { Choice::Finder }
}

/// Where the app really is, if that is a place for installed apps and not in a
/// folder agents work in. Any app can claim any id, and macOS finds those in an
/// agent's folder too.
#[cfg(target_os = "macos")]
fn installed(app: &Path, agents: &[PathBuf]) -> Option<PathBuf> {
    let own = std::env::var_os("HOME").map(|h| Path::new(&h).join("Applications"));
    let places = ["/Applications", "/System/Applications", "/System/Library/CoreServices"].map(PathBuf::from).into_iter().chain(own);
    let real = app.canonicalize().ok()?;
    let within = |dir: PathBuf| dir.canonicalize().is_ok_and(|dir| real.starts_with(dir));
    (places.into_iter().any(within) && !agents.iter().cloned().any(within)).then_some(real)
}

/// The app a harmless kind opens in: the user's, if it is known.
#[cfg(target_os = "macos")]
fn app_of(ext: &str, agents: &[PathBuf]) -> Option<String> {
    let known = |kind: &str| {
        let app = installed(Path::new(&mac::app_for(kind)?), agents)?.to_str()?.to_string();
        mac::bundle_id(&app).is_some_and(|id| KNOWN.contains(&id.as_str())).then_some(app)
    };
    if TEXT.contains(&ext) {
        // To macOS .ts is a video.
        return known(if ext == "ts" { "tsx" } else { ext }).or_else(|| known("txt")).or_else(|| Some(TEXTEDIT.into()));
    }
    let preview = PREVIEWED.contains(&ext).then(|| PREVIEW.to_string());
    (preview.is_some() || OTHER.contains(&ext)).then(|| known(ext)).flatten().or(preview)
}

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::{c_char, c_int, c_void, CStr};
    use std::fs::File;
    use std::os::fd::AsRawFd;

    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::{msg_send, sel};
    use objc2_foundation::NSString;

    extern "C" {
        fn fgetxattr(fd: c_int, name: *const c_char, value: *mut c_void, size: usize, position: u32, options: c_int) -> isize;
    }
    const ENOATTR: i32 = 93;
    const ENOTSUP: i32 = 45;

    /// Whether the file carries this attribute; also when that can't be told.
    pub fn has(file: &File, name: &CStr) -> bool {
        let size = unsafe { fgetxattr(file.as_raw_fd(), name.as_ptr(), std::ptr::null_mut(), 0, 0, 0) };
        size >= 0 || !matches!(std::io::Error::last_os_error().raw_os_error(), Some(ENOATTR | ENOTSUP))
    }

    fn workspace() -> Option<Retained<AnyObject>> {
        let class = AnyClass::get(c"NSWorkspace")?;
        unsafe { msg_send![class, sharedWorkspace] }
    }

    pub fn bundle_id(app: &str) -> Option<String> {
        autoreleasepool(|_| unsafe {
            let bundle: Option<Retained<AnyObject>> = msg_send![AnyClass::get(c"NSBundle")?, bundleWithPath: &*NSString::from_str(app)];
            let id: Option<Retained<NSString>> = msg_send![&*bundle?, bundleIdentifier];
            id.map(|id| id.to_string())
        })
    }

    /// The user's app for a kind of file, whatever a single file asks for.
    pub fn app_for(ext: &str) -> Option<String> {
        autoreleasepool(|_| unsafe {
            let types = AnyClass::get(c"UTType")?;
            let kind: Option<Retained<AnyObject>> = msg_send![types, typeWithFilenameExtension: &*NSString::from_str(ext)];
            let (kind, shared) = (kind?, workspace()?);
            // Since macOS 12.
            let knows: bool = msg_send![&*shared, respondsToSelector: sel!(URLForApplicationToOpenContentType:)];
            if !knows {
                return None;
            }
            let app: Option<Retained<AnyObject>> = msg_send![&*shared, URLForApplicationToOpenContentType: &*kind];
            let path: Option<Retained<NSString>> = msg_send![&*app?, path];
            path.map(|p| p.to_string())
        })
    }
}

/// Opens it if it is harmless, else shows it in Finder. `real`: with every link
/// resolved; `agents`: the folders agents work in.
pub fn open(real: &Path, reveal: bool, agents: &[PathBuf]) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if !reveal {
        if let Choice::App(app) = choose(real, agents) {
            let mut cmd = std::process::Command::new("/usr/bin/open");
            if cmd.arg("-a").arg(app).arg(real).stderr(std::process::Stdio::null()).status().is_ok_and(|s| s.success()) {
                return Ok(());
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (reveal, agents);
    tauri_plugin_opener::reveal_item_in_dir(real).map_err(|e| e.to_string())
}

/// The path a chat names, with every link resolved.
fn resolve(path: &str) -> Result<PathBuf, String> {
    let p = Path::new(path);
    // On Windows, looking at `\\host\x` alone sends that host the user's login.
    if !p.is_absolute() || path.starts_with("\\\\") || path.starts_with("//") {
        return Err("It isn’t a full path on this computer.".into());
    }
    p.canonicalize().map_err(|e| e.to_string())
}

/// The folders of all saved threads. Not known: everywhere, which leaves the
/// system's own apps.
pub async fn agent_folders(app: tauri::AppHandle) -> Vec<PathBuf> {
    let own = std::env::var_os("HOME").map(|h| Path::new(&h).join("AgentArea"));
    let of = crate::threads_db::folders(app).await.unwrap_or_else(|_| vec!["/".into()]);
    of.into_iter().map(PathBuf::from).chain(own).collect()
}

/// Opens a file a chat names, or shows it in Finder: with `reveal`, and when it
/// is a folder or opening could run something.
#[tauri::command]
pub async fn open_local(app: tauri::AppHandle, path: String, reveal: bool) -> Result<(), String> {
    let agents = agent_folders(app).await;
    tauri::async_runtime::spawn_blocking(move || open(&resolve(&path)?, reveal, &agents)).await.map_err(|e| e.to_string())?
}

/// By which app would be chosen: nothing is launched.
#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::process::Command;

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    impl Tmp {
        fn new() -> Tmp {
            let dir = std::env::temp_dir().join(format!("aa-open-{}", uuid::Uuid::new_v4().simple()));
            fs::create_dir_all(&dir).unwrap();
            Tmp(dir.canonicalize().unwrap())
        }
        fn put(&self, path: &str) -> PathBuf {
            let p = self.0.join(path);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, "echo hi").unwrap();
            p
        }
    }
    fn chosen(p: &Path) -> Choice {
        choose(&resolve(p.to_str().unwrap()).unwrap(), &[])
    }
    fn attribute(p: &Path, name: &str, value: &str) {
        assert!(Command::new("/usr/bin/xattr").args(["-w", name, value]).arg(p).status().unwrap().success());
    }

    #[test]
    fn harmless_kinds_open_in_the_app_for_the_kind() {
        let t = Tmp::new();
        // Every kind of text and picture opens somewhere, and only in a known app.
        for ext in TEXT.iter().chain(&PREVIEWED).chain(&["PNG"]) {
            let Choice::App(app) = chosen(&t.put(&format!("x.{ext}"))) else { panic!("{ext}") };
            assert!(KNOWN.contains(&mac::bundle_id(&app).unwrap().as_str()), "{ext}: {app}");
        }
        for ext in OTHER {
            if let Choice::App(app) = chosen(&t.put(&format!("x.{ext}"))) {
                assert!(KNOWN.contains(&mac::bundle_id(&app).unwrap().as_str()), "{ext}: {app}");
            }
        }
    }

    #[test]
    fn no_known_app_runs_files() {
        for (app, id) in [(TEXTEDIT, "com.apple.TextEdit"), (PREVIEW, "com.apple.Preview")] {
            assert_eq!(mac::bundle_id(app).as_deref(), Some(id));
        }
        for app in ["/System/Applications/Utilities/Terminal.app", "/System/Applications/Utilities/Script Editor.app", "/System/Library/CoreServices/Finder.app", "/none/such.app"] {
            assert!(!mac::bundle_id(app).is_some_and(|id| KNOWN.contains(&id.as_str())), "{app}");
        }
    }

    #[test]
    fn what_could_run_is_only_shown() {
        let t = Tmp::new();
        for f in [
            "a.command", "a.sh", "a.tool", "a.py", "a.js", "a.html", "a.svg", "a.terminal", "a.webloc", "a.inetloc", "a.fileloc", "a.scpt", "a.workflow", "a.jar", "a.pkg",
            "a.dmg", "a.zip", "a.docm", "a.xls", "Makefile", "a.txt.command", ".zshrc",
        ] {
            assert_eq!(chosen(&t.put(f)), Choice::Finder, "{f}");
        }
    }

    #[test]
    fn an_app_outside_the_applications_folders_is_not_trusted() {
        let t = Tmp::new();
        t.put("VSCode.app/Contents/x");
        fs::write(t.0.join("VSCode.app/Contents/Info.plist"), "<plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>com.microsoft.VSCode</string></dict></plist>").unwrap();
        let fake = t.0.join("VSCode.app");
        assert_eq!(mac::bundle_id(fake.to_str().unwrap()).as_deref(), Some("com.microsoft.VSCode"));
        let at = |app: &Path, agents: &[&str]| installed(app, &agents.iter().map(PathBuf::from).collect::<Vec<_>>());
        for bad in [&fake, &t.0.join("none.app"), Path::new("/Applications/../tmp")] {
            assert_eq!(at(bad, &[]), None, "{bad:?}");
        }
        // By where it really is, and that is what gets launched.
        symlink(TEXTEDIT, t.0.join("link.app")).unwrap();
        assert_eq!(at(&t.0.join("link.app"), &[]), Some(TEXTEDIT.into()));
        // A thread that works where apps are can write one there.
        assert_eq!(at(Path::new(TEXTEDIT), &["/none", t.0.to_str().unwrap()]), Some(TEXTEDIT.into()));
        for agents in ["/System/Applications", "/System", "/"] {
            assert_eq!(at(Path::new(TEXTEDIT), &[agents]), None, "{agents}");
        }
        // Even then text opens: in the system's own editor, which nobody can replace.
        assert_eq!(app_of("md", &["/".into()]), Some(TEXTEDIT.into()));
        assert_eq!(app_of("docx", &["/".into()]), None);
    }

    #[test]
    fn a_file_does_not_choose_its_app() {
        let t = Tmp::new();
        let f = t.put("notes.txt");
        attribute(&f, "com.apple.metadata:x", "harmless");
        assert!(matches!(chosen(&f), Choice::App(_)));
        attribute(&f, "com.apple.LaunchServices.OpenWith", "<plist version=\"1.0\"><dict><key>bundleidentifier</key><string>com.apple.Terminal</string></dict></plist>");
        assert_eq!(chosen(&f), Choice::Finder);
        let fork = t.put("fork.txt");
        attribute(&fork, "com.apple.ResourceFork", "x");
        assert_eq!(chosen(&fork), Choice::Finder);
    }

    #[test]
    fn an_execute_bit_is_enough() {
        let t = Tmp::new();
        for mode in [0o744, 0o654, 0o645] {
            let f = t.put("notes.txt");
            fs::set_permissions(&f, fs::Permissions::from_mode(mode)).unwrap();
            assert_eq!(chosen(&f), Choice::Finder, "{mode:o}");
        }
    }

    #[test]
    fn a_link_counts_as_what_it_leads_to() {
        let t = Tmp::new();
        let (script, words) = (t.put("run.command"), t.put("words.txt"));
        symlink(&script, t.0.join("notes.txt")).unwrap();
        symlink("notes.txt", t.0.join("twice.txt")).unwrap();
        symlink(&words, t.0.join("words.command")).unwrap();
        assert_eq!(chosen(&t.0.join("notes.txt")), Choice::Finder);
        assert_eq!(chosen(&t.0.join("twice.txt")), Choice::Finder);
        assert!(matches!(chosen(&t.0.join("words.command")), Choice::App(_)));
    }

    #[test]
    fn folders_and_programs_are_only_shown() {
        let t = Tmp::new();
        t.put("plain/a.txt");
        t.put("Evil.app/Contents/MacOS/Evil");
        t.put("notes.txt/Contents/MacOS/x");
        symlink("Evil.app", t.0.join("docs")).unwrap();
        symlink("Evil.app", t.0.join("docs.txt")).unwrap();
        for f in ["plain", "Evil.app", "notes.txt", "docs", "docs.txt"] {
            assert_eq!(chosen(&t.0.join(f)), Choice::Finder, "{f}");
        }
        assert_eq!(chosen(Path::new("/System/Applications/Calculator.app")), Choice::Finder);
    }

    /// `choose` gets a real path; one that is a link by then was swapped.
    #[test]
    fn a_link_put_in_the_files_place_is_noticed() {
        let t = Tmp::new();
        let real = resolve(t.put("notes.txt").to_str().unwrap()).unwrap();
        assert!(matches!(choose(&real, &[]), Choice::App(_)));
        t.put("other.txt");
        fs::remove_file(&real).unwrap();
        symlink("other.txt", &real).unwrap();
        assert_eq!(choose(&real, &[]), Choice::Finder);
    }

    #[test]
    fn only_full_paths() {
        for bad in ["a.txt", "../a.txt", "", "~/a.txt", "//host/x", "\\\\host\\x", "/none/such"] {
            assert!(resolve(bad).is_err(), "{bad}");
        }
        let t = Tmp::new();
        assert!(Command::new("mkfifo").arg(t.0.join("pipe.txt")).status().unwrap().success());
        assert_eq!(chosen(&t.0.join("pipe.txt")), Choice::Finder);
    }
}
