//! Native notifications on macOS: a click opens the item, a question can be
//! answered in place, and a newer one about the same thing takes the older
//! one's place. The notification plugin can do none of that there; elsewhere
//! (and in a macOS build that isn't an app bundle, which the system refuses)
//! `notify_state` says "unavailable" and the frontend uses the plugin.
//!
//! What was clicked or typed is only handed on: src/lib/notify.ts decides what
//! it opens, and whether an answer still has its question.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

const EVENT: &str = "notification-response";

#[derive(Deserialize)]
pub struct Notice {
    /// one per thing: a newer one with the same id replaces the older
    id: String,
    /// kept together in Notification Center
    group: String,
    title: String,
    subtitle: Option<String>,
    body: String,
    /// what it is about, given back as it is
    target: String,
    /// offer a field to answer in
    reply: bool,
}

#[derive(Clone, Serialize, Debug, PartialEq)]
pub struct Response {
    target: String,
    /// typed in the notification; None: it was clicked
    text: Option<String>,
}

/// What the user did, until the window asks for it: a click may have started the app.
#[derive(Default)]
pub struct Notices(Mutex<Vec<Response>>);

fn responded(app: &AppHandle, response: Response) {
    let typed = response.text.is_some();
    app.state::<Notices>().0.lock().unwrap().push(response);
    let _ = app.emit(EVENT, ());
    if !typed {
        front(app);
    }
}

fn front(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.show();
    if let Some(w) = app.webview_windows().values().next() {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Before the app has finished launching, or a click that started it is lost.
pub fn init(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    mac::init(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[tauri::command]
pub fn notify_take(notices: State<Notices>) -> Vec<Response> {
    std::mem::take(&mut *notices.0.lock().unwrap())
}

/// "unavailable" | "unasked" | "denied" | "granted"
#[tauri::command]
pub async fn notify_state() -> String {
    #[cfg(target_os = "macos")]
    return mac::state().await.into();
    #[cfg(not(target_os = "macos"))]
    "unavailable".into()
}

/// The system's own question, once; later calls answer with what was chosen.
#[tauri::command]
pub async fn notify_ask() -> Result<String, String> {
    #[cfg(target_os = "macos")]
    mac::ask().await?;
    Ok(notify_state().await)
}

#[tauri::command]
pub async fn notify_show(notice: Notice) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return mac::show(notice).await;
    #[cfg(not(target_os = "macos"))]
    {
        let Notice { id: _, group: _, title: _, subtitle: _, body: _, target: _, reply: _ } = notice;
        Err("unavailable".into())
    }
}

/// Takes shown ones back; without ids, all of them.
#[tauri::command]
pub fn notify_remove(ids: Option<Vec<String>>) {
    #[cfg(target_os = "macos")]
    mac::remove(ids);
    #[cfg(not(target_os = "macos"))]
    let _ = ids;
}

#[tauri::command]
pub fn notify_front(app: AppHandle) {
    front(&app);
}

/// The system's settings for this app's notifications.
#[tauri::command]
pub fn notify_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return mac::settings();
    #[cfg(not(target_os = "macos"))]
    Err("unavailable".into())
}

#[cfg(target_os = "macos")]
mod mac {
    use std::sync::Mutex;

    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, AnyThread, DefinedClass};
    use objc2_foundation::{ns_string, NSArray, NSBundle, NSDictionary, NSError, NSSet, NSString};
    use objc2_user_notifications::*;
    use tauri::AppHandle;

    use super::{Notice, Response};

    /// Category of the ones that offer an answer, and its action.
    const QUESTION: &str = "question";
    const REPLY: &str = "reply";
    const TARGET: &str = "target";

    struct Ivars {
        app: AppHandle,
    }

    define_class!(
        // SAFETY: NSObject has no subclassing requirements, and there is no Drop.
        #[unsafe(super(NSObject))]
        #[name = "AgentAreaNotifications"]
        #[ivars = Ivars]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            // The frontend sends none for what is on screen, so the rest is shown in front too.
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(&self, _: &UNUserNotificationCenter, _: &UNNotification, done: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>) {
                done.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List | UNNotificationPresentationOptions::Sound,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(&self, _: &UNUserNotificationCenter, response: &UNNotificationResponse, done: &DynBlock<dyn Fn()>) {
                if let Some(r) = read(response) {
                    super::responded(&self.ivars().app, r);
                }
                done.call(());
            }
        }
    );

    fn read(response: &UNNotificationResponse) -> Option<Response> {
        let info = response.notification().request().content().userInfo();
        let target = info.objectForKey(&NSString::from_str(TARGET))?.downcast::<NSString>().ok()?.to_string();
        let action = response.actionIdentifier().to_string();
        // SAFETY: a constant of the framework.
        let clicked = action == unsafe { UNNotificationDefaultActionIdentifier }.to_string();
        let text = match response.downcast_ref::<UNTextInputNotificationResponse>() {
            Some(t) if action == REPLY => Some(t.userText().to_string()),
            _ if clicked => None,
            _ => return None,
        };
        Some(Response { target, text })
    }

    /// Only an app bundle has a notification center: asking for it elsewhere ends the process.
    fn center() -> Option<Retained<UNUserNotificationCenter>> {
        let bundle = NSBundle::mainBundle();
        let is_app = bundle.bundleIdentifier().is_some() && bundle.bundlePath().to_string().ends_with(".app");
        is_app.then(UNUserNotificationCenter::currentNotificationCenter)
    }

    pub fn init(app: &AppHandle) {
        let Some(center) = center() else { return };
        let delegate = Delegate::alloc().set_ivars(Ivars { app: app.clone() });
        // SAFETY: NSObject's init.
        let delegate: Retained<Delegate> = unsafe { msg_send![super(delegate), init] };
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The center holds it weakly, and it lives as long as the app.
        std::mem::forget(delegate);
        // Answering on a locked screen would be anyone's answer.
        let reply = UNTextInputNotificationAction::actionWithIdentifier_title_options_textInputButtonTitle_textInputPlaceholder(
            &NSString::from_str(REPLY),
            ns_string!("Reply"),
            UNNotificationActionOptions::AuthenticationRequired,
            ns_string!("Send"),
            ns_string!("Your answer"),
        );
        let question = UNNotificationCategory::categoryWithIdentifier_actions_intentIdentifiers_options(
            &NSString::from_str(QUESTION),
            &NSArray::from_retained_slice(&[reply.into_super()]),
            &NSArray::new(),
            UNNotificationCategoryOptions::empty(),
        );
        center.setNotificationCategories(&NSSet::from_retained_slice(&[question]));
    }

    /// A completion block and what waits for it.
    fn once<T: Send + 'static>() -> (impl Fn(T) + 'static, tauri::async_runtime::Receiver<T>) {
        let (tx, rx) = tauri::async_runtime::channel(1);
        let tx = Mutex::new(Some(tx));
        let send = move |v| {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.try_send(v);
            }
        };
        (send, rx)
    }

    pub async fn state() -> &'static str {
        let mut rx = {
            let Some(center) = center() else { return "unavailable" };
            let (send, rx) = once();
            let done = RcBlock::new(move |s: std::ptr::NonNull<UNNotificationSettings>| {
                // SAFETY: valid for the call.
                let status = unsafe { s.as_ref() }.authorizationStatus();
                send(match status {
                    UNAuthorizationStatus::NotDetermined => "unasked",
                    UNAuthorizationStatus::Denied => "denied",
                    _ => "granted",
                });
            });
            center.getNotificationSettingsWithCompletionHandler(&done);
            rx
        };
        rx.recv().await.unwrap_or("unavailable")
    }

    /// SAFETY of the pointer: null, or valid for the call that gives it.
    fn text(e: *mut NSError) -> Option<String> {
        unsafe { e.as_ref() }.map(|e| e.localizedDescription().to_string())
    }

    pub async fn ask() -> Result<(), String> {
        let mut rx = {
            let Some(center) = center() else { return Ok(()) };
            let (send, rx) = once();
            let done = RcBlock::new(move |_: Bool, e: *mut NSError| send(text(e)));
            center.requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound, &done);
            rx
        };
        // Refusing is an error to the system too; `notify_state` tells which it was.
        if let Some(e) = rx.recv().await.flatten() {
            eprintln!("asking to notify: {e}");
        }
        Ok(())
    }

    pub async fn show(n: Notice) -> Result<(), String> {
        let mut rx = {
            let center = center().ok_or("unavailable")?;
            let content = UNMutableNotificationContent::new();
            content.setTitle(&NSString::from_str(&n.title));
            if let Some(s) = &n.subtitle {
                content.setSubtitle(&NSString::from_str(s));
            }
            content.setBody(&NSString::from_str(&n.body));
            content.setThreadIdentifier(&NSString::from_str(&n.group));
            content.setSound(Some(&UNNotificationSound::defaultSound()));
            if n.reply {
                content.setCategoryIdentifier(&NSString::from_str(QUESTION));
            }
            let target = NSString::from_str(&n.target);
            let info = NSDictionary::from_slices(&[&*NSString::from_str(TARGET)], &[&*target]);
            // SAFETY: strings only, as a property list needs.
            unsafe { content.setUserInfo(info.cast_unchecked()) };
            let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(&n.id), &content, None);
            let (send, rx) = once();
            let done = RcBlock::new(move |e: *mut NSError| send(text(e)));
            center.addNotificationRequest_withCompletionHandler(&request, Some(&done));
            rx
        };
        rx.recv().await.flatten().map_or(Ok(()), Err)
    }

    pub fn remove(ids: Option<Vec<String>>) {
        let Some(center) = center() else { return };
        match ids {
            Some(ids) => {
                let ids: Vec<_> = ids.iter().map(|i| NSString::from_str(i)).collect();
                center.removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(&ids));
            }
            None => center.removeAllDeliveredNotifications(),
        }
    }

    pub fn settings() -> Result<(), String> {
        let id = NSBundle::mainBundle().bundleIdentifier().map(|i| i.to_string()).unwrap_or_default();
        let url = format!("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id={id}");
        let status = std::process::Command::new("/usr/bin/open").arg(url).status().map_err(|e| e.to_string())?;
        status.success().then_some(()).ok_or_else(|| "System Settings didn’t open".into())
    }

    #[cfg(test)]
    mod tests {
        #[test]
        fn no_notification_center_outside_an_app_bundle() {
            assert!(super::center().is_none());
            assert_eq!(tauri::async_runtime::block_on(super::state()), "unavailable");
            super::remove(None);
        }
    }
}
