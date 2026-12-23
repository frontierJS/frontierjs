// desktop/shell/src/download.rs — where a page's download lands.
//
// With no download handler wry never connects WebKitGTK's download signals, so
// an <a download> click (web/src/lib/files.js downloadFile) saves nothing and
// says nothing. The handler takes wry's own destination — the Downloads folder,
// numbered rather than overwriting — and a desktop notification says where the
// file went, since the page cannot see the download finish.

use tauri::webview::DownloadEvent;
use tauri::{Runtime, Webview};

pub fn handle<R: Runtime>(_webview: Webview<R>, event: DownloadEvent<'_>) -> bool {
    if let DownloadEvent::Finished { url, path, success } = event {
        tell(&url, path.as_deref(), success);
    }
    true
}

#[cfg(target_os = "linux")]
fn tell(url: &tauri::Url, path: Option<&std::path::Path>, success: bool) {
    let (summary, body) = match (success, path) {
        (true, Some(p)) => (
            format!("Downloaded {}", p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()),
            p.display().to_string(),
        ),
        _ => ("Download failed".to_string(), url.to_string()),
    };
    if let Err(e) = notify_rust::Notification::new().appname("Workbench").summary(&summary).body(&body).show() {
        eprintln!("download notice could not be shown: {e}");
    }
}

#[cfg(not(target_os = "linux"))]
fn tell(_url: &tauri::Url, _path: Option<&std::path::Path>, _success: bool) {}
