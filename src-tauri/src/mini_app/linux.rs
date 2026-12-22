//! The mini app box on Linux, seen from Buzz. See `mod.rs` for what it promises.
//!
//! The box is this executable started again, inside two things Buzz sets up
//! itself and WebKit has no say in:
//! - a systemd scope, which caps memory, processor and processes, and ends them
//!   all at once;
//! - bubblewrap: an empty network, none of the reader's files or Buzz's
//!   environment, processes that end with Buzz, and a screen connection of its
//!   own (`display.rs`).
//!
//! Everything WebKit does happens in there, so a page that freezes or breaks
//! WebKit has only the box. `host.rs` is what runs inside. The box looks at its
//! own walls and Buzz looks at the limits, each time, before the page goes in.
//! Whatever is missing, the page doesn't run.

mod display;
mod host;
pub mod inline;
mod screen;

use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

/// First argument that makes this executable the box.
const BOX: &str = "--mini-app-box";
/// Tells the box which folder an AppImage runs from.
const BUNDLE: &str = "APPDIR";
const START_WITHIN: Duration = Duration::from_secs(15);

/// What the box says, one line each.
const READY: &str = "ready";
const CLOSED: &str = "closed";
const STOPPED: &str = "stopped";
const MEMORY: &str = "memory";
const CRASHED: &str = "crashed";
/// What Buzz reads of a line at most.
const LONGEST_LINE: u64 = 200;

/// For all of the box together, as systemd's setting and the kernel's file.
/// Threads count as processes. Processor: one core's worth.
const LIMITS: [(&str, &str, &str); 4] = [
    ("MemoryMax=805306368", "memory.max", "805306368"),
    ("MemorySwapMax=0", "memory.swap.max", "0"),
    ("TasksMax=256", "pids.max", "256"),
    ("CPUQuota=100%", "cpu.max", "100000 100000"),
];

struct Running {
    id: u32,
    sandbox: Arc<Sandbox>,
}

/// One at a time bounds what they use.
static RUNNING: Mutex<Option<Running>> = Mutex::new(None);

struct Sandbox {
    child: Mutex<Child>,
    /// The scope's name, which its control group ends in.
    unit: String,
}

impl Sandbox {
    fn group(&self) -> Option<PathBuf> {
        let id = lock(&self.child).id();
        let groups = std::fs::read_to_string(format!("/proc/{id}/cgroup")).ok()?;
        let group = groups.lines().find_map(|line| line.strip_prefix("0::/"))?;
        // Any other group holds Buzz, and maybe the whole desktop.
        group
            .ends_with(&self.unit)
            .then(|| Path::new("/sys/fs/cgroup").join(group))
    }

    fn limited(&self) -> bool {
        self.group().is_some_and(|group| {
            LIMITS.iter().all(|(_, file, value)| {
                std::fs::read_to_string(group.join(file)).is_ok_and(|found| found.trim() == *value)
            })
        })
    }

    fn ran_out_of_memory(&self) -> bool {
        self.group()
            .and_then(|group| std::fs::read_to_string(group.join("memory.events")).ok())
            .is_some_and(|events| {
                events
                    .lines()
                    .filter_map(|line| line.strip_prefix("oom_kill "))
                    .any(|count| count != "0")
            })
    }

    /// Asks nothing of the box, so it works on one that never yields. Either
    /// half is enough: the child's end takes everything inside with it.
    fn kill(&self) {
        if let Some(group) = self.group() {
            let _ = std::fs::write(group.join("cgroup.kill"), "1");
        }
        let _ = lock(&self.child).kill();
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Why a sealed page can't run here, found by starting a box with nothing in
/// it. Blocks: call it off the main thread.
pub fn available() -> Result<(), String> {
    let look = serde_json::json!([{}, false]);
    start(None, look, None, None, |_| {})
}

/// Opens `html` in its own window, ending the one before it. `context` is the
/// MCP Apps host context. `ended` runs once if this succeeds, however the app
/// ends. `stop` works from the moment this is called.
pub fn open(
    html: &str,
    context: &serde_json::Value,
    dark: bool,
    ended: impl Fn(&'static str) + Send + 'static,
) -> Result<u32, String> {
    static LAST: AtomicU32 = AtomicU32::new(0);
    stop(None);
    let id = LAST.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
    let look = serde_json::json!([context, dark]);
    start(Some(id), look, Some(html), None, ended).map(|()| id)
}

/// What an app inside its message needs besides its page.
pub struct Inside {
    pub inline: Arc<inline::Inline>,
    pub frames: Arc<inline::Frames>,
    pub tell: Box<dyn Fn(inline::Event) + Send>,
}

/// Like `open`, but the app is shown by Buzz's page and the box has no
/// connection to the desktop, so it also runs on X11.
pub fn open_inline(
    html: &str,
    context: &serde_json::Value,
    dark: bool,
    inside: Inside,
    ended: impl Fn(&'static str) + Send + 'static,
) -> Result<u32, String> {
    static LAST: AtomicU32 = AtomicU32::new(1 << 31);
    stop(None);
    inside.frames.clear();
    let id = LAST.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
    let look = serde_json::json!([context, dark, inside.inline.look(&inside.frames)]);
    start(Some(id), look, Some(html), Some(inside), ended).map(|()| id)
}

/// Ends app `id`, or whichever runs or is starting. Never waits.
pub fn stop(id: Option<u32>) {
    if let Some(running) = take(id) {
        running.sandbox.kill();
    }
}

fn take(id: Option<u32>) -> Option<Running> {
    lock(&RUNNING).take_if(|running| id.is_none_or(|id| id == running.id))
}

/// Runs a box on a thread of its own: the kernel ends the box with the thread
/// that started it, not only with Buzz.
fn start(
    id: Option<u32>,
    look: serde_json::Value,
    html: Option<&str>,
    inside: Option<Inside>,
    ended: impl Fn(&'static str) + Send + 'static,
) -> Result<(), String> {
    let html = html.map(|html| format!("{}\n", serde_json::json!(html)));
    let (tell, told) = mpsc::channel();
    std::thread::spawn(move || {
        let folder = match tempfile::Builder::new()
            .prefix("buzz-mini-app-")
            .tempdir_in(std::env::var_os("XDG_RUNTIME_DIR").unwrap_or_default())
        {
            Ok(folder) => folder,
            Err(error) => return drop(tell.send(Err(format!("No private folder: {error}")))),
        };
        let started = match &inside {
            Some(inside) => launch(None, Some(inside.frames.fd())).map(|launched| (launched, None)),
            None => display::restricted(folder.path())
                .and_then(|display| Ok((launch(Some(&display.socket), None)?, Some(display)))),
        };
        let ((sandbox, mut input, mut output), _display) = match started {
            Ok(started) => started,
            Err(why) => return drop(tell.send(Err(why))),
        };
        if let Some(id) = id {
            let sandbox = sandbox.clone();
            if let Some(before) = lock(&RUNNING).replace(Running { id, sandbox }) {
                before.sandbox.kill();
            }
        }
        let (started, starting) = mpsc::channel::<()>();
        let late = sandbox.clone();
        std::thread::spawn(move || {
            if starting.recv_timeout(START_WITHIN) == Err(RecvTimeoutError::Timeout) {
                late.kill();
            }
        });
        let mut hear = || {
            let mut line = String::new();
            let _ = output.by_ref().take(LONGEST_LINE).read_line(&mut line);
            line.trim_end().to_owned()
        };
        // A box that ended early can't be written to; `hear` finds out.
        let _ = input.write_all(format!("{look}\n").as_bytes());
        let sealed = match hear().as_str() {
            READY if sandbox.limited() => Ok(()),
            READY => Err("The limits on it aren't in place".into()),
            why => Err(format!("The box didn't start: {why}")),
        };
        drop(started);
        // The box has its socket by now, or is about to end.
        drop(folder);
        let mut reason = CRASHED;
        let run = html.filter(|_| sealed.is_ok());
        if let Some(html) = &run {
            let _ = input.write_all(html.as_bytes());
        }
        let _ = tell.send(sealed);
        if run.is_some() {
            let last = if let Some(inside) = &inside {
                let feed = inside.inline.clone();
                std::thread::spawn(move || feed.feed(input));
                let last = inside.inline.hear(&mut output, &inside.tell);
                inside.inline.end();
                last
            } else {
                hear()
            };
            reason = match last.as_str() {
                CLOSED => CLOSED,
                STOPPED => STOPPED,
                MEMORY => MEMORY,
                _ if sandbox.ran_out_of_memory() => MEMORY,
                _ => CRASHED,
            };
        }
        sandbox.kill();
        // Gone already if `stop` or the next app ended this one.
        if id.is_some_and(|id| take(Some(id)).is_none()) {
            reason = STOPPED;
        }
        let _ = lock(&sandbox.child).wait();
        ended(reason);
    });
    told.recv()
        .unwrap_or_else(|_| Err("Couldn't open the mini app".into()))
}

type Launched = (
    Arc<Sandbox>,
    std::process::ChildStdin,
    BufReader<std::process::ChildStdout>,
);

/// The box gets the desktop's `display`, or `frames` to draw in, never both.
fn launch(display: Option<&Path>, frames: Option<i32>) -> Result<Launched, String> {
    let failed = |error: std::io::Error| format!("Couldn't open the mini app: {error}");
    let unit = format!("buzz-mini-app-{}.scope", uuid::Uuid::new_v4().simple());
    let mut command = Command::new("/usr/bin/systemd-run");
    command
        .args(["--user", "--scope", "--quiet", "--collect", "--unit", &unit])
        .args(LIMITS.iter().flat_map(|(setting, ..)| ["-p", setting]))
        .arg("--")
        .arg("/usr/bin/bwrap")
        .args(walls(display).map_err(failed)?)
        // An AppImage's settings would break the system's programs, and what
        // Buzz was started with is nobody's business. The box gets neither.
        .env_clear()
        // Where systemd is, whatever bus this desktop session is on.
        .envs(std::env::var_os("XDG_RUNTIME_DIR").map(|folder| ("XDG_RUNTIME_DIR", folder)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(frames) = frames {
        use std::os::unix::process::CommandExt;
        // The one file of Buzz's that goes in. Only calls `fcntl`.
        unsafe {
            command.pre_exec(move || match libc::fcntl(frames, libc::F_SETFD, 0) {
                0 => Ok(()),
                _ => Err(std::io::Error::last_os_error()),
            });
        }
    }
    let mut child = command.spawn().map_err(failed)?;
    let (Some(input), Some(output)) = (child.stdin.take(), child.stdout.take()) else {
        return Err("Couldn't open the mini app".into());
    };
    let child = Mutex::new(child);
    Ok((
        Arc::new(Sandbox { child, unit }),
        input,
        BufReader::new(output),
    ))
}

/// Bubblewrap's arguments. The box starts from nothing, so what isn't named
/// here isn't in it: no home folder, no `/run`, no other socket, no device.
fn walls(display: Option<&Path>) -> std::io::Result<Vec<OsString>> {
    let program = std::env::current_exe()?;
    let mut walls: Vec<OsString> = [
        "--unshare-all --unshare-user --die-with-parent --new-session --clearenv --cap-drop ALL",
        "--ro-bind /usr /usr --proc /proc --dev /dev --tmpfs /tmp --dir /tmp/home --dir /tmp/run",
        // WebKit's own sandbox won't start without these. Empty is enough.
        "--dir /sys/block --dir /sys/bus --dir /sys/class --dir /sys/dev --dir /sys/devices",
        "--ro-bind-try /etc/ld.so.cache /etc/ld.so.cache",
        "--ro-bind-try /etc/alternatives /etc/alternatives",
        "--ro-bind-try /etc/fonts /etc/fonts",
        "--ro-bind-try /etc/localtime /etc/localtime",
        "--ro-bind-try /var/cache/fontconfig /var/cache/fontconfig",
        "--setenv PATH /usr/bin --setenv HOME /tmp/home --setenv LANG C.UTF-8",
        "--setenv XDG_RUNTIME_DIR /tmp/run",
        "--setenv GDK_BACKEND wayland --setenv GTK_THEME Adwaita --setenv NO_AT_BRIDGE 1",
        // Set and empty, or WebKit looks for a desktop bus to filter.
        "--setenv WEBKIT_A11Y_BUS_ADDRESS",
    ]
    .iter()
    .flat_map(|line| line.split(' '))
    .map(OsString::from)
    .collect();
    walls.push("".into());
    let mut add =
        |parts: &[&std::ffi::OsStr]| walls.extend(parts.iter().map(|part| (*part).into()));
    if let Some(display) = display {
        let inside = "/tmp/run/wayland";
        add(&["--ro-bind".as_ref(), display.as_ref(), inside.as_ref()]);
        add(&[
            "--setenv".as_ref(),
            "WAYLAND_DISPLAY".as_ref(),
            "wayland".as_ref(),
        ]);
    } else {
        // Its own screen (`screen.rs`) takes text from other layouts this way.
        add(&[
            "--setenv".as_ref(),
            "GTK_IM_MODULE".as_ref(),
            "wayland".as_ref(),
        ]);
    }
    for name in ["/bin", "/sbin", "/lib", "/lib32", "/lib64"] {
        if let Ok(target) = std::fs::read_link(name) {
            add(&["--symlink".as_ref(), target.as_ref(), name.as_ref()]);
        } else {
            add(&["--ro-bind-try".as_ref(), name.as_ref(), name.as_ref()]);
        }
    }
    // Buzz may itself have been started from another AppImage.
    let bundle = std::env::var_os(BUNDLE)
        .map(PathBuf::from)
        .filter(|bundle| program.starts_with(bundle));
    if let Some(bundle) = &bundle {
        add(&["--ro-bind".as_ref(), bundle.as_ref(), bundle.as_ref()]);
        // WebKit finds its other programs from here.
        add(&["--chdir".as_ref(), bundle.join("usr").as_ref()]);
        for (name, inside) in [
            (BUNDLE, ""),
            ("LD_LIBRARY_PATH", "usr/lib"),
            ("GTK_EXE_PREFIX", "usr"),
            ("GTK_DATA_PREFIX", ""),
            ("GTK_PATH", "usr/lib/gtk-3.0"),
            (
                "GTK_IM_MODULE_FILE",
                "usr/lib/gtk-3.0/3.0.0/immodules.cache",
            ),
            (
                "GDK_PIXBUF_MODULE_FILE",
                "usr/lib/gdk-pixbuf-2.0/2.10.0/loaders.cache",
            ),
            ("GSETTINGS_SCHEMA_DIR", "usr/share/glib-2.0/schemas"),
            ("GIO_MODULE_DIR", "usr/lib/gio/modules"),
        ] {
            add(&[
                "--setenv".as_ref(),
                name.as_ref(),
                bundle.join(inside).as_ref(),
            ]);
        }
    } else {
        add(&["--ro-bind".as_ref(), program.as_ref(), program.as_ref()]);
        add(&["--chdir".as_ref(), "/".as_ref()]);
    }
    add(&["--".as_ref(), program.as_ref(), BOX.as_ref()]);
    Ok(walls)
}

/// Doesn't return if this process was started as the box.
pub fn run_if_asked() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|argument| argument == BOX)
    {
        host::run()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Its group is then the one that holds Buzz, or here the tests.
    #[test]
    fn a_process_outside_its_own_scope_is_not_limited_and_ends_alone() {
        let child = Command::new("sleep").arg("60").spawn().unwrap();
        let sandbox = Sandbox {
            child: Mutex::new(child),
            unit: "buzz-mini-app-test.scope".into(),
        };
        assert!(!sandbox.limited());
        sandbox.kill();
        assert!(!lock(&sandbox.child).wait().unwrap().success());
    }
}
