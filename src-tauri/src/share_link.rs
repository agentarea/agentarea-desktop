//! `agentarea://share?…` links, which open a shared session in the app. macOS
//! hands them over once the installed app names the scheme (Info.plist). The
//! link is anyone's text: it is only passed on, and the frontend checks it and
//! opens nothing but the read-only view (src/lib/shares.ts).

use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, State, Url};

const EVENT: &str = "share-link";
const MAX: usize = 2000;

/// The last link, until the window asks for it: it may have started the app.
#[derive(Default)]
pub struct Pending(Mutex<Option<String>>);

fn wanted(url: &Url) -> bool {
    url.scheme() == "agentarea" && url.host_str() == Some("share") && url.as_str().len() <= MAX
}

pub fn opened(app: &AppHandle, urls: &[Url]) {
    let Some(url) = urls.iter().find(|u| wanted(u)) else { return };
    *app.state::<Pending>().0.lock().unwrap() = Some(url.to_string());
    let _ = app.emit(EVENT, ());
    if let Some(w) = app.webview_windows().values().next() {
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

#[tauri::command]
pub fn share_link_take(pending: State<Pending>) -> Option<String> {
    pending.0.lock().unwrap().take()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_share_links_are_passed_on() {
        let ok = |s: &str| wanted(&Url::parse(s).unwrap());
        assert!(ok("agentarea://share?w=acme&f=x"));
        assert!(!ok("agentarea://files/x") && !ok("https://share/?w=acme") && !ok(&format!("agentarea://share?f={}", "x".repeat(MAX))));
    }
}
