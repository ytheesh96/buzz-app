//! A stand-in for Buzz: a message list in a WebKit page like Buzz's, and mini
//! apps inside it that run in Buzz's real box. Not part of the app.

mod mini_app {
    #[allow(dead_code)]
    pub mod linux;
}

use std::cell::RefCell;
use std::collections::HashMap;
use std::os::unix::fs::FileExt;
use std::sync::{Arc, Mutex};

use gtk::prelude::*;
use mini_app::linux::{self, inline};
use webkit2gtk::{
    URISchemeRequestExt, UserContentManager, UserContentManagerExt, WebContext, WebContextExt,
    WebView, WebViewExt,
};

const LOOK: &str = include_str!("../../../src/bundled/mini-apps/page.html");

thread_local! {
    /// The windows by name, and which of them shows the app.
    static VIEWS: RefCell<HashMap<&'static str, (gtk::Window, WebView)>> = RefCell::default();
    static SHOWS: RefCell<&'static str> = const { RefCell::new("list") };
}
/// The size of the picture in memory, for a window that takes it over.
static PICTURE: Mutex<(i32, i32)> = Mutex::new((0, 0));
static APP: Mutex<Option<(Arc<inline::Inline>, u32)>> = Mutex::new(None);

fn main() {
    linux::run_if_asked();
    if let [_, flag, kind] = &std::env::args().collect::<Vec<_>>()[..] {
        if flag == "--evil" {
            evil(kind);
        }
    }
    // For the "frame in Buzz's own page" comparisons nothing is changed here.
    gtk::init().unwrap();
    let frames = Arc::new(inline::Frames::new().unwrap());
    let web = context(&frames);
    open(&web, "list", 1100, 860, &frames);
    gtk::main();
}

fn context(frames: &Arc<inline::Frames>) -> WebContext {
    let web = WebContext::builder()
        .website_data_manager(&webkit2gtk::WebsiteDataManager::new_ephemeral())
        .build();
    if let Ok(folder) = std::env::var("EXT") {
        web.set_web_extensions_directory(&folder);
        let path = format!("/proc/{}/fd/{}", std::process::id(), frames.fd());
        web.set_web_extensions_initialization_user_data(&path.to_variant());
    }
    let frames = frames.clone();
    web.register_uri_scheme("bench", move |request| {
        let uri = request.uri().unwrap_or_default();
        let path = uri
            .trim_start_matches("bench://localhost/")
            .split(['?', '#'])
            .next()
            .unwrap_or("");
        let (body, kind) = if let Some(part) = path.strip_prefix("frame/") {
            (
                rows(&frames, part).unwrap_or_default(),
                "application/octet-stream",
            )
        } else if let Some(name) = path
            .strip_prefix("samples/")
            .filter(|name| !name.contains('/'))
        {
            let folder = std::env::var("SAMPLES").unwrap_or_default();
            (
                std::fs::read(format!("{folder}/{name}")).unwrap_or_default(),
                "text/plain",
            )
        } else {
            let kind = if path.ends_with(".js") {
                "text/javascript"
            } else {
                "text/html"
            };
            let folder = std::env::var("PAGE").unwrap_or_default();
            let known = ["list.html", "float.html", "view.js", "measure.js"].contains(&path);
            let body = known
                .then(|| std::fs::read(format!("{folder}/{path}")).ok())
                .flatten();
            (body.unwrap_or_default(), kind)
        };
        let length = body.len() as i64;
        let stream = gtk::gio::MemoryInputStream::from_bytes(&gtk::glib::Bytes::from_owned(body));
        request.finish(&stream, length, Some(kind));
    });
    web
}

/// The other way to the page: a rectangle as the body of an answer.
fn rows(frames: &inline::Frames, part: &str) -> Option<Vec<u8>> {
    let numbers: Vec<usize> = part
        .split('/')
        .filter_map(|part| part.parse().ok())
        .collect();
    let [across, x, y, w, h] = numbers[..] else {
        return None;
    };
    if w > across || across > 1600 || h > 1600 {
        return None;
    }
    let file =
        std::fs::File::from(std::fs::File::open(format!("/proc/self/fd/{}", frames.fd())).ok()?);
    let mut out = vec![0; w * h * 4];
    for (row, line) in out.chunks_exact_mut(w * 4).enumerate() {
        file.read_exact_at(line, (((y + row) * across + x) * 4) as u64)
            .ok()?;
        for pixel in line.chunks_exact_mut(4) {
            pixel.swap(0, 2);
            pixel[3] = 255;
        }
    }
    Some(out)
}

fn open(web: &WebContext, name: &'static str, w: i32, h: i32, frames: &Arc<inline::Frames>) {
    let content = UserContentManager::new();
    content.register_script_message_handler("bench");
    let (context, memory) = (web.clone(), frames.clone());
    content.connect_script_message_received(Some("bench"), move |_, message| {
        let said = message
            .js_value()
            .map(|value| value.to_string())
            .unwrap_or_default();
        hear(&context, name, &said, &memory);
    });
    let view = WebView::builder()
        .web_context(web)
        .user_content_manager(&content)
        .build();
    if let Some(settings) = WebViewExt::settings(&view) {
        settings.set_property("enable-write-console-messages-to-stdout", true);
    }
    view.connect_web_process_terminated(|_, why| {
        println!("BUZZ PAGE DIED {why:?}");
        std::process::exit(9);
    });
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_title(name);
    window.set_default_size(w, h);
    if name == "float" {
        window.move_(330, 170);
    }
    window.add(&view);
    window.connect_delete_event(move |window, _| {
        if name == "list" {
            linux::stop(None);
            std::process::exit(0);
        }
        window.hide();
        show_in("list");
        gtk::glib::Propagation::Stop
    });
    window.show_all();
    let query = std::env::var("RUN").unwrap_or_default();
    view.load_uri(&format!("bench://localhost/{name}.html?{query}"));
    VIEWS.with_borrow_mut(|views| views.insert(name, (window, view)));
}

/// Moves the picture to another of Buzz's windows. The box isn't told.
fn show_in(name: &'static str) {
    let before = SHOWS.replace(name);
    tell(before, "{\"kind\":\"away\"}");
    let (w, h) = *PICTURE.lock().unwrap();
    tell(name, &format!("{{\"kind\":\"here\",\"w\":{w},\"h\":{h}}}"));
}

fn tell(name: &'static str, event: &str) {
    VIEWS.with_borrow(|views| {
        if let Some((_, view)) = views.get(name) {
            view.evaluate_javascript(
                &format!("hear({event})"),
                None,
                None,
                gtk::gio::Cancellable::NONE,
                |_| {},
            );
        }
    });
}

/// From any thread to whichever window shows the app.
fn tell_shown(event: String) {
    gtk::glib::MainContext::default().invoke(move || tell(SHOWS.with_borrow(|name| *name), &event));
}

fn hear(web: &WebContext, from: &'static str, said: &str, frames: &Arc<inline::Frames>) {
    let (word, rest) = said.split_once('\t').unwrap_or((said, ""));
    match word {
        "order" => {
            if let Some((app, _)) = &*APP.lock().unwrap() {
                if SHOWS.with_borrow(|name| *name == from) {
                    app.order(rest);
                }
            }
        }
        "run" => run(rest, frames.clone()),
        "evil" => run_evil(rest),
        // For the bench: ends the fake box from outside.
        "endevil" => {
            if let Some((app, _)) = &*APP.lock().unwrap() {
                app.end();
            }
            for entry in std::fs::read_dir("/proc").unwrap().flatten() {
                let line = std::fs::read(entry.path().join("cmdline")).unwrap_or_default();
                if String::from_utf8_lossy(&line).contains("release/bench\0--evil") {
                    let id = entry.file_name().to_string_lossy().parse().unwrap_or(0);
                    if id > 0 {
                        unsafe { libc::kill(id, libc::SIGKILL) };
                    }
                }
            }
        }
        "stop" => {
            if let Some((app, _)) = &*APP.lock().unwrap() {
                app.end();
            }
            let id = APP.lock().unwrap().as_ref().map(|(_, id)| *id);
            linux::stop(id);
        }
        "log" => println!("{rest}"),
        "clipboard" => gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).set_text(rest),
        "float" => {
            let there =
                VIEWS.with_borrow(|views| views.get("float").map(|(window, _)| window.clone()));
            match there {
                Some(window) => window.show_all(),
                None => open(web, "float", 520, 560, frames),
            }
            show_in("float");
        }
        "back" => {
            VIEWS.with_borrow(|views| views["float"].0.hide());
            show_in("list");
        }
        "usage" => tell(from, &format!("{{\"kind\":\"usage\",\"now\":{}}}", usage())),
        "quit" => {
            linux::stop(None);
            std::process::exit(0);
        }
        _ => {}
    }
}

fn run(asked: &str, frames: Arc<inline::Frames>) {
    #[derive(serde::Deserialize)]
    struct Asked {
        html: String,
        size: inline::Size,
        dark: bool,
        #[serde(default)]
        context: serde_json::Value,
        look: String,
        run: u32,
    }
    let asked: Asked = serde_json::from_str(asked).unwrap();
    let Some(app) = inline::Inline::new(asked.size) else {
        return tell_shown("{\"kind\":\"ended\",\"why\":\"size\"}".into());
    };
    std::thread::spawn(move || {
        let began = std::time::Instant::now();
        let html = LOOK.replace("/* THEME */", &asked.look) + &asked.html;
        let inside = linux::Inside {
            inline: app.clone(),
            frames,
            tell: Box::new(|event| {
                if let inline::Event::Frame { w, h, .. } = event {
                    *PICTURE.lock().unwrap() = (w, h);
                }
                tell_shown(serde_json::to_string(&event).unwrap());
            }),
        };
        let opened = linux::open_inline(&html, &asked.context, asked.dark, inside, move |why| {
            tell_shown(format!(
                "{{\"kind\":\"ended\",\"why\":{why:?},\"run\":{}}}",
                asked.run
            ));
        });
        match opened {
            Ok(id) => {
                *APP.lock().unwrap() = Some((app, id));
                tell_shown(format!(
                    "{{\"kind\":\"started\",\"ms\":{}}}",
                    began.elapsed().as_millis()
                ));
            }
            Err(why) => tell_shown(format!("{{\"kind\":\"ended\",\"why\":{why:?}}}")),
        }
    });
}

/// A box that someone has taken over: it says what it likes, as fast as it can.
fn evil(kind: &str) -> ! {
    use std::io::{BufRead, Write};
    let mut out = std::io::BufWriter::new(std::io::stdout());
    let mut input = std::io::stdin().lock();
    let mut at = 0_u64;
    let mut line = String::new();
    loop {
        at += 1;
        let said = match kind {
            "unasked" => "frame 1600 1600 0 0 1600 1600\n".to_owned(),
            // Keeps to the protocol, with the largest picture each time.
            "largest" => {
                line.clear();
                let _ = input.read_line(&mut line);
                if line != "go\n" {
                    continue;
                }
                "frame 1600 1600 0 0 1600 1600\n".to_owned()
            }
            "lines" => format!(
                "cursor {}\nheight {}\ncaret {} 1 1 1\nstuck {}\n",
                at % 30 + 1,
                at % 600 + 40,
                at % 500,
                at % 2
            ),
            "endless" => "x".repeat(4096),
            _ => "copied 60000\n".to_owned(),
        };
        if out.write_all(said.as_bytes()).is_err() || (kind == "largest" && out.flush().is_err()) {
            std::process::exit(1);
        }
    }
}

/// Listens to it with the same code as for a real box.
fn run_evil(kind: &str) {
    let app = inline::Inline::new(inline::Size {
        w: 640,
        h: 480,
        scale: 1,
    })
    .unwrap();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--evil", kind])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let (input, output) = (child.stdin.take().unwrap(), child.stdout.take().unwrap());
    let feed = app.clone();
    std::thread::spawn(move || feed.feed(input));
    *APP.lock().unwrap() = Some((app.clone(), 0));
    tell_shown("{\"kind\":\"started\",\"ms\":0}".into());
    std::thread::spawn(move || {
        let mut output = std::io::BufReader::new(output);
        let last = app.hear(&mut output, &|event| {
            tell_shown(serde_json::to_string(&event).unwrap())
        });
        app.end();
        let _ = child.kill();
        let _ = child.wait();
        let last: String = last.chars().take(40).collect();
        tell_shown(format!(
            "{{\"kind\":\"ended\",\"why\":{:?}}}",
            format!("refused: {last}")
        ));
    });
}

/// Processor time in ms and memory in MB: Buzz's own process, its page's
/// process, and the box as the kernel counts it.
fn usage() -> serde_json::Value {
    let me = std::process::id();
    let mut page = (0.0, 0.0);
    for entry in std::fs::read_dir("/proc").unwrap().flatten() {
        let Ok(id) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let stat = std::fs::read_to_string(format!("/proc/{id}/stat")).unwrap_or_default();
        if stat.contains("(WebKitWebProces)")
            && stat
                .rsplit(") ")
                .next()
                .is_some_and(|rest| rest.split(' ').nth(1) == Some(&me.to_string()))
        {
            let (time, memory) = process(id);
            page = (page.0 + time, page.1 + memory);
        }
    }
    let (time, memory) = process(me);
    let mut inside = serde_json::Value::Null;
    let base = format!(
        "/sys/fs/cgroup/user.slice/user-{0}.slice/user@{0}.service/app.slice",
        unsafe { libc::getuid() }
    );
    for entry in std::fs::read_dir(base).into_iter().flatten().flatten() {
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with("buzz-mini-app-")
        {
            let read =
                |file: &str| std::fs::read_to_string(entry.path().join(file)).unwrap_or_default();
            let field = |text: &str, name: &str| {
                text.lines()
                    .find_map(|line| line.strip_prefix(name)?.trim().parse::<f64>().ok())
                    .unwrap_or(0.0)
            };
            let cpu = read("cpu.stat");
            inside = serde_json::json!({
                "ms": field(&cpu, "usage_usec ") / 1000.0,
                "throttled": field(&cpu, "throttled_usec ") / 1000.0,
                "mb": read("memory.current").trim().parse::<f64>().unwrap_or(0.0) / 1048576.0,
                "peak": read("memory.peak").trim().parse::<f64>().unwrap_or(0.0) / 1048576.0,
            });
        }
    }
    serde_json::json!({ "buzz": { "ms": time, "mb": memory }, "page": { "ms": page.0, "mb": page.1 }, "box": inside })
}

fn process(id: u32) -> (f64, f64) {
    let stat = std::fs::read_to_string(format!("/proc/{id}/stat")).unwrap_or_default();
    let fields: Vec<&str> = stat.rsplit(") ").next().unwrap_or("").split(' ').collect();
    let ticks: f64 = fields
        .get(11..13)
        .into_iter()
        .flatten()
        .filter_map(|part| part.parse::<f64>().ok())
        .sum();
    let memory = std::fs::read_to_string(format!("/proc/{id}/smaps_rollup")).unwrap_or_default();
    let memory = memory.lines().find_map(|line| {
        line.strip_prefix("Pss:")?
            .trim()
            .trim_end_matches(" kB")
            .parse::<f64>()
            .ok()
    });
    (ticks * 10.0, memory.unwrap_or(0.0) / 1024.0)
}
