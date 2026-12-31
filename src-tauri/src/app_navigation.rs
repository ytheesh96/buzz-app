//! Keeps Buzz's own webviews on the app while letting subframes stay governed
//! by the webview's CSP.
//!
//! A website link the page leaves unhandled, such as a plain or ⌘-click on a
//! link without `target="_blank"` (the opener's click script skips both),
//! would otherwise replace the whole app with that website and leave no way
//! back. Such page navigations open in the system browser instead. Buzz Browser
//! guests are plain Wry webviews outside Tauri's plugin hooks, so they keep
//! their own navigation policy.
//!
//! Tauri's `on_navigation` callback carries only the URL, and Wry invokes it
//! for subframes as well as the main frame on macOS and Linux. On macOS, a
//! forwarding `WKNavigationDelegate` allows non-download subframe navigations
//! (leaving them governed by the webview's CSP) and forwards every other action
//! to Wry, where `on_navigation` applies `main`'s URL-only page policy. With no
//! proxy (not installed yet, install refused, `with_webview` failed, or
//! delegate replaced), macOS behaves exactly as `main` and inline Play falls
//! back. Linux keeps the URL-only page policy and has no `frame-src` allowlist
//! because the `webkit2gtk` bindings do not expose the target frame.
//!
//! A navigation that touches a plugin's script frame has stricter rules, which
//! `script_frame::navigation` decides before any of the above.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
use url::Url;

pub(crate) fn init() -> TauriPlugin<tauri::Wry> {
    let builder = Builder::new("app-navigation").on_navigation(|webview, url| {
        // The credential form loads only its own document; it never opens
        // or reports anywhere else.
        if crate::host_secrets::is_entry(webview.label()) {
            return crate::host_secrets::is_document(url);
        }
        // Packaged builds keep `devUrl` in their config but never load it.
        let development = webview
            .config()
            .build
            .dev_url
            .as_ref()
            .filter(|_| tauri::is_dev());
        // Without the delegate below nothing can tell who asked for this page.
        if crate::script_frame::is_script_frame_url(url.as_str()) {
            return false;
        }
        if stays_in_app(url, development) {
            return true;
        }
        if let Err(error) = webview.opener().open_url(url.as_str(), None::<&str>) {
            eprintln!("Could not open a website link in the browser: {error}");
        }
        false
    });
    #[cfg(target_os = "macos")]
    let builder = builder.on_webview_ready(|webview| {
        let main = webview.label() == "main";
        if let Err(error) = webview.with_webview(move |platform| {
            let guarded = macos::install(&platform);
            if main {
                crate::script_frame::allow_if_guarded(&platform, guarded);
            }
        }) {
            eprintln!("Could not install app navigation guard: {error}");
        }
    });
    builder.build()
}

/// Whether `url` may load in an app webview. Websites may not; other schemes
/// (the app's own, `about:`, `blob:`) keep the platform's handling.
fn stays_in_app(url: &Url, development: Option<&Url>) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return true;
    }
    // Windows serves the app from `http(s)://tauri.localhost`.
    (url.host_str() == Some("tauri.localhost") && url.port().is_none())
        || development.is_some_and(|development| development.origin() == url.origin())
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;
    use std::ptr::NonNull;

    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, ProtocolObject, Sel};
    use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadOnly};
    use objc2_foundation::{MainThreadMarker, NSObject, NSObjectProtocol, NSURLRequest};
    use objc2_web_kit::{
        WKFrameInfo, WKNavigationAction, WKNavigationActionPolicy, WKNavigationDelegate, WKWebView,
    };

    use crate::script_frame;

    /// Unique address used as the Objective-C associated-object key storing the
    /// proxy on Wry's own navigation delegate.
    static PROXY_KEY: u8 = 0;

    struct ProxyIvars {
        /// Non-owning pointer to Wry's navigation delegate. This proxy is owned
        /// solely as an associated object on `wry`, so `wry` outlives every
        /// callback on this proxy and drops it inside `dealloc` without forming
        /// a cycle through Wry's retained `WKWebView`.
        wry: NonNull<AnyObject>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "BuzzAppNavigationDelegate"]
        #[thread_kind = MainThreadOnly]
        #[ivars = ProxyIvars]
        struct AppNavigationDelegate;

        impl AppNavigationDelegate {
            #[unsafe(method(respondsToSelector:))]
            fn responds_to_selector(&self, selector: Sel) -> bool {
                let own: bool = unsafe { msg_send![super(self), respondsToSelector: selector] };
                // SAFETY: `wry` owns this proxy via associated object, so it is live.
                own || unsafe {
                    let wry: &AnyObject = self.ivars().wry.as_ref();
                    msg_send![wry, respondsToSelector: selector]
                }
            }

            #[unsafe(method(forwardingTargetForSelector:))]
            fn forwarding_target(&self, _selector: Sel) -> *mut AnyObject {
                self.ivars().wry.as_ptr()
            }
        }

        unsafe impl NSObjectProtocol for AppNavigationDelegate {}

        unsafe impl WKNavigationDelegate for AppNavigationDelegate {
            #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
            fn decide_policy_for_navigation_action(
                &self,
                webview: &WKWebView,
                action: &WKNavigationAction,
                handler: &block2::Block<dyn Fn(WKNavigationActionPolicy)>,
            ) {
                if let Some(allowed) = script_frame_policy(action) {
                    let policy = if allowed {
                        WKNavigationActionPolicy::Allow
                    } else {
                        eprintln!("Refused a navigation that touches a plugin script frame");
                        WKNavigationActionPolicy::Cancel
                    };
                    handler.call((policy,));
                    return;
                }
                // Match Wry's order: downloads and URL-less actions stay handled by Wry.
                let should_download = unsafe {
                    action.respondsToSelector(sel!(shouldPerformDownload))
                        && action.shouldPerformDownload()
                };
                if !should_download {
                    let is_subframe = unsafe {
                        action
                            .targetFrame()
                            .is_some_and(|frame| !frame.isMainFrame())
                    };
                    let has_url = is_subframe
                        && unsafe {
                            action
                                .request()
                                .URL()
                                .and_then(|url| url.absoluteString())
                                .is_some()
                        };
                    if has_url {
                        handler.call((WKNavigationActionPolicy::Allow,));
                        return;
                    }
                }
                // SAFETY: `wry` owns this proxy and implements `WKNavigationDelegate`.
                let wry: &AnyObject = unsafe { self.ivars().wry.as_ref() };
                let _: () = unsafe {
                    msg_send![
                        wry,
                        webView: webview,
                        decidePolicyForNavigationAction: action,
                        decisionHandler: handler
                    ]
                };
            }
        }
    );

    /// `script_frame::navigation` for this action, downloads included.
    fn script_frame_policy(action: &WKNavigationAction) -> Option<bool> {
        let address = |frame: &WKFrameInfo| unsafe {
            // WebKit declares a frame's request nonnull but can leave it out, and
            // gives a frame that has loaded nothing an empty address.
            let request: Option<Retained<NSURLRequest>> = msg_send![frame, request];
            request
                .and_then(|request| request.URL())
                .and_then(|url| url.absoluteString())
                .map(|url| url.to_string())
                .filter(|url| !url.is_empty())
        };
        // SAFETY: these getters return the declared types, or nil.
        let (source, target): (Option<Retained<WKFrameInfo>>, Option<Retained<WKFrameInfo>>) =
            unsafe { (msg_send![action, sourceFrame], action.targetFrame()) };
        let url = unsafe { action.request() }
            .URL()
            .and_then(|url| url.absoluteString())
            .map(|url| url.to_string());
        let source_url = source.as_deref().and_then(address);
        let target_url = target.as_deref().and_then(address);
        script_frame::navigation(
            url.as_deref(),
            source.as_deref().map(|frame| script_frame::Document {
                url: source_url.as_deref(),
                main: unsafe { frame.isMainFrame() },
            }),
            target.as_deref().map(|frame| script_frame::Document {
                url: target_url.as_deref(),
                main: unsafe { frame.isMainFrame() },
            }),
        )
    }

    /// Returns whether this module's delegate is in place.
    pub(super) fn install(platform: &tauri::webview::PlatformWebview) -> bool {
        // SAFETY: Wry's macOS platform webview is a `WKWebView`.
        let webview = unsafe { &*platform.inner().cast::<WKWebView>() };
        let installed = install_on_webview(webview);
        if !installed {
            eprintln!("App navigation delegate could not wrap Wry's navigation delegate");
        }
        installed
    }

    fn install_on_webview(webview: &WKWebView) -> bool {
        let Some(marker) = MainThreadMarker::new() else {
            return false;
        };
        let Some(current) = (unsafe { webview.navigationDelegate() }) else {
            return false;
        };
        let wry_ptr = NonNull::from(current.as_ref());
        let allocated = AppNavigationDelegate::alloc(marker).set_ivars(ProxyIvars { wry: wry_ptr });
        let proxy: Retained<AppNavigationDelegate> = unsafe { msg_send![super(allocated), init] };
        for selector in [
            sel!(webView:decidePolicyForNavigationAction:decisionHandler:),
            sel!(webView:decidePolicyForNavigationResponse:decisionHandler:),
            sel!(webView:didCommitNavigation:),
            sel!(webView:didFinishNavigation:),
        ] {
            if !proxy.respondsToSelector(selector) {
                return false;
            }
        }
        // SAFETY: attaching the proxy to `wry` (not `webview`) ties the proxy's
        // lifetime strictly to `wry` and breaks the retain cycle through Wry's
        // retained `WKWebView`. `webview.navigationDelegate` is weak.
        unsafe {
            objc2::ffi::objc_setAssociatedObject(
                wry_ptr.as_ptr(),
                (&raw const PROXY_KEY).cast::<c_void>(),
                (&*proxy as *const AppNavigationDelegate)
                    .cast::<AnyObject>()
                    .cast_mut(),
                objc2::ffi::OBJC_ASSOCIATION_RETAIN_NONATOMIC,
            );
            webview.setNavigationDelegate(Some(ProtocolObject::from_ref(&*proxy)));
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_app_pages_load_in_app_webviews() {
        let development = Url::parse("http://localhost:1430").unwrap();
        for (url, development, expected) in [
            ("tauri://localhost/", None, true),
            ("tauri://localhost/huddle.html", None, true),
            ("http://tauri.localhost/compute-widget.html", None, true),
            ("https://tauri.localhost/", None, true),
            ("http://localhost:1430/channels", Some(&development), true),
            ("about:blank", None, true),
            ("blob:tauri://localhost/0b6c8d5e", None, true),
            ("mailto:someone@example.org", None, true),
            ("https://github.com/example-org/example/pull/1", None, false),
            ("http://example.org/", None, false),
            ("http://tauri.localhost.example.org/", None, false),
            ("http://tauri.localhost:8080/", None, false),
            ("http://127.0.0.1:1430/", Some(&development), false),
            ("http://localhost:1431/", Some(&development), false),
            // Packaged builds pass no development URL.
            ("http://localhost:1430/", None, false),
        ] {
            let parsed = Url::parse(url).unwrap();
            assert_eq!(stays_in_app(&parsed, development), expected, "{url}");
        }
    }
}
