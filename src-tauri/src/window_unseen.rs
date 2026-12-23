//! Tells the page when nobody can see Buzz's window on Linux.
//!
//! WebKit's GTK 3 build calls a page hidden only once its window is closed to
//! the tray or minimised by GTK. A Wayland compositor doesn't report that a
//! window is on another workspace, minimised or on a screen that is off, so
//! the page kept its videos and animations running there.
//!
//! What every compositor does is stop asking such a window for frames. GTK's
//! frame clock then stands still from the last frame drawn until the window is
//! seen again. So this asks the clock for one tick now and then: no tick by
//! the next time means unseen, and the late tick means seen. A window with
//! nothing moving has drawn nothing since, its clock runs, and it counts as
//! seen, which is fine as there is nothing to stop.

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use gtk::glib;
use gtk::prelude::WidgetExtManual;
use tauri::{Emitter, Manager};

/// Between two ticks asked for. Unseen is noticed after one to two of these.
const EVERY: Duration = Duration::from_secs(10);

#[derive(Default)]
struct Frames {
    asked: bool,
    unseen: bool,
}

#[derive(Debug, PartialEq)]
enum Check {
    Ask,
    Unseen,
    Wait,
}

impl Frames {
    fn check(&mut self) -> Check {
        if !self.asked {
            self.asked = true;
            Check::Ask
        } else if !self.unseen {
            self.unseen = true;
            Check::Unseen
        } else {
            Check::Wait
        }
    }

    /// The tick came. Whether the window was unseen until now.
    fn ticked(&mut self) -> bool {
        self.asked = false;
        std::mem::take(&mut self.unseen)
    }
}

/// Call on the main thread, once the main window exists.
pub fn install<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Some(window) = app
        .get_webview_window("main")
        .and_then(|main| main.gtk_window().ok())
    else {
        return;
    };
    let app = app.clone();
    let frames = Rc::new(RefCell::new(Frames::default()));
    glib::timeout_add_local(EVERY, move || {
        let check = frames.borrow_mut().check();
        match check {
            Check::Ask => {
                let (app, frames) = (app.clone(), frames.clone());
                window.add_tick_callback(move |_, _| {
                    if frames.borrow_mut().ticked() {
                        tell(&app, false);
                    }
                    glib::ControlFlow::Break
                });
            }
            Check::Unseen => tell(&app, true),
            Check::Wait => {}
        }
        glib::ControlFlow::Continue
    });
}

fn tell<R: tauri::Runtime>(app: &tauri::AppHandle<R>, unseen: bool) {
    // A page that is gone has nothing left to stop.
    let _ = app.emit_to("main", "window-unseen", unseen);
}

#[cfg(test)]
mod tests {
    use super::{Check, Frames};

    #[test]
    fn tells_once_when_the_ticks_stop_and_once_when_they_are_back() {
        let mut frames = Frames::default();
        // Seen: each tick comes long before the next check.
        for _ in 0..3 {
            assert_eq!(frames.check(), Check::Ask);
            assert!(!frames.ticked());
        }
        // The screen turns off.
        assert_eq!(frames.check(), Check::Ask);
        assert_eq!(frames.check(), Check::Unseen);
        for _ in 0..60 {
            assert_eq!(frames.check(), Check::Wait);
        }
        // And on: the one tick asked for comes at last.
        assert!(frames.ticked());
        assert_eq!(frames.check(), Check::Ask);
        assert!(!frames.ticked());
    }
}
