//! Where each running app is shown: in its message, or in a window of Buzz's.
//!
//! Both are Buzz's own pages that paint the same memory, so moving the app
//! changes nothing for the app: Buzz tells one page to stop and the other to
//! start. Only the page that shows it may send it anything. What an app says
//! goes to its own listener and nowhere else, and each window has one app.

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
    /// Which ways it could scroll last.
    sides: u32,
}

static SHOWN: Mutex<Vec<Shown>> = Mutex::new(Vec::new());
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
    let _ = message.send(Event::Made { id });
    lock(&SHOWN).push(Shown {
        id,
        message,
        view: None,
        window: None,
        picture: (0, 0),
        height: 0,
        sides: 0,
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
    .inspect_err(|_| drop(take(id)))
}

fn take(id: u32) -> Option<Shown> {
    let mut all = lock(&SHOWN);
    let at = all.iter().position(|shown| shown.id == id)?;
    Some(all.remove(at))
}

fn with<T>(id: u32, act: impl FnOnce(&mut Shown) -> T) -> Option<T> {
    lock(&SHOWN)
        .iter_mut()
        .find(|shown| shown.id == id)
        .map(act)
}

fn tell(id: u32, event: Event) {
    with(id, |shown| {
        match event {
            Event::Frame { w, h, .. } => shown.picture = (w, h),
            Event::Height { height } => shown.height = height,
            Event::Reach { sides } => shown.sides = sides,
            _ => {}
        }
        let _ = shown.window.as_ref().unwrap_or(&shown.message).send(event);
    });
}

fn ended(id: u32, why: &'static str) {
    let Some(shown) = take(id) else {
        return;
    };
    let _ = shown.message.send(Event::Ended { why });
    match shown.window {
        // It says what happened, and goes when the reader closes it.
        Some(window) if why != STOPPED => drop(window.send(Event::Ended { why })),
        _ => close_window(id),
    }
}

/// Lines for the app from `window`, if that is the page that shows it.
pub fn order(window: &str, id: u32, lines: &[String]) {
    let here = |shown: &mut Shown| match shown.window {
        Some(_) => window == label(id),
        None => window == "main",
    };
    if with(id, here) == Some(true) {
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
    let page = WebviewUrl::App("mini-app.html".into());
    let window = WebviewWindowBuilder::new(main, label(id), page)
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
                        super::stop(id);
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

/// The page in app `id`'s window is ready: the app is shown there from now on.
pub fn show(id: u32, window: Channel<Event>) -> Option<(u32, View)> {
    with(id, |shown| {
        let view = shown.view.clone()?;
        let _ = shown.message.send(Event::Away);
        let _ = window.send(shown.here());
        shown.window = Some(window);
        Some((id, view))
    })?
}

pub fn put_back(id: u32) {
    let back = with(id, |shown| {
        shown.window = None;
        let _ = shown.message.send(shown.here());
        shown.view.take()
    });
    if back.is_some() {
        close_window(id);
    }
}

impl Shown {
    fn here(&self) -> Event {
        let ((w, h), height, sides) = (self.picture, self.height, self.sides);
        Event::Here {
            w,
            h,
            height,
            sides,
        }
    }
}

fn label(id: u32) -> String {
    format!("{WINDOW}{id}")
}

/// Not from within one of the window's own events.
fn close_window(id: u32) {
    let window = BUZZ
        .get()
        .and_then(|buzz| buzz.get_webview_window(&label(id)));
    if let Some(window) = window {
        tauri::async_runtime::spawn_blocking(move || window.destroy());
    }
}

/// The window's own button also closes it when the app has already ended.
pub fn stop(window: &str, id: u32) {
    super::stop(id);
    if window != "main" {
        close_window(id);
    }
}

/// Buzz's page reloaded or Buzz is closing, so nothing can stop the apps any
/// more. A window can outlast its app, to say why that ended.
pub fn stop_all() {
    super::stop_all();
    for (label, window) in BUZZ
        .get()
        .map(|buzz| buzz.webview_windows())
        .into_iter()
        .flatten()
    {
        if label.starts_with(WINDOW) {
            tauri::async_runtime::spawn_blocking(move || window.destroy());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    type Heard = Arc<Mutex<Vec<String>>>;

    fn listener() -> (Channel<Event>, Heard) {
        let heard = Heard::default();
        let own = heard.clone();
        let channel = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(event) = body {
                lock(&own).push(event);
            }
            Ok(())
        });
        (channel, heard)
    }

    fn place(id: u32) -> Heard {
        let (message, heard) = listener();
        lock(&SHOWN).push(Shown {
            id,
            message,
            view: None,
            window: None,
            picture: (0, 0),
            height: 0,
            sides: 0,
        });
        heard
    }

    #[test]
    fn what_an_app_says_reaches_only_its_own_place_and_nobody_once_it_ended() {
        // Numbers no app gets while the tests run.
        let (one, two) = (u32::MAX, u32::MAX - 1);
        let (first, second) = (place(one), place(two));
        tell(one, Event::Height { height: 200 });
        assert_eq!((lock(&first).len(), lock(&second).len()), (1, 0));
        assert_eq!(with(two, |shown| shown.height), Some(0));
        // The page it moves to hears what the app won't say again.
        tell(two, Event::Reach { sides: 2 });
        put_back(two);
        let back = lock(&second).split_off(0);
        assert!(back[1].contains(r#""here""#) && back[1].contains(r#""sides":2"#));
        ended(one, "crashed");
        assert!(lock(&first)[1].contains("crashed"));
        // The one that takes its place hears nothing late.
        let third = place(u32::MAX - 2);
        tell(one, Event::Height { height: 300 });
        ended(one, STOPPED);
        assert_eq!(lock(&first).len(), 2);
        assert!(lock(&second).is_empty() && lock(&third).is_empty());
        tell(two, Event::Height { height: 300 });
        assert_eq!(lock(&second).len(), 1);
        for id in [two, u32::MAX - 2] {
            take(id);
        }
    }
}
