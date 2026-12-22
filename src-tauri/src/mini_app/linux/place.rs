//! Where the running app is shown: in its message, or in a window of Buzz's.
//!
//! Both are Buzz's own pages that paint the same memory, so moving the app
//! changes nothing for the app: Buzz tells one page to stop and the other to
//! start. Only the page that shows it may send it anything.

use std::sync::{Mutex, OnceLock};

use tauri::{ipc::Channel, AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use super::inline::{Event, Size};
use super::{lock, pictures, STOPPED};
use crate::mini_app::{View, WINDOW};

struct Shown {
    id: u32,
    message: Channel<Event>,
    /// What the window shows around the app, while it is open.
    view: Option<View>,
    window: Option<Channel<Event>>,
    /// The size of the picture in memory, and the height the page wants.
    picture: (i32, i32),
    height: i32,
}

static SHOWN: Mutex<Option<Shown>> = Mutex::new(None);
static BUZZ: OnceLock<AppHandle> = OnceLock::new();

pub fn install(app: &tauri::App) -> Result<(), String> {
    let _ = BUZZ.set(app.handle().clone());
    let folder = app
        .path()
        .resource_dir()
        .map_err(|error| error.to_string())?;
    let origin = match &app.config().build.dev_url {
        Some(url) if tauri::is_dev() => url.to_string(),
        _ => "tauri://localhost/".into(),
    };
    pictures::install(&folder.join("frames"), &origin)
}

/// Runs `html` in the message whose page listens on `message`.
pub fn run(
    html: &str,
    context: &serde_json::Value,
    dark: bool,
    size: Size,
    message: Channel<Event>,
) -> Result<u32, String> {
    let app = super::app(size).ok_or("A mini app can't have that size")?;
    let id = app.id;
    close_window();
    *lock(&SHOWN) = Some(Shown {
        id,
        message,
        view: None,
        window: None,
        picture: (0, 0),
        height: 0,
    });
    super::run(
        app,
        html,
        context,
        dark,
        move |event| tell(id, event),
        move |why| ended(id, why),
    )
    .map(|()| id)
}

fn with<T>(id: u32, act: impl FnOnce(&mut Shown) -> T) -> Option<T> {
    lock(&SHOWN)
        .as_mut()
        .filter(|shown| shown.id == id)
        .map(act)
}

fn tell(id: u32, event: Event) {
    with(id, |shown| {
        match event {
            Event::Frame { w, h, .. } => shown.picture = (w, h),
            Event::Height { height } => shown.height = height,
            _ => {}
        }
        let _ = shown.window.as_ref().unwrap_or(&shown.message).send(event);
    });
}

fn ended(id: u32, why: &'static str) {
    let mut place = lock(&SHOWN);
    let Some(shown) = place.take_if(|shown| shown.id == id) else {
        return;
    };
    // Its box is gone, and the next app can't start drawing before it has
    // this place.
    if let Some(frames) = pictures::frames() {
        frames.clear();
    }
    drop(place);
    let _ = shown.message.send(Event::Ended { why });
    match shown.window {
        // It says what happened, and goes when the reader closes it.
        Some(window) if why != STOPPED => drop(window.send(Event::Ended { why })),
        _ => close_window(),
    }
}

/// Lines for the app from `window`, if that is the page that shows it.
pub fn order(window: &str, id: u32, lines: &[String]) {
    if with(id, |shown| shown.window.is_some() == (window == WINDOW)) == Some(true) {
        super::order(id, lines);
    }
}

/// Buzz's look changed, for the app and for the window around it.
pub fn look(id: u32, context: &serde_json::Value, dark: bool) {
    super::order(
        id,
        &[format!("look {}", serde_json::json!([context, dark]))],
    );
    with(id, |shown| {
        let _ = shown
            .window
            .as_ref()
            .map(|window| window.send(Event::Look { dark }));
    });
}

/// Opens a window for app `id`. The app moves when that page asks for it.
pub fn float(main: &WebviewWindow, id: u32, view: View) -> Result<(), String> {
    let (w, h) = (f64::from(view.w), f64::from(view.h));
    if with(id, |shown| shown.view.replace(view).is_some()) != Some(false) {
        return Err("This mini app isn't in its message".into());
    }
    let window = WebviewWindowBuilder::new(main, WINDOW, WebviewUrl::App("mini-app.html".into()))
        // Never the page's own words: the desktop shows this outside Buzz.
        .title("Mini app — Buzz")
        .inner_size(w, h)
        .min_inner_size(320.0, 204.0)
        .decorations(false)
        .transparent(true)
        .disable_drag_drop_handler()
        // Above Buzz, and floating on desktops that tile.
        .transient_for(main)
        .and_then(|builder| builder.build());
    match window {
        Ok(window) => {
            window.on_window_event(move |event| {
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    // Closed by the reader, unless the app is back in its message.
                    if with(id, |shown| shown.view.is_some()) == Some(true) {
                        super::stop(Some(id));
                    }
                }
            });
            Ok(())
        }
        Err(error) => {
            with(id, |shown| shown.view = None);
            Err(error.to_string())
        }
    }
}

/// The window's page is ready: the app is shown there from now on.
pub fn show(window: Channel<Event>) -> Option<(u32, View)> {
    let mut shown = lock(&SHOWN);
    let shown = shown.as_mut()?;
    let view = shown.view.clone()?;
    let _ = shown.message.send(Event::Away);
    let _ = window.send(shown.here());
    shown.window = Some(window);
    Some((shown.id, view))
}

pub fn put_back(id: u32) {
    let back = with(id, |shown| {
        shown.window = None;
        let _ = shown.message.send(shown.here());
        shown.view.take()
    });
    if back.is_some() {
        close_window();
    }
}

impl Shown {
    fn here(&self) -> Event {
        let ((w, h), height) = (self.picture, self.height);
        Event::Here { w, h, height }
    }
}

/// Not from within one of the window's own events.
fn close_window() {
    let window = BUZZ.get().and_then(|buzz| buzz.get_webview_window(WINDOW));
    if let Some(window) = window {
        tauri::async_runtime::spawn_blocking(move || window.destroy());
    }
}

/// The window's own button also closes it when the app has already ended.
pub fn stop(window: &str, id: Option<u32>) {
    super::stop(id);
    if window == WINDOW {
        close_window();
    }
}

/// Buzz's page reloaded or Buzz is closing, so nothing can stop the app any
/// more.
pub fn stop_all() {
    super::stop(None);
    close_window();
}
