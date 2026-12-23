//! Runs untrusted HTML pages from chat messages, each sealed off from Buzz and
//! from the others.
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

/// The window a reader can move an app to has this and the app's number as its
/// label. It may speak for that app alone.
const WINDOW: &str = "mini-app-";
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

const ELSEWHERE: &str = "Mini apps can't be used from this window";

fn require_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(ELSEWHERE.into())
    }
}

/// The app whose window `label` is, or nothing for Buzz's main window.
fn app_of(label: &str) -> Result<Option<u32>, String> {
    let id = label
        .strip_prefix(WINDOW)
        .and_then(|id| id.parse::<u32>().ok());
    if id.is_some() || label == "main" {
        Ok(id)
    } else {
        Err(ELSEWHERE.into())
    }
}

/// Buzz's main window, or the window of app `id`.
fn require(window: &WebviewWindow, id: u32) -> Result<(), String> {
    match app_of(window.label())? {
        Some(own) if own != id => Err(ELSEWHERE.into()),
        _ => Ok(()),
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

/// Whether this computer has memory to spare for one more app, once those in
/// `without` have ended.
#[tauri::command]
pub(crate) async fn mini_app_room(without: Vec<u32>) -> bool {
    #[cfg(target_os = "linux")]
    return linux::room(&without);
    #[cfg(not(target_os = "linux"))]
    {
        let _ = without;
        false
    }
}

/// Runs `html` and returns its id, which `on_event` hears first of all, and then
/// all there is to know of the app.
#[tauri::command]
pub(crate) async fn mini_app_run(
    window: WebviewWindow,
    html: String,
    context: serde_json::Value,
    dark: bool,
    size: Size,
    on_event: Channel<Event>,
) -> Result<u32, String> {
    require_main(&window)?;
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

/// Also ends one that is still starting. An app's window ends its own app,
/// whatever `id` says, and may not know it yet.
#[tauri::command]
pub(crate) async fn mini_app_stop(window: WebviewWindow, id: Option<u32>) -> Result<(), String> {
    let id = app_of(window.label())?.or(id).ok_or(ELSEWHERE)?;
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
    require(&window, id)?;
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
    require_main(&window)?;
    #[cfg(target_os = "linux")]
    linux::place::look(id, &context, dark);
    #[cfg(not(target_os = "linux"))]
    let _ = (id, context, dark);
    Ok(())
}

/// Moves a running app to a window of its own.
#[tauri::command]
pub(crate) async fn mini_app_float(
    window: WebviewWindow,
    id: u32,
    view: View,
) -> Result<(), String> {
    require_main(&window)?;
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
    let id = app_of(window.label())?.ok_or(ELSEWHERE)?;
    #[cfg(target_os = "linux")]
    let shown = linux::place::show(id, on_event);
    #[cfg(not(target_os = "linux"))]
    let shown = {
        let _ = (id, on_event);
        None
    };
    shown.ok_or_else(|| "The mini app has ended".into())
}

/// And back to its message.
#[tauri::command]
pub(crate) async fn mini_app_put_back(window: WebviewWindow, id: u32) -> Result<(), String> {
    require(&window, id)?;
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

/// Buzz's page reloaded or Buzz is closing, so nothing can stop the apps any
/// more.
pub(crate) fn stop_all() {
    #[cfg(target_os = "linux")]
    linux::place::stop_all();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_speaks_only_for_its_own_app() {
        assert_eq!(app_of("main"), Ok(None));
        assert_eq!(app_of("mini-app-7"), Ok(Some(7)));
        for other in [
            "huddle",
            "mini-app",
            "mini-app-",
            "mini-app-x",
            "mini-app--1",
        ] {
            assert!(app_of(other).is_err(), "{other}");
        }
    }
}
