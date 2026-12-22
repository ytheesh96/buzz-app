//! Runs one untrusted HTML page from a chat message, sealed off from Buzz.
//!
//! The page gets its own processes and its own window. It is not a Tauri
//! webview, so it has no label, capability, command or message handler, and
//! ending it never touches Buzz. A frame inside Buzz's page can't do
//! this: it shares Buzz's renderer, so an endless loop there freezes Buzz.
//!
//! Linux only so far. `mini_app_available` is false elsewhere and the message
//! keeps its plain code block.

#[cfg(target_os = "linux")]
mod linux;

use tauri::{ipc::Channel, WebviewWindow};

/// A relay's usual message limit; a longer page can't have come from one.
const MAX_BYTES: usize = 64 * 1024;
/// Room for what the plugin puts around the page.
const MAX_DOCUMENT_BYTES: usize = MAX_BYTES + 16 * 1024;

#[tauri::command]
pub(crate) async fn mini_app_available() -> bool {
    #[cfg(target_os = "linux")]
    return available().await;
    #[cfg(not(target_os = "linux"))]
    false
}

/// Asked once: it starts a process, and the answer doesn't change while Buzz runs.
#[cfg(target_os = "linux")]
async fn available() -> bool {
    static AVAILABLE: tokio::sync::OnceCell<bool> = tokio::sync::OnceCell::const_new();
    *AVAILABLE
        .get_or_init(|| async {
            tauri::async_runtime::spawn_blocking(linux::available)
                .await
                .unwrap_or(false)
        })
        .await
}

/// Runs `html` and returns its id. `on_end` gets one word when it ends:
/// `stopped`, `closed`, `memory` or `crashed`.
#[tauri::command]
pub(crate) async fn mini_app_run(
    window: WebviewWindow,
    html: String,
    context: serde_json::Value,
    dark: bool,
    on_end: Channel<&'static str>,
) -> Result<u32, String> {
    if window.label() != "main" {
        return Err("Mini apps start from the main window".into());
    }
    if html.len() > MAX_DOCUMENT_BYTES {
        return Err("This mini app is too large to run".into());
    }
    #[cfg(target_os = "linux")]
    {
        if !available().await {
            return Err("This computer can't seal a mini app, so Buzz won't run it".into());
        }
        linux::open(&html, &context, dark, move |reason| {
            let _ = on_end.send(reason);
        })
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (context, dark, on_end);
        Err("Mini apps don't run on this system yet".into())
    }
}

#[tauri::command]
pub(crate) async fn mini_app_stop(window: WebviewWindow, id: u32) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Mini apps stop from the main window".into());
    }
    #[cfg(target_os = "linux")]
    linux::stop(Some(id));
    #[cfg(not(target_os = "linux"))]
    let _ = id;
    Ok(())
}

/// Runs the box instead of Buzz if this process was started for it.
pub(crate) fn run_if_asked() {
    #[cfg(target_os = "linux")]
    linux::run_if_asked();
}

/// Buzz's page reloaded or Buzz is closing, so nothing can stop the app any
/// more.
pub(crate) fn stop_all() {
    #[cfg(target_os = "linux")]
    linux::stop(None);
}
