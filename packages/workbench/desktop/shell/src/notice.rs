// desktop/shell/src/notice.rs — a desktop notification the page asks for
// (web/src/lib/desktop-notices.js), sent to the session's notification server
// over D-Bus.
//
// The page's own `Notification` cannot do it here: WebKitGTK answers the
// shell's page `denied` even with a permission handler that allows it, which
// verify:desktop measured. A click on one raises the window and opens its
// screen through the tray's `go`, which refuses a path the page would refuse.
//
// A tag already showing is replaced rather than stacked, so a chat post the
// page rings for twice shows once: the server's id for each tag is kept and
// handed back as the one to replace.

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct Shown(Mutex<HashMap<String, u32>>);

#[cfg(target_os = "linux")]
#[tauri::command]
pub fn notice_show(app: AppHandle, title: String, body: String, tag: String, link: Option<String>) -> Result<u32, String> {
    let replaces = app.state::<Shown>().0.lock().ok().and_then(|m| m.get(&tag).copied());
    let mut n = notify_rust::Notification::new();
    n.appname("Workbench").summary(&title).body(&body).action("default", "Open");
    if let Some(id) = replaces {
        n.id(id);
    }
    let handle = n.show().map_err(|e| e.to_string())?;
    let id = handle.id();
    if let Ok(mut m) = app.state::<Shown>().0.lock() {
        m.insert(tag, id);
    }
    // Waiting for the click blocks until the notification closes, so it waits off the main thread.
    std::thread::spawn(move || {
        handle.wait_for_action(|action| {
            if action == "default" {
                match link.as_deref() {
                    Some(path) => crate::tray::go(&app, path),
                    None => crate::tray::present(&app),
                }
            }
        });
    });
    Ok(id)
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub fn notice_show(_app: AppHandle, _title: String, _body: String, _tag: String, _link: Option<String>) -> Result<u32, String> {
    Err("the shell shows desktop notifications on Linux only".into())
}
