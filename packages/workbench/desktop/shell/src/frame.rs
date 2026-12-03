// desktop/shell/src/frame.rs — the window's frame, drawn by the page.
//
// The window is built without the system's title bar (main.rs), so the page's
// own topbar is the bar: it drags the window, a double-click on it maximizes,
// and its controls (web/src/components/WindowControls.mesa) call these.
//
// They are the app's own commands rather than Tauri's window plugin, whose
// calls a page may make only under a capability, and a capability names the
// origins it trusts -- tauri://localhost here, the dev server under
// `fli dev:desktop`. An app command answers both.
//
// Close hides to the tray rather than quitting: the tray's Quit is the one way
// out (main.rs turns a close request into the same hide).

use tauri::{Manager, WebviewWindow};

#[tauri::command]
pub fn window_drag(window: WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn window_minimize(window: WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn window_maximize(window: WebviewWindow) -> Result<(), String> {
    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
    if maximized { window.unmaximize() } else { window.maximize() }.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn window_hide(window: WebviewWindow) {
    crate::tray::hide(window.app_handle());
}
