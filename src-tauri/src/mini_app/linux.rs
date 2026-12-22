//! The mini app box on Linux. See `mod.rs` for what it promises.
//!
//! Layers, outermost first, so that one failing leaves the others:
//! 1. The renderer runs in WebKit's bubblewrap sandbox: its own empty network
//!    namespace, no home folder. `available` refuses to run without it.
//! 2. Its context is its own: no storage, a dead proxy, one custom scheme that
//!    serves two fixed addresses, and no script message handler of any kind.
//! 3. WebRTC, media, clipboard, windows and WebGL are off in the engine.
//! 4. Every navigation but the box's own two pages is refused here.
//! 5. The document has an opaque origin and a policy that allows no fetches.

use std::cell::{Cell, RefCell};
use std::path::Path;
use std::process::{Command, Stdio};
use std::rc::Rc;
use std::time::{Duration, Instant};

use gtk::prelude::*;
use webkit2gtk::{
    DownloadExt, FileChooserRequestExt, HardwareAccelerationPolicy, MemoryPressureSettings,
    NavigationPolicyDecision, NavigationPolicyDecisionExt, NetworkProxyMode, NetworkProxySettings,
    PermissionRequestExt, PolicyDecisionExt, PolicyDecisionType, SecurityManagerExt, Settings,
    SettingsExt, URIRequestExt, URISchemeRequestExt, URISchemeResponse, URISchemeResponseExt,
    UserContentInjectedFrames, UserContentManager, UserContentManagerExt, UserScript,
    UserScriptInjectionTime, WebContext, WebContextExt, WebProcessTerminationReason, WebView,
    WebViewExt, WebsiteDataManagerExt,
};

const SHELL_URL: &str = "mini-app://box/";
const APP_URL: &str = "mini-app://box/app";
const SHELL: &str = include_str!("shell.html");
/// The shell's own policy. The app has no way to change this page.
const SHELL_POLICY: &str = "default-src 'none'; frame-src mini-app:; \
    script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
/// Nothing that names a network source, in any directive.
const APP_POLICY: &str = "sandbox allow-scripts; default-src 'none'; \
    script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; \
    base-uri 'none'; form-action 'none'";

/// WebKit lets a click write the clipboard, with no setting to refuse it, so
/// every document loses both ways before its own code runs. It can't take them
/// back from a new frame: with an opaque origin, no other document is in reach.
const NO_CLIPBOARD: &str =
    "delete Document.prototype.execCommand; delete Navigator.prototype.clipboard; \
     delete self.Clipboard; delete self.ClipboardItem;";

const WIDTH: i32 = 460;
const HEIGHT: std::ops::RangeInclusive<i32> = 160..=640;
const RESIZE_EVERY: Duration = Duration::from_millis(250);
/// WebKit ends the renderer when it passes this.
const MEMORY_MB: u32 = 512;

const SEALED: &str = "From a chat message. No internet, no access to Buzz";
const STUCK: &str = "Not responding. Stop ends it";

struct Session {
    id: u32,
    window: gtk::Window,
    view: WebView,
    ended: Box<dyn Fn(&'static str)>,
}

thread_local! {
    // GTK objects stay on the main thread. One at a time bounds what they use.
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
    static NEXT: Cell<u32> = const { Cell::new(1) };
}

/// Asks this executable to try the box and exit, in `probe_if_asked`.
const PROBE: &str = "--try-mini-app-box";
const PROBE_SECONDS: u32 = 10;

/// Whether a sealed page can run here. WebKit aborts its whole process when its
/// sandbox can't start, so another process tries it first. Blocks: call it off
/// the main thread.
pub fn available() -> bool {
    // Cheap checks for the usual reasons, before a try that would dump core.
    Path::new("/usr/bin/xdg-dbus-proxy").exists()
        && succeeds(
            Command::new("/usr/bin/bwrap")
                .args(["--unshare-all", "--ro-bind", "/", "/"])
                .args(["--proc", "/proc", "--dev", "/dev", "/usr/bin/true"]),
        )
        && std::env::current_exe().is_ok_and(|buzz| succeeds(Command::new(buzz).arg(PROBE)))
}

fn succeeds(command: &mut Command) -> bool {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// The child's side of `available`: loads an empty page in the box, without a
/// window, and exits. Returns at once in an ordinary launch.
pub fn probe_if_asked() {
    if std::env::args_os().nth(1).is_none_or(|arg| arg != PROBE) {
        return;
    }
    let view = gtk::init()
        .ok()
        .and_then(|()| sealed_view(String::new(), "{}").ok());
    let Some(view) = view else {
        std::process::exit(1);
    };
    view.connect_load_changed(|_, event| {
        if event == webkit2gtk::LoadEvent::Finished {
            std::process::exit(0);
        }
    });
    view.connect_web_process_terminated(|_, _| std::process::exit(1));
    gtk::glib::timeout_add_seconds_local_once(PROBE_SECONDS, || std::process::exit(1));
    view.load_uri(SHELL_URL);
    gtk::main();
}

/// Opens `html` in its own window, ending the one before it. `context` is the
/// MCP Apps host context. `ended` runs once, however the app ends.
pub fn open(
    parent: Option<&gtk::Window>,
    html: String,
    context: &str,
    dark: bool,
    ended: impl Fn(&'static str) + 'static,
) -> Result<u32, String> {
    stop(None);
    let id = NEXT.replace(NEXT.get().wrapping_add(1));
    let view = sealed_view(html, context)?;
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_title("Mini app");
    window.set_type_hint(gtk::gdk::WindowTypeHint::Dialog);
    window.set_default_size(WIDTH, 360);
    window.set_transient_for(parent);
    window.set_destroy_with_parent(true);

    // Drawn by Buzz, outside the app's page, so the app can't change or cover it.
    let header = gtk::HeaderBar::new();
    header.set_title(Some("Mini app"));
    header.set_subtitle(Some(SEALED));
    let button = gtk::Button::with_label("Stop");
    button.connect_clicked(move |_| finish(id, "stopped"));
    header.pack_end(&button);
    style(&header, dark);
    window.set_titlebar(Some(&header));
    window.add(&view);

    view.connect_is_web_process_responsive_notify(move |view| {
        let responsive = view.is_web_process_responsive();
        header.set_subtitle(Some(if responsive { SEALED } else { STUCK }));
    });
    view.connect_web_process_terminated(move |_, reason| {
        let reason = match reason {
            WebProcessTerminationReason::ExceededMemoryLimit => "memory",
            WebProcessTerminationReason::TerminatedByApi => "stopped",
            _ => "crashed",
        };
        // Not from inside the signal: WebKit still uses the view after its
        // handlers return, and dropping it here crashes the whole app.
        gtk::glib::idle_add_local_once(move || finish(id, reason));
    });
    let resized = Rc::new(Cell::new(None::<Instant>));
    let sized = window.clone();
    view.connect_title_notify(move |view| {
        let Some(height) = view.title().and_then(|title| title.parse::<i32>().ok()) else {
            return;
        };
        if resized.get().is_some_and(|at| at.elapsed() < RESIZE_EVERY) {
            return;
        }
        resized.set(Some(Instant::now()));
        let chrome = sized.allocated_height() - view.allocated_height();
        let (width, _) = sized.size();
        sized.resize(
            width,
            height.clamp(*HEIGHT.start(), *HEIGHT.end()) + chrome.clamp(0, 80),
        );
    });
    window.connect_destroy(move |_| finish(id, "closed"));

    SESSION.set(Some(Session {
        id,
        window: window.clone(),
        view: view.clone(),
        ended: Box::new(ended),
    }));
    window.show_all();
    view.load_uri(SHELL_URL);
    Ok(id)
}

/// Ends app `id`, or whichever runs. Works on one that never yields: it kills
/// the renderer rather than asking it.
pub fn stop(id: Option<u32>) {
    let running = SESSION.with_borrow(|session| session.as_ref().map(|session| session.id));
    if let Some(running) = running.filter(|running| id.is_none_or(|id| id == *running)) {
        finish(running, "stopped");
    }
}

fn finish(id: u32, reason: &'static str) {
    // Take it out first: ending it raises signals that come back here.
    let session = SESSION.with_borrow_mut(|session| session.take_if(|session| session.id == id));
    if let Some(session) = session {
        session.view.terminate_web_process();
        // SAFETY: nothing else keeps using this window; its own handlers find
        // no session and return.
        unsafe { session.window.destroy() };
        (session.ended)(reason);
    }
}

fn sealed_view(html: String, context: &str) -> Result<WebView, String> {
    let mut memory = MemoryPressureSettings::new();
    memory.set_memory_limit(MEMORY_MB);
    memory.set_kill_threshold(1.0);
    memory.set_poll_interval(1.0);
    let data = webkit2gtk::WebsiteDataManager::new_ephemeral();
    // Nothing listens there, and a proxy also takes over name lookups.
    let mut proxy = NetworkProxySettings::new(Some("socks5h://127.0.0.1:1"), &[]);
    data.set_network_proxy_settings(NetworkProxyMode::Custom, Some(&mut proxy));
    let web = WebContext::builder()
        .website_data_manager(&data)
        .memory_pressure_settings(&memory)
        .build();
    // Before anything starts a renderer.
    web.set_sandbox_enabled(true);
    // An AppImage's WebKit has its `/usr` paths rewritten to the bundle's, so
    // its sandbox leaves out the system libraries the bundle still needs.
    if let Some(bundle) = std::env::var_os("APPDIR") {
        for path in [
            Path::new(&bundle),
            Path::new("/usr"),
            Path::new("/lib"),
            Path::new("/lib64"),
        ] {
            if path.exists() {
                web.add_path_to_sandbox(path, true);
            }
        }
    }
    web.connect_download_started(|_, download| download.cancel());
    if let Some(security) = web.security_manager() {
        security.register_uri_scheme_as_secure("mini-app");
    }
    let shell = SHELL.replace("\"__CONTEXT__\"", &context.replace('<', "\\u003c"));
    web.register_uri_scheme("mini-app", move |request| {
        let (body, policy) = match request.uri().as_deref() {
            Some(SHELL_URL) => (&shell, SHELL_POLICY),
            Some(APP_URL) => (&html, APP_POLICY),
            _ => {
                let mut error = webkit2gtk::glib::Error::new(
                    webkit2gtk::gio::IOErrorEnum::NotFound,
                    "Not found",
                );
                request.finish_error(&mut error);
                return;
            }
        };
        let bytes = webkit2gtk::glib::Bytes::from(body.as_bytes());
        let stream = webkit2gtk::gio::MemoryInputStream::from_bytes(&bytes);
        let response = URISchemeResponse::new(&stream, body.len() as i64);
        let headers = soup::MessageHeaders::new(soup::MessageHeadersType::Response);
        headers.append("Content-Security-Policy", policy);
        headers.append("X-Content-Type-Options", "nosniff");
        headers.append("Referrer-Policy", "no-referrer");
        headers.append("Cache-Control", "no-store");
        response.set_content_type("text/html; charset=utf-8");
        response.set_http_headers(headers);
        request.finish_with_response(&response);
    });

    let settings = Settings::new();
    settings.set_enable_webrtc(false);
    settings.set_enable_media_stream(false);
    settings.set_enable_media(false);
    settings.set_enable_mediasource(false);
    settings.set_enable_encrypted_media(false);
    settings.set_enable_webgl(false);
    settings.set_hardware_acceleration_policy(HardwareAccelerationPolicy::Never);
    settings.set_enable_html5_database(false);
    settings.set_enable_html5_local_storage(false);
    settings.set_enable_page_cache(false);
    settings.set_enable_dns_prefetching(false);
    settings.set_enable_hyperlink_auditing(false);
    settings.set_enable_fullscreen(false);
    settings.set_enable_developer_extras(false);
    settings.set_enable_back_forward_navigation_gestures(false);
    settings.set_javascript_can_access_clipboard(false);
    settings.set_javascript_can_open_windows_automatically(false);
    settings.set_allow_file_access_from_file_urls(false);
    settings.set_allow_universal_access_from_file_urls(false);

    let content = UserContentManager::new();
    content.add_script(&UserScript::new(
        NO_CLIPBOARD,
        UserContentInjectedFrames::AllFrames,
        UserScriptInjectionTime::Start,
        &[],
        &[],
    ));
    let view = WebView::builder()
        .user_content_manager(&content)
        .web_context(&web)
        .settings(&settings)
        .build();
    view.connect_decide_policy(|_, decision, kind| {
        let own = kind == PolicyDecisionType::NavigationAction
            && decision
                .downcast_ref::<NavigationPolicyDecision>()
                .and_then(|decision| decision.navigation_action())
                .and_then(|action| action.request())
                .and_then(|request| request.uri())
                .is_some_and(|uri| matches!(uri.as_str(), SHELL_URL | APP_URL));
        if own {
            decision.use_();
        } else if kind == PolicyDecisionType::Response {
            return false;
        } else {
            decision.ignore();
        }
        true
    });
    view.connect_permission_request(|_, request| {
        request.deny();
        true
    });
    view.connect_run_file_chooser(|_, request| {
        request.cancel();
        true
    });
    // Its entries would open links and save images outside the box.
    view.connect_context_menu(|_, _, _, _| true);
    view.connect_create(|_, _| None);
    view.connect_enter_fullscreen(|_| true);
    view.connect_print(|_, _| true);
    view.connect_script_dialog(|_, _| true);
    view.connect_show_notification(|_, _| true);
    Ok(view)
}

fn style(header: &gtk::HeaderBar, dark: bool) {
    let (surface, text, border) = if dark {
        ("#1c1c1c", "#f2f2f2", "#3a3a3a")
    } else {
        ("#ffffff", "#1a1a1a", "#dcdcdc")
    };
    let css = format!(
        "headerbar, headerbar:backdrop {{ background: {surface}; color: {text}; \
         border-color: {border}; box-shadow: none; }} \
         headerbar .subtitle {{ color: {text}; opacity: .7; }} \
         button, button:backdrop {{ background: {surface}; color: {text}; \
         border: 1px solid {border}; box-shadow: none; text-shadow: none; }}"
    );
    let provider = gtk::CssProvider::new();
    if provider.load_from_data(css.as_bytes()).is_err() {
        return;
    }
    fn apply(widget: &gtk::Widget, provider: &gtk::CssProvider) {
        widget
            .style_context()
            .add_provider(provider, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION);
        if let Some(container) = widget.downcast_ref::<gtk::Container>() {
            container.forall(|child| apply(child, provider));
        }
    }
    apply(header.upcast_ref(), &provider);
}
