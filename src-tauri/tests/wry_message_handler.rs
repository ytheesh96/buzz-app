//! Script frames turn off when Buzz can't find Wry's message handler by name.
//! Wry registers it with its first web view, which needs the main thread, and
//! libtest keeps that for itself.
#[cfg(target_os = "macos")]
#[allow(dead_code)]
#[path = "../src/script_frame.rs"]
mod script_frame;

#[cfg(target_os = "macos")]
fn main() {
    use objc2_app_kit::{NSApplication, NSView, NSWindow};
    use wry::raw_window_handle::{
        AppKitWindowHandle, HandleError, HasWindowHandle, RawWindowHandle, WindowHandle,
    };
    struct Parent(objc2::rc::Retained<NSView>);
    impl HasWindowHandle for Parent {
        fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
            let view = std::ptr::NonNull::from(&*self.0).cast();
            // SAFETY: the view lives as long as `self`.
            Ok(unsafe {
                WindowHandle::borrow_raw(RawWindowHandle::AppKit(AppKitWindowHandle::new(view)))
            })
        }
    }
    let main = objc2::MainThreadMarker::new().unwrap();
    let _app = NSApplication::sharedApplication(main);
    // SAFETY: a plain window that is never shown; `window` alone owns it.
    let window = unsafe { NSWindow::new(main) };
    unsafe { window.setReleasedWhenClosed(false) };
    let parent = Parent(window.contentView().unwrap());
    let _webview = wry::WebViewBuilder::new()
        .with_ipc_handler(|_| {})
        .build_as_child(&parent)
        .unwrap();
    assert!(
        script_frame::macos::guard_messages(),
        "Wry's message handler class was not found"
    );
}

#[cfg(not(target_os = "macos"))]
fn main() {}
