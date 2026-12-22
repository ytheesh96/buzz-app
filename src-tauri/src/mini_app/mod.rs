//! Runs one untrusted HTML page from a chat message, sealed off from Buzz.
//!
//! The page gets its own processes, inside a sandbox that Buzz sets up and
//! checks before the page goes in. It is not a Tauri webview, so it has no
//! label, capability, command or message handler, and nothing it does can
//! freeze or grow Buzz. A frame inside Buzz's page can't do this: it shares
//! Buzz's renderer, so an endless loop there freezes Buzz.
//!
//! What the page draws comes out as pictures, which Buzz's page paints in the
//! message or in a window of Buzz's. What the reader does goes in as short
//! lines of text.
//!
//! Linux only so far. Elsewhere `mini_app_available` says so and the message
//! shows the code.

#[cfg(target_os = "linux")]
mod linux;

use tauri::{ipc::Channel, WebviewWindow};

/// The label of the window a reader can move an app to.
const WINDOW: &str = "mini-app";
/// A relay's usual message limit; a longer page can't have come from one.
const MAX_BYTES: usize = 64 * 1024;
/// Room for what the plugin puts around the page.
const MAX_DOCUMENT_BYTES: usize = MAX_BYTES + 16 * 1024;

#[cfg(target_os = "linux")]
use linux::inline::{Event, Size};
#[cfg(not(target_os = "linux"))]
type Event = serde_json::Value;
#[cfg(not(target_os = "linux"))]
type Size = serde_json::Value;

/// What Buzz's window shows around an app, from Buzz's page. The app has no
/// say in any of it but `title` and `code`, which are shown as text.
#[derive(Clone, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct View {
    title: String,
    from: String,
    picture: Option<String>,
    code: String,
    /// The window's size, in CSS pixels.
    w: u32,
    h: u32,
}

fn require(window: &WebviewWindow, labels: &[&str]) -> Result<(), String> {
    if labels.contains(&window.label()) {
        Ok(())
    } else {
        Err("Mini apps can't be used from this window".into())
    }
}

/// Nothing if one can run here, or why not: `system` or `sealing`.
#[tauri::command]
pub(crate) async fn mini_app_available() -> Option<&'static str> {
    // Asked again by each run, of the box it gets.
    #[cfg(target_os = "linux")]
    return tauri::async_runtime::spawn_blocking(linux::available)
        .await
        .unwrap_or_else(|error| Err(error.to_string()))
        .inspect_err(|why| eprintln!("Mini apps can't run here: {why}"))
        .err()
        .map(|_| "sealing");
    #[cfg(not(target_os = "linux"))]
    Some("system")
}

/// An app may start by itself only with this much memory to spare: more than
/// the most that a box may take.
#[cfg(target_os = "linux")]
const SPARE_KB: u64 = 1024 * 1024;

/// Whether this computer has memory to spare for an app nobody pressed Run for.
#[tauri::command]
pub(crate) async fn mini_app_room() -> bool {
    #[cfg(target_os = "linux")]
    return std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|found| {
            let line = found
                .lines()
                .find_map(|l| l.strip_prefix("MemAvailable:"))?;
            line.trim().trim_end_matches(" kB").parse::<u64>().ok()
        })
        .is_some_and(|free| free >= SPARE_KB);
    #[cfg(not(target_os = "linux"))]
    false
}

/// Runs `html` and returns its id. `on_event` hears all there is to know of it.
#[tauri::command]
pub(crate) async fn mini_app_run(
    window: WebviewWindow,
    html: String,
    context: serde_json::Value,
    dark: bool,
    size: Size,
    on_event: Channel<Event>,
) -> Result<u32, String> {
    require(&window, &["main"])?;
    if html.len() > MAX_DOCUMENT_BYTES {
        return Err("This mini app is too large to run".into());
    }
    #[cfg(target_os = "linux")]
    {
        // Starting one blocks until it is sealed.
        tauri::async_runtime::spawn_blocking(move || {
            linux::place::run(&html, &context, dark, size, on_event)
        })
        .await
        .map_err(|error| error.to_string())?
        .inspect_err(|why| eprintln!("A mini app didn't run: {why}"))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (context, dark, size, on_event);
        Err("Mini apps don't run on this system yet".into())
    }
}

/// Without an id, ends whichever runs, or is still starting.
#[tauri::command]
pub(crate) async fn mini_app_stop(window: WebviewWindow, id: Option<u32>) -> Result<(), String> {
    require(&window, &["main", WINDOW])?;
    #[cfg(target_os = "linux")]
    linux::place::stop(window.label(), id);
    #[cfg(not(target_os = "linux"))]
    let _ = id;
    Ok(())
}

/// What the reader does, and requests for the next picture (`linux/inline.rs`).
#[tauri::command]
pub(crate) async fn mini_app_order(
    window: WebviewWindow,
    id: u32,
    lines: Vec<String>,
) -> Result<(), String> {
    require(&window, &["main", WINDOW])?;
    #[cfg(target_os = "linux")]
    linux::place::order(window.label(), id, &lines);
    #[cfg(not(target_os = "linux"))]
    let _ = (id, lines);
    Ok(())
}

#[tauri::command]
pub(crate) async fn mini_app_look(
    window: WebviewWindow,
    id: u32,
    context: serde_json::Value,
    dark: bool,
) -> Result<(), String> {
    require(&window, &["main"])?;
    #[cfg(target_os = "linux")]
    linux::place::look(id, &context, dark);
    #[cfg(not(target_os = "linux"))]
    let _ = (id, context, dark);
    Ok(())
}

/// Moves the running app to a window of its own.
#[tauri::command]
pub(crate) async fn mini_app_float(
    window: WebviewWindow,
    id: u32,
    view: View,
) -> Result<(), String> {
    require(&window, &["main"])?;
    #[cfg(target_os = "linux")]
    return linux::place::float(&window, id, view);
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (id, view);
        Err("Mini apps don't run on this system yet".into())
    }
}

/// For that window: the app's id and what to show around it.
#[tauri::command]
pub(crate) async fn mini_app_show(
    window: WebviewWindow,
    on_event: Channel<Event>,
) -> Result<(u32, View), String> {
    require(&window, &[WINDOW])?;
    #[cfg(target_os = "linux")]
    let shown = linux::place::show(on_event);
    #[cfg(not(target_os = "linux"))]
    let shown = {
        let _ = on_event;
        None
    };
    shown.ok_or_else(|| "The mini app has ended".into())
}

/// And back to its message.
#[tauri::command]
pub(crate) async fn mini_app_put_back(window: WebviewWindow, id: u32) -> Result<(), String> {
    require(&window, &["main", WINDOW])?;
    #[cfg(target_os = "linux")]
    linux::place::put_back(id);
    #[cfg(not(target_os = "linux"))]
    let _ = id;
    Ok(())
}

/// Runs the box instead of Buzz if this process was started for it.
pub(crate) fn run_if_asked() {
    #[cfg(target_os = "linux")]
    linux::run_if_asked();
}

/// Before Buzz's first page.
pub(crate) fn install(app: &tauri::App) {
    #[cfg(target_os = "linux")]
    if let Err(why) = linux::place::install(app) {
        eprintln!("Mini apps can't run here: {why}");
    }
    #[cfg(not(target_os = "linux"))]
    let _ = app;
}

/// Buzz's page reloaded or Buzz is closing, so nothing can stop the app any
/// more.
pub(crate) fn stop_all() {
    #[cfg(target_os = "linux")]
    linux::place::stop_all();
}
