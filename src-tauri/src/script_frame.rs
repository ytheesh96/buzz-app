//! The page behind a plugin's script frame: an empty document that runs one
//! script its embedder posts to it.
//!
//! It is served from its own scheme so that it has its own content policy; the
//! app's policy stays as it is. The page takes no input from the URL, so
//! every frame gets the same bytes. What the policy cannot express is refused
//! natively: `app_navigation` holds every navigation that touches such a frame,
//! [`macos::guard_messages`] drops native messages from every subframe, and
//! [`macos::block_loads`] keeps links from contacting a host early. The page is
//! served only with all three in place; until that is known, a frame waits.

use std::borrow::Cow;
use std::sync::{Mutex, PoisonError};

use base64::Engine as _;
use sha2::{Digest as _, Sha256};
use tauri::http::{Response, StatusCode};

pub(crate) const SCHEME: &str = "buzz-frame";
/// The scheme's only page, and the exact source `frame-src` allows.
pub(crate) const PAGE_URL: &str = "buzz-frame://localhost/script";
const PAGE: &str = include_str!("../script-frame.html");
const POLICY: &str = include_str!("../script-frame.csp");

type Answer = Box<dyn FnOnce(bool) + Send>;

static GATE: Gate = Gate(Mutex::new(Guards {
    window: 0,
    in_place: None,
    waiting: Vec::new(),
}));

/// Whether the main window has every guard, and the frames waiting to know.
struct Gate(Mutex<Guards>);

struct Guards {
    /// Counts main windows, so that a late result can't speak for a newer one.
    window: u64,
    in_place: Option<bool>,
    waiting: Vec<Answer>,
}

impl Gate {
    fn guards(&self) -> std::sync::MutexGuard<'_, Guards> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Answers now, or once the guards of the newest window are settled.
    fn ask(&self, answer: Answer) {
        let mut guards = self.guards();
        let Some(in_place) = guards.in_place else {
            guards.waiting.push(answer);
            return;
        };
        drop(guards);
        answer(in_place);
    }

    fn new_window(&self) -> u64 {
        let mut guards = self.guards();
        guards.in_place = None;
        guards.window += 1;
        guards.window
    }

    fn settle(&self, window: u64, in_place: bool) {
        let mut guards = self.guards();
        if guards.window != window {
            return;
        }
        guards.in_place = Some(in_place);
        let waiting = std::mem::take(&mut guards.waiting);
        drop(guards);
        for answer in waiting {
            answer(in_place);
        }
    }
}

/// The page's own script by hash, and code that script compiles. Everything
/// that loads, connects, nests or submits is refused.
fn policy() -> String {
    let script = PAGE
        .split_once("<script>")
        .and_then(|(_, rest)| rest.split_once("</script>"))
        .map(|(script, _)| script)
        .expect("the page has one script");
    let hash = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(script));
    POLICY
        .trim_end()
        .replace("<page script>", &format!("sha256-{hash}"))
}

fn respond(label: &str, url: &str, guarded: bool) -> Response<Cow<'static, [u8]>> {
    // A refusal is HTML too: WebKit cancels a load of unknown type, and then the
    // frame gets no `load` event and the plugin hears of the failure much later.
    let response = Response::builder()
        .header("Cache-Control", "no-store")
        .header("Content-Type", "text/html; charset=utf-8");
    if !guarded || label != "main" || url != PAGE_URL {
        return response
            .status(StatusCode::NOT_FOUND)
            .body(Cow::Borrowed(&[][..]))
            .expect("static response");
    }
    response
        .header("Content-Security-Policy", policy())
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header("X-DNS-Prefetch-Control", "off")
        .body(Cow::Borrowed(PAGE.as_bytes()))
        .expect("static response")
}

#[cfg(target_os = "macos")]
pub(crate) fn protocol<R: tauri::Runtime>(
    ctx: tauri::UriSchemeContext<'_, R>,
    request: tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let (label, url) = (ctx.webview_label().to_owned(), request.uri().to_string());
    GATE.ask(Box::new(move |guarded| {
        responder.respond(respond(&label, &url, guarded));
    }));
}

/// Serves the page in this main window only once every guard is in place there;
/// `navigation_guarded` says whether the caller's is.
#[cfg(target_os = "macos")]
pub(crate) fn allow_if_guarded(
    platform: &tauri::webview::PlatformWebview,
    navigation_guarded: bool,
) {
    let window = GATE.new_window();
    let settle = move |result: Result<(), String>| {
        if let Err(missing) = &result {
            eprintln!("{missing}; plugin script frames are off");
        }
        GATE.settle(window, result.is_ok());
    };
    if !navigation_guarded {
        settle(Err("Could not guard navigations".into()));
    } else if !macos::guard_messages() {
        settle(Err("Could not guard native messages".into()));
    } else {
        macos::block_loads(platform, settle);
    }
}

/// A document's address and whether it is the window's own page.
#[derive(Clone, Copy)]
pub(crate) struct Document<'a> {
    pub url: Option<&'a str>,
    pub main: bool,
}

impl Document<'_> {
    fn is_script_frame(self) -> bool {
        self.url.is_some_and(is_script_frame_url)
    }
}

pub(crate) fn is_script_frame_url(url: &str) -> bool {
    url.strip_prefix(SCHEME)
        .is_some_and(|rest| rest.starts_with(':'))
}

/// Whether a navigation that touches a script frame may proceed, or `None` when
/// it touches none. The app's page may load the frame page into a new subframe;
/// after that a frame goes nowhere and sends nothing anywhere else. A subframe
/// that asks without an address could be one, so it is refused too.
pub(crate) fn navigation(
    url: Option<&str>,
    source: Option<Document<'_>>,
    target: Option<Document<'_>>,
) -> Option<bool> {
    let touches = |document: Option<Document<'_>>| document.is_some_and(Document::is_script_frame);
    let unknown = source.is_some_and(|source| !source.main && source.url.is_none());
    if unknown || touches(source) || touches(target) {
        return Some(false);
    }
    url.is_some_and(is_script_frame_url).then(|| {
        url == Some(PAGE_URL)
            && source.is_some_and(|source| source.main)
            && target.is_some_and(|target| !target.main)
    })
}

#[cfg(target_os = "macos")]
pub(crate) mod macos {
    use std::sync::OnceLock;

    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{msg_send, sel};
    use objc2_foundation::{MainThreadMarker, NSError, NSProcessInfo, NSString};
    use objc2_web_kit::{WKContentRuleList, WKContentRuleListStore, WKFrameInfo, WKWebView};

    /// Blocks every load a script frame's document asks for. The content policy
    /// covers most of them, but not `<link rel="preconnect">` and
    /// `<link rel="dns-prefetch">`, whose host names can carry data out.
    const RULES: &str = r#"[{
        "trigger": { "url-filter": ".*", "if-frame-url": ["^buzz-frame:"] },
        "action": { "type": "block" }
    }]"#;

    type Receive = unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject, &AnyObject);

    static RECEIVE: OnceLock<Receive> = OnceLock::new();

    /// Drops native messages from every subframe before Wry reads them. WebKit
    /// offers the page's message handler to each frame, and Tauri tells callers
    /// apart only by a key it gives the top page. Nothing in the app
    /// sends one from a subframe. Returns whether the guard is in place.
    pub(crate) fn guard_messages() -> bool {
        if RECEIVE.get().is_some() {
            return true;
        }
        // Wry names the class after its own module path and version.
        let classes = AnyClass::classes();
        let mut handlers = classes.iter().filter(|class| {
            let name = class.name().to_bytes();
            name.starts_with(b"wry::") && name.windows(18).any(|part| part == b"WryWebViewDelegate")
        });
        let (Some(class), None) = (handlers.next(), handlers.next()) else {
            return false;
        };
        let Some(method) =
            class.instance_method(sel!(userContentController:didReceiveScriptMessage:))
        else {
            return false;
        };
        // SAFETY: `WKScriptMessageHandler` declares the method with this
        // signature, and Wry's class implements that protocol.
        unsafe {
            if RECEIVE
                .set(std::mem::transmute::<Imp, Receive>(method.implementation()))
                .is_err()
            {
                return true;
            }
            method.set_implementation(std::mem::transmute::<Receive, Imp>(receive));
        }
        true
    }

    /// Attaches [`RULES`] to the window, then says whether they apply there.
    pub(super) fn block_loads(
        platform: &tauri::webview::PlatformWebview,
        done: impl Fn(Result<(), String>) + 'static,
    ) {
        // Older versions accept the rules, but don't apply them to those links.
        // A build made with an older SDK is told that macOS 26 is 16.
        let version = NSProcessInfo::processInfo().operatingSystemVersion();
        if version.majorVersion < 16 {
            return done(Err("Script frames need macOS 26".into()));
        }
        // SAFETY: Wry's `inner()` is its live `WKWebView`.
        let webview = unsafe { platform.inner().cast::<WKWebView>().as_ref() };
        let store = MainThreadMarker::new()
            .and_then(|main| unsafe { WKContentRuleListStore::defaultStore(main) });
        let (Some(webview), Some(store)) = (webview, store) else {
            return done(Err("Could not reach WebKit's content rules".into()));
        };
        let controller = unsafe { webview.configuration().userContentController() };
        let compiled =
            block2::RcBlock::new(move |rules: *mut WKContentRuleList, error: *mut NSError| {
                // SAFETY: WebKit passes the compiled rules or an error.
                match unsafe { (rules.as_ref(), error.as_ref()) } {
                    (Some(rules), _) => {
                        unsafe { controller.addContentRuleList(rules) };
                        done(Ok(()));
                    }
                    (None, error) => done(Err(format!(
                        "Could not compile the content rules: {}",
                        error.map_or_else(String::new, |error| error
                            .localizedDescription()
                            .to_string())
                    ))),
                }
            });
        unsafe {
            store.compileContentRuleListForIdentifier_encodedContentRuleList_completionHandler(
                Some(&NSString::from_str("buzz-script-frame")),
                Some(&NSString::from_str(RULES)),
                Some(&compiled),
            );
        }
    }

    unsafe extern "C-unwind" fn receive(
        this: &AnyObject,
        selector: Sel,
        controller: *mut AnyObject,
        message: &AnyObject,
    ) {
        // SAFETY: WebKit passes a `WKScriptMessage`, whose `frameInfo` is a
        // `WKFrameInfo`.
        let frame: Option<Retained<WKFrameInfo>> = unsafe { msg_send![message, frameInfo] };
        if !frame.is_some_and(|frame| unsafe { frame.isMainFrame() }) {
            eprintln!("Refused a native message from a subframe");
            return;
        }
        if let Some(original) = RECEIVE.get() {
            // SAFETY: the original implementation, with the arguments it was sent.
            unsafe { original(this, selector, controller, message) }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: Option<Document<'_>> = Some(Document {
        url: Some("tauri://localhost/"),
        main: true,
    });
    const NEW: Option<Document<'_>> = Some(Document {
        url: None,
        main: false,
    });
    const EMBED: Option<Document<'_>> = Some(Document {
        url: Some("https://embed.example.org/"),
        main: false,
    });
    const FRAME: Option<Document<'_>> = Some(Document {
        url: Some(PAGE_URL),
        main: false,
    });

    #[test]
    fn a_script_frame_loads_once_and_goes_nowhere() {
        for (name, url, source, target, expected) in [
            ("load", PAGE_URL, APP, NEW, Some(true)),
            ("over the app", PAGE_URL, APP, APP, Some(false)),
            ("in a new window", PAGE_URL, APP, None, Some(false)),
            ("from an embed", PAGE_URL, EMBED, EMBED, Some(false)),
            (
                "another page",
                "buzz-frame://localhost/x",
                APP,
                NEW,
                Some(false),
            ),
            ("reload", PAGE_URL, FRAME, FRAME, Some(false)),
            (
                "itself away",
                "https://example.org/",
                FRAME,
                FRAME,
                Some(false),
            ),
            ("the app", "https://example.org/", FRAME, APP, Some(false)),
            ("a popup", "https://example.org/", FRAME, None, Some(false)),
            ("a nested frame", "about:srcdoc", FRAME, NEW, Some(false)),
            (
                "moved by the app",
                "tauri://localhost/",
                APP,
                FRAME,
                Some(false),
            ),
            (
                "from a frame without an address",
                "https://example.org/",
                NEW,
                NEW,
                Some(false),
            ),
            ("a new embed", "https://embed.example.org/", APP, NEW, None),
            (
                "unrelated embed",
                "https://example.org/",
                EMBED,
                EMBED,
                None,
            ),
            ("unrelated page", "tauri://localhost/", APP, APP, None),
        ] {
            assert_eq!(navigation(Some(url), source, target), expected, "{name}");
        }
        assert_eq!(navigation(None, FRAME, None), Some(false));
    }

    #[test]
    fn a_frame_waits_for_the_guards_of_the_newest_window() {
        let gate = Gate(Mutex::new(Guards {
            window: 0,
            in_place: None,
            waiting: Vec::new(),
        }));
        let (sender, answers) = std::sync::mpsc::channel();
        let ask = || {
            let sender = sender.clone();
            gate.ask(Box::new(move |guarded| sender.send(guarded).unwrap()));
        };
        ask();
        let first = gate.new_window();
        let second = gate.new_window();
        gate.settle(first, true);
        assert!(answers.try_recv().is_err());
        gate.settle(second, false);
        assert_eq!(answers.try_recv(), Ok(false));
        let third = gate.new_window();
        ask();
        assert!(answers.try_recv().is_err());
        gate.settle(third, true);
        assert_eq!(answers.try_recv(), Ok(true));
        ask();
        assert_eq!(answers.try_recv(), Ok(true));
    }

    #[test]
    fn the_page_is_served_only_to_the_app_and_only_when_guarded() {
        let served = respond("main", PAGE_URL, true);
        assert_eq!(served.status(), StatusCode::OK);
        let policy = served.headers()["Content-Security-Policy"]
            .to_str()
            .unwrap();
        // The browser test runs the page under the rest of the policy.
        let script = PAGE.split("<script>").nth(1).unwrap();
        let script = script.split("</script>").next().unwrap();
        let hash = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(script));
        assert!(policy.contains(&format!("script-src 'sha256-{hash}' 'unsafe-eval';")));
        for (label, url, guarded) in [
            ("main", PAGE_URL, false),
            ("huddle", PAGE_URL, true),
            ("main", "buzz-frame://localhost/other", true),
            ("main", "buzz-frame://localhost/script?x", true),
        ] {
            let refused = respond(label, url, guarded);
            assert_eq!(
                refused.status(),
                StatusCode::NOT_FOUND,
                "{label} {url} {guarded}"
            );
            assert!(refused.body().is_empty());
            // Without a type WebKit fires no `load`, and the failure is late.
            assert!(refused.headers().contains_key("Content-Type"));
        }
    }
}
