//! Inside the box: this executable again, showing one page in one window.
//!
//! Buzz has already shut it in (`linux.rs`). WebKit's own sandbox, set up here,
//! puts a second box around the renderer, the only process that runs the
//! page's code. The page is not asked for until `sealed` has looked at both.
//!
//! Then, in case both have a hole:
//! 1. The view has no storage, a dead proxy, one custom scheme that serves two
//!    fixed addresses, and no script message handler of any kind.
//! 2. What a mini app has no use for is off in the engine (`OFF`).
//! 3. Every navigation but the box's own two pages is refused.
//! 4. The document has an opaque origin and a policy that allows no fetches.

use std::cell::{Cell, RefCell};
use std::io::{BufRead, Write};
use std::path::Path;
use std::process::exit;
use std::rc::Rc;
use std::time::{Duration, Instant};

use gtk::prelude::*;
use webkit2gtk::{
    ColorChooserRequestExt, DownloadExt, FileChooserRequestExt, HardwareAccelerationPolicy,
    MemoryPressureSettings, NavigationPolicyDecision, NavigationPolicyDecisionExt,
    NetworkProxyMode, NetworkProxySettings, OptionMenu, OptionMenuExt, PermissionRequestExt,
    PolicyDecisionExt, PolicyDecisionType, SecurityManagerExt, Settings, SettingsExt,
    URIRequestExt, URISchemeRequest, URISchemeRequestExt, URISchemeResponse, URISchemeResponseExt,
    UserContentInjectedFrames, UserContentManager, UserContentManagerExt, UserScript,
    UserScriptInjectionTime, WebContext, WebContextExt, WebProcessTerminationReason, WebView,
    WebViewExt, WebsiteDataManagerExt,
};

use super::{BUNDLE, CLOSED, CRASHED, MEMORY, READY, STOPPED};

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

/// Runs in every document before the app's own code, for two things WebKit has
/// no setting for. A click may write the clipboard, so that goes, both ways.
/// It can't be taken back from a new frame: with an opaque origin, no other
/// document is in reach. And a page may draw what a drag shows, over any window.
const TAKE_AWAY: &str =
    "delete Document.prototype.execCommand; delete Navigator.prototype.clipboard; \
     delete self.Clipboard; delete self.ClipboardItem; \
     { const { apply } = Reflect; const { preventDefault } = Event.prototype; \
     addEventListener('dragstart', (event) => apply(preventDefault, event, []), true); }";

/// WebKit features, by its names for them. A name it lacks is skipped: each is
/// a second lock, or opens a popup outside the window.
const OFF: [&str; 31] = [
    "AsyncClipboardAPI",
    "BeaconAPI",
    "BroadcastChannel",
    "CacheAPI",
    "DataListElement",
    "Gamepads",
    "GeolocationAPI",
    "IndexedDBAPI",
    "InputTypeColor",
    "InputTypeDate",
    "InputTypeDateTimeLocal",
    "InputTypeMonth",
    "InputTypeTime",
    "InputTypeWeek",
    "InteractiveFormValidation",
    "LinkPreconnect",
    "LinkPreload",
    "MediaDevices",
    "MediaSession",
    "NavigationAPI",
    "Notifications",
    "PDFJSViewer",
    "PointerLock",
    "ScreenCapture",
    "ServiceWorkers",
    "SharedWorker",
    "SpeculationRulesPrefetch",
    "SpeechSynthesisAPI",
    "WebAudio",
    "WebLocksAPI",
    "WebSocket",
];

const WIDTH: i32 = 460;
const HEIGHT: std::ops::RangeInclusive<i32> = 160..=640;
const RESIZE_EVERY: Duration = Duration::from_millis(250);
/// WebKit ends the renderer when it passes this, which reads better than what
/// happens at the box's own limit.
const MEMORY_MB: u32 = 512;
/// A longer menu doesn't open.
const MENU_ROWS: u32 = 200;

const SEALED: &str = "From a chat message. No internet, no access to Buzz";
const STUCK: &str = "Not responding. Stop ends it";

/// Buzz ends the box when it reads this; the exit is for when it can't.
fn leave(reason: &str) -> ! {
    say(reason);
    std::thread::sleep(Duration::from_secs(2));
    exit(1)
}

fn say(word: &str) {
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{word}").and_then(|()| out.flush());
}

pub fn run() -> ! {
    let mut look = String::new();
    let _ = std::io::stdin().lock().read_line(&mut look);
    let Ok((context, dark)) = serde_json::from_str::<(serde_json::Value, bool)>(&look) else {
        leave(CRASHED)
    };
    gtk::glib::set_prgname(Some("buzz-mini-app"));
    if let Err(why) = gtk::init()
        .map_err(|error| error.to_string())
        .and_then(|()| start(&context.to_string(), dark))
    {
        leave(&why)
    }
    gtk::main();
    leave(CLOSED)
}

/// Loads the shell, whose frame then asks for the app. That starts a renderer
/// with nothing of the app's in it, which is the time to look at it.
fn start(context: &str, dark: bool) -> Result<(), String> {
    let asked = Rc::new(RefCell::new(None::<URISchemeRequest>));
    let waiting = asked.clone();
    let view = sealed_view(context, move |request| {
        if let Err(why) = sealed() {
            leave(&why)
        }
        // Once: a second ask is the app trying to load itself again.
        if waiting.replace(Some(request)).is_none() {
            say(READY);
        }
    })?;
    // Buzz sends the app when it has looked at the box from outside.
    let (send, app) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = std::io::stdin().lock().read_line(&mut line);
        let _ = send.send(line);
    });
    let shown = view.clone();
    gtk::glib::timeout_add_local(Duration::from_millis(10), move || {
        use std::sync::mpsc::TryRecvError;
        match app.try_recv() {
            Err(TryRecvError::Empty) => gtk::glib::ControlFlow::Continue,
            Ok(line) => {
                let html = serde_json::from_str::<String>(&line);
                let (Ok(html), Some(request)) = (html, asked.borrow().clone()) else {
                    leave(CRASHED)
                };
                respond(&request, &html, APP_POLICY);
                show(&shown, dark);
                gtk::glib::ControlFlow::Break
            }
            Err(TryRecvError::Disconnected) => leave(CRASHED),
        }
    });
    view.load_uri(SHELL_URL);
    Ok(())
}

/// Both boxes, as they are rather than as they were asked for.
fn sealed() -> Result<(), String> {
    let read =
        |path: &str| std::fs::read_to_string(path).map_err(|error| format!("{path}: {error}"));
    // Two lines of heading, then one for each network interface.
    let interfaces = read("/proc/net/dev")?;
    if !interfaces
        .lines()
        .skip(2)
        .all(|line| line.trim_start().starts_with("lo:"))
    {
        return Err("The box has a network".into());
    }
    let mut renderers = 0;
    for entry in std::fs::read_dir("/proc").map_err(|error| error.to_string())? {
        let process = entry.map_err(|error| error.to_string())?.path();
        let process = process.display();
        // Linux keeps 15 letters. Not every entry is a process.
        if !read(&format!("{process}/comm")).is_ok_and(|name| name.trim() == "WebKitWebProces") {
            continue;
        }
        renderers += 1;
        let status = read(&format!("{process}/status"))?;
        let has = |line: &str| {
            status
                .lines()
                .any(|found| found.split_whitespace().eq(line.split(' ')))
        };
        if !has("Seccomp: 2") || !has("NoNewPrivs: 1") {
            return Err("The page's process may make any system call".into());
        }
        for kind in ["user", "mnt", "pid", "net"] {
            let own = std::fs::read_link(format!("/proc/self/ns/{kind}"));
            let its = std::fs::read_link(format!("{process}/ns/{kind}"));
            if !matches!((own, its), (Ok(own), Ok(its)) if own != its) {
                return Err(format!("The page's process shares the box's {kind}"));
            }
        }
    }
    if renderers == 0 {
        return Err("The page has no process".into());
    }
    Ok(())
}

fn show(view: &WebView, dark: bool) {
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_title("Mini app");
    window.set_type_hint(gtk::gdk::WindowTypeHint::Dialog);
    // The page's height sizes it. Tiling desktops float a fixed-size window.
    window.set_resizable(false);
    view.set_size_request(WIDTH, 300);

    // Drawn by Buzz, outside the app's page, so the app can't change or cover it.
    let header = gtk::HeaderBar::new();
    header.set_title(Some("Mini app"));
    header.set_subtitle(Some(SEALED));
    let button = gtk::Button::with_label("Stop");
    button.connect_clicked(|_| leave(STOPPED));
    header.pack_end(&button);
    style(&window, dark);
    window.set_titlebar(Some(&header));
    window.add(view);

    view.connect_is_web_process_responsive_notify(move |view| {
        let responsive = view.is_web_process_responsive();
        header.set_subtitle(Some(if responsive { SEALED } else { STUCK }));
    });
    let resized = Cell::new(None::<Instant>);
    view.connect_title_notify(move |view| {
        let Some(height) = view.title().and_then(|title| title.parse::<i32>().ok()) else {
            return;
        };
        if resized.get().is_some_and(|at| at.elapsed() < RESIZE_EVERY) {
            return;
        }
        resized.set(Some(Instant::now()));
        view.set_size_request(WIDTH, height.clamp(*HEIGHT.start(), *HEIGHT.end()));
    });
    window.connect_destroy(|_| leave(CLOSED));
    // Selecting text fills what a middle click pastes, and a page can select
    // for itself. Better that it pastes nothing than the page's words. Nothing
    // tells a program of its own selections; this acts on no one else's.
    let selected = gtk::Clipboard::get(&gtk::gdk::SELECTION_PRIMARY);
    gtk::glib::timeout_add_local(Duration::from_millis(100), move || {
        selected.clear();
        gtk::glib::ControlFlow::Continue
    });
    window.show_all();
}

/// The menu of a `<select>`, kept inside the window, where a page can already
/// draw what it likes. WebKit's own is a window of the page's words.
fn menu(view: &WebView, menu: &OptionMenu, at: &gtk::gdk::Rectangle) {
    let rows = menu.n_items();
    if rows == 0 || rows > MENU_ROWS {
        menu.close();
        return;
    }
    let list = gtk::ListBox::new();
    for mut item in (0..rows).filter_map(|index| menu.item(index)) {
        let text: String = item.label().unwrap_or_default().chars().take(100).collect();
        let label = gtk::Label::new(Some(&text));
        label.set_xalign(0.0);
        label.set_ellipsize(gtk::pango::EllipsizeMode::End);
        let row = gtk::ListBoxRow::new();
        row.add(&label);
        row.set_sensitive(item.is_enabled() && !item.is_group_label());
        list.add(&row);
        if item.is_selected() {
            list.select_row(Some(&row));
        }
    }
    let scroller = gtk::ScrolledWindow::new(gtk::Adjustment::NONE, gtk::Adjustment::NONE);
    scroller.set_policy(gtk::PolicyType::Never, gtk::PolicyType::Automatic);
    scroller.set_propagate_natural_height(true);
    // Under the smallest window, with room for the popover's own edge.
    scroller.set_max_content_height(120);
    scroller.set_size_request(at.width().clamp(80, WIDTH - 40), -1);
    scroller.add(&list);
    let popover = gtk::Popover::new(Some(view));
    popover.set_pointing_to(at);
    popover.set_constrain_to(gtk::PopoverConstraint::Window);
    popover.add(&scroller);
    list.connect_row_activated({
        let (menu, popover) = (menu.clone(), popover.clone());
        move |_, row| {
            menu.activate_item(u32::try_from(row.index()).unwrap_or(0));
            popover.popdown();
        }
    });
    menu.connect_close({
        let popover = popover.clone();
        move |_| popover.popdown()
    });
    popover.connect_closed({
        let menu = menu.clone();
        move |popover| {
            menu.close();
            // Not while its own signal runs.
            let popover = popover.clone();
            gtk::glib::idle_add_local_once(move || unsafe { popover.destroy() });
        }
    });
    popover.show_all();
    list.grab_focus();
}

fn respond(request: &URISchemeRequest, body: &str, policy: &str) {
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
}

/// WebKit's switches for single features have no binding of their own.
fn turn_off(settings: &Settings, names: &[&str]) {
    use webkit2gtk::glib::translate::ToGlibPtr;
    use webkit2gtk_sys as ffi;
    unsafe {
        let all = ffi::webkit_settings_get_all_features();
        for index in 0..ffi::webkit_feature_list_get_length(all) {
            let feature = ffi::webkit_feature_list_get(all, index);
            let name = std::ffi::CStr::from_ptr(ffi::webkit_feature_get_identifier(feature));
            if name.to_str().is_ok_and(|name| names.contains(&name)) {
                ffi::webkit_settings_set_feature_enabled(settings.to_glib_none().0, feature, 0);
            }
        }
        ffi::webkit_feature_list_unref(all);
    }
}

fn sealed_view(context: &str, app: impl Fn(URISchemeRequest) + 'static) -> Result<WebView, String> {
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
    if let Some(bundle) = std::env::var_os(BUNDLE) {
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
    web.register_uri_scheme("mini-app", move |request| match request.uri().as_deref() {
        Some(SHELL_URL) => respond(request, &shell, SHELL_POLICY),
        Some(APP_URL) => app(request.clone()),
        _ => request.finish_error(&mut webkit2gtk::glib::Error::new(
            webkit2gtk::gio::IOErrorEnum::NotFound,
            "Not found",
        )),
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

    turn_off(&settings, &OFF);

    let content = UserContentManager::new();
    content.add_script(&UserScript::new(
        TAKE_AWAY,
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
    view.connect_run_color_chooser(|_, request| {
        request.cancel();
        true
    });
    // By name: the binding aborts on a menu opened from the keyboard, which
    // comes without an event.
    view.connect_local("show-option-menu", false, |values| {
        if let [view, options, _, at] = values {
            if let (Ok(view), Ok(options), Ok(at)) = (view.get(), options.get(), at.get()) {
                menu(&view, &options, &at);
            }
        }
        Some(true.to_value())
    });
    // WebKit's answer is a window of the page's words, over any other.
    view.connect_query_tooltip(|view, _, _, _, _| {
        view.stop_signal_emission_by_name("query-tooltip");
        false
    });
    view.connect_create(|_, _| None);
    view.connect_enter_fullscreen(|_| true);
    view.connect_print(|_, _| true);
    view.connect_script_dialog(|_, _| true);
    view.connect_show_notification(|_, _| true);
    view.connect_web_process_terminated(|_, reason| {
        leave(match reason {
            WebProcessTerminationReason::ExceededMemoryLimit => MEMORY,
            _ => CRASHED,
        })
    });
    Ok(view)
}

/// The box is a process of its own, so this is for all it draws.
fn style(window: &gtk::Window, dark: bool) {
    let (surface, text, border) = if dark {
        ("#1c1c1c", "#f2f2f2", "#3a3a3a")
    } else {
        ("#ffffff", "#1a1a1a", "#dcdcdc")
    };
    let css = format!(
        "* {{ text-shadow: none; -gtk-icon-shadow: none; }} \
         decoration, decoration:backdrop {{ box-shadow: 0 0 0 1px {border}; }} \
         window, headerbar, headerbar:backdrop, popover, popover:backdrop, list, row {{ \
         background: {surface}; color: {text}; border-color: {border}; box-shadow: none; }} \
         headerbar .subtitle {{ color: {text}; opacity: .7; }} \
         row {{ padding: 4px 8px; }} row:hover, row:selected {{ background: {border}; }} \
         button, button:backdrop {{ background: {surface}; color: {text}; \
         border: 1px solid {border}; box-shadow: none; }}"
    );
    let provider = gtk::CssProvider::new();
    if provider.load_from_data(css.as_bytes()).is_err() {
        return;
    }
    if let Some(screen) = gtk::prelude::GtkWindowExt::screen(window) {
        gtk::StyleContext::add_provider_for_screen(
            &screen,
            &provider,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }
}
