//! The mini app box on Linux, seen from Buzz. See `mod.rs` for what it promises.
//!
//! The box is this executable started again, inside two things Buzz sets up
//! itself and WebKit has no say in:
//! - a systemd scope, which caps memory, processor and processes, and ends them
//!   all at once;
//! - bubblewrap: an empty network, none of the reader's files or Buzz's
//!   environment, no connection to the desktop, and processes that end with Buzz.
//!
//! Everything WebKit does happens in there, so a page that freezes or breaks
//! WebKit has only the box. `host.rs` is what runs inside, and `screen.rs` is
//! the only screen it knows. The box looks at its own walls and Buzz looks at
//! the limits, each time, before the page goes in. Whatever is missing, the page
//! doesn't run.

mod calls;
mod host;
pub mod inline;
mod pace;
mod pictures;
pub mod place;
mod screen;

use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use inline::Inline;

/// First argument that makes this executable the box.
const BOX: &str = "--mini-app-box";
/// Tells the box which folder an AppImage runs from.
const BUNDLE: &str = "APPDIR";
const BWRAP: &str = "/usr/bin/bwrap";
const START_WITHIN: Duration = Duration::from_secs(15);

/// What the box says, one line each.
const READY: &str = "ready";
const STOPPED: &str = "stopped";
const MEMORY: &str = "memory";
const CRASHED: &str = "crashed";
const NOT_INSIDE: &str = "This system allows no sandbox inside a sandbox";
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

/// At once. It bounds what they use together.
const MOST: usize = 3;
/// Megabytes that no app may count on, so that the computer stays usable.
const SPARE: u64 = 512;
/// Megabytes that an ordinary app takes. The few that take more, up to `LIMITS`,
/// live off `SPARE`. When that is used up, the kernel ends them before Buzz
/// (`first_to_go`), but systemd-oomd, where it runs, may end Buzz first.
const BOX_TAKES: u64 = 256;

struct Running {
    id: u32,
    inline: Arc<Inline>,
    /// Not there yet while its box starts.
    sandbox: Option<Arc<Sandbox>>,
}

static RUNNING: Mutex<Vec<Running>> = Mutex::new(Vec::new());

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

    /// Megabytes it holds, without what Linux can drop at any time.
    fn holds(&self) -> u64 {
        self.group()
            .and_then(|group| std::fs::read_to_string(group.join("memory.stat")).ok())
            .and_then(|found| number(&found, "anon "))
            .map_or(0, |bytes| bytes >> 20)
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

/// The number after `name` in one of the kernel's lists.
fn number(list: &str, name: &str) -> Option<u64> {
    let line = list.lines().find_map(|line| line.strip_prefix(name))?;
    line.trim().trim_end_matches(" kB").parse().ok()
}

/// Whether this computer has the memory for one more app once the apps in
/// `without` have ended.
pub fn room(without: &[u32]) -> bool {
    let Some(free) = std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|found| number(&found, "MemAvailable:"))
    else {
        return false;
    };
    let (mut stay, mut go) = (Vec::new(), 0);
    for running in lock(&RUNNING).iter() {
        let holds = running
            .sandbox
            .as_ref()
            .map_or(0, |sandbox| sandbox.holds());
        if without.contains(&running.id) {
            go += holds;
        } else {
            stay.push(holds);
        }
    }
    enough((free >> 10) + go, &stay)
}

/// What the new one takes has to be free, and for each that stays only what it
/// hasn't taken yet: `free` is already without the rest. In megabytes.
fn enough(free: u64, stay: &[u64]) -> bool {
    let grow = |holds: &u64| BOX_TAKES.saturating_sub(*holds);
    free >= SPARE + BOX_TAKES + stay.iter().map(grow).sum::<u64>()
}

/// Why a sealed page can't run here, found by starting a box with nothing in
/// it. Blocks: call it off the main thread.
pub fn available() -> Result<(), String> {
    let look = serde_json::json!([{}, false, 320, 160, 1]);
    start(None, look, |_| {}, |_| {})
}

/// An app that is about to run. `stop` works from the moment this is made.
struct App {
    id: u32,
    inline: Arc<Inline>,
}

fn app(size: inline::Size) -> Option<App> {
    static LAST: AtomicU32 = AtomicU32::new(0);
    let inline = Inline::new(size)?;
    let id = LAST.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
    Some(App { id, inline })
}

/// Runs `html` beside the others, if there aren't `MOST` yet. `context` is the
/// MCP Apps host context. `ended` runs once if this succeeds, however the app
/// ends.
fn run(
    app: App,
    html: &str,
    context: &serde_json::Value,
    dark: bool,
    tell: impl Fn(inline::Event) + Send + 'static,
    ended: impl Fn(&'static str) + Send + 'static,
) -> Result<(), String> {
    let id = app.id;
    add(&app)?;
    let [w, h, scale] = app.inline.size();
    let look = serde_json::json!([context, dark, w, h, scale]);
    start(Some((app, html)), look, tell, ended).inspect_err(|_| drop(take(id)))
}

fn add(app: &App) -> Result<(), String> {
    let mut running = lock(&RUNNING);
    if running.len() >= MOST {
        return Err("As many mini apps run as can".into());
    }
    running.push(Running {
        id: app.id,
        inline: app.inline.clone(),
        sandbox: None,
    });
    Ok(())
}

/// Lines for app `id` from the page that shows it. Never waits.
fn order(id: u32, lines: &[String]) {
    let running = lock(&RUNNING);
    if let Some(running) = running.iter().find(|running| running.id == id) {
        for line in lines {
            running.inline.order(line);
        }
    }
    share(&running);
}

/// With several apps in view, each gets about 15 pictures a second and at most
/// half a processor core, but for the one the reader is using. So does one out
/// of view, which may still be busy.
fn share(running: &[Running]) {
    let seen = running.iter().filter(|running| running.inline.seen());
    let crowded = seen.count() > 1;
    for running in running {
        running.inline.share(crowded);
    }
}

/// Ends app `id`, also while it is starting. Never waits.
fn stop(id: u32) {
    if let Some(running) = take(id) {
        running.inline.end();
        // Without one, `start` finds the app gone and ends the box it made.
        if let Some(sandbox) = running.sandbox {
            sandbox.kill();
        }
    }
}

fn stop_all() {
    let all: Vec<u32> = lock(&RUNNING).iter().map(|running| running.id).collect();
    for id in all {
        stop(id);
    }
}

fn take(id: u32) -> Option<Running> {
    let mut running = lock(&RUNNING);
    let at = running.iter().position(|running| running.id == id)?;
    let own = running.remove(at);
    share(&running);
    Some(own)
}

/// Whether app `id` is still wanted, now that it has a box.
fn boxed(id: u32, sandbox: &Arc<Sandbox>) -> bool {
    let mut running = lock(&RUNNING);
    let own = running.iter_mut().find(|running| running.id == id);
    own.map(|own| own.sandbox = Some(sandbox.clone())).is_some()
}

/// Runs a box on a thread of its own: the kernel ends the box with the thread
/// that started it, not only with Buzz.
fn start(
    app: Option<(App, &str)>,
    look: serde_json::Value,
    tell: impl Fn(inline::Event) + Send + 'static,
    ended: impl Fn(&'static str) + Send + 'static,
) -> Result<(), String> {
    let app = app.map(|(app, html)| (app, format!("{}\n", serde_json::json!(html))));
    let (answer, answered) = mpsc::channel();
    std::thread::spawn(move || {
        let id = app.as_ref().map_or(0, |(app, _)| app.id);
        // Its own, and gone when this returns.
        let launched = pictures::Frames::new(id)
            .map_err(|error| error.to_string())
            .and_then(|frames| Ok((launch(frames.fd())?, frames)));
        let ((sandbox, mut input, mut output), frames) = match launched {
            Ok(launched) => launched,
            Err(why) => return drop(answer.send(Err(why))),
        };
        if app.is_some() && !boxed(id, &sandbox) {
            sandbox.kill();
            let _ = lock(&sandbox.child).wait();
            return drop(answer.send(Err(STOPPED.into())));
        }
        let (started, starting) = mpsc::channel::<()>();
        let late = sandbox.clone();
        std::thread::spawn(move || {
            if starting.recv_timeout(START_WITHIN) == Err(RecvTimeoutError::Timeout) {
                late.kill();
            }
        });
        // A box that ended early can't be written to; the answer tells.
        let _ = input.write_all(format!("{look}\n").as_bytes());
        let mut line = String::new();
        let _ = output.by_ref().take(LONGEST_LINE).read_line(&mut line);
        let sealed = match line.trim_end() {
            READY if sandbox.limited() => Ok(()),
            READY => Err("The limits on it aren't in place".into()),
            why => Err(format!("The box didn't start: {why}")),
        };
        drop(started);
        let mut reason = CRASHED;
        let run = app.as_ref().filter(|_| sealed.is_ok());
        if let Some((_, html)) = run {
            let _ = input.write_all(html.as_bytes());
        }
        let _ = answer.send(sealed);
        if let Some((App { inline, .. }, _)) = run {
            let feed = inline.clone();
            std::thread::spawn(move || feed.feed(input));
            let last = inline.hear(&mut output, &tell);
            inline.end();
            if last == MEMORY || sandbox.ran_out_of_memory() {
                reason = MEMORY;
            }
        }
        sandbox.kill();
        // Gone already if `stop` ended this one.
        if take(id).is_none() {
            reason = STOPPED;
        }
        let _ = lock(&sandbox.child).wait();
        drop(frames);
        ended(reason);
    });
    answered
        .recv()
        .unwrap_or_else(|_| Err("Couldn't open the mini app".into()))
}

type Launched = (
    Arc<Sandbox>,
    std::process::ChildStdin,
    BufReader<std::process::ChildStdout>,
);

/// When the computer runs out of memory, the kernel ends this process and what
/// it starts before Buzz. systemd-oomd ignores this mark: it chooses by how much
/// memory is being reclaimed, or by swap used. Only system calls: it runs between
/// fork and exec.
fn first_to_go() -> std::io::Result<()> {
    let most = b"1000";
    unsafe {
        let file = libc::open(c"/proc/self/oom_score_adj".as_ptr(), libc::O_WRONLY);
        let wrote = libc::write(file, most.as_ptr().cast(), most.len());
        let failed = std::io::Error::last_os_error();
        libc::close(file);
        match wrote {
            4 => Ok(()),
            _ => Err(failed),
        }
    }
}

/// `frames` is the memory the box draws in, the one file it gets.
fn launch(frames: i32) -> Result<Launched, String> {
    if !pictures::installed() {
        return Err("No picture helper".into());
    }
    let failed = |error: std::io::Error| format!("Couldn't open the mini app: {error}");
    let unit = format!("buzz-mini-app-{}.scope", uuid::Uuid::new_v4().simple());
    let mut command = Command::new("/usr/bin/systemd-run");
    command
        .args(["--user", "--scope", "--quiet", "--collect", "--unit", &unit])
        .args(LIMITS.iter().flat_map(|(setting, ..)| ["-p", setting]))
        .arg("--")
        .arg(BWRAP)
        .args(walls(frames).map_err(failed)?)
        // An AppImage's settings would break the system's programs, and what
        // Buzz was started with is nobody's business. The box gets neither.
        .env_clear()
        // Where systemd is, whatever bus this desktop session is on.
        .envs(std::env::var_os("XDG_RUNTIME_DIR").map(|folder| ("XDG_RUNTIME_DIR", folder)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Only system calls: this runs between fork and exec.
    unsafe {
        command.pre_exec(move || {
            use libc::{c_long, c_uint, syscall};
            let done = |result: c_long| match result {
                -1 => Err(std::io::Error::last_os_error()),
                _ => Ok(()),
            };
            // Nothing Buzz has open goes along, whoever opened it and however,
            // but the memory to draw in.
            let close = libc::CLOSE_RANGE_CLOEXEC as c_uint;
            done(syscall(
                libc::SYS_close_range,
                3 as c_uint,
                c_uint::MAX,
                close,
            ))?;
            done(libc::fcntl(frames, libc::F_SETFD, 0).into())?;
            first_to_go()?;
            // An empty ring for the kernel's keys, instead of the reader's.
            let join = libc::KEYCTL_JOIN_SESSION_KEYRING as c_long;
            done(syscall(
                libc::SYS_keyctl,
                join,
                std::ptr::null::<libc::c_char>(),
            ))
        });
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
/// here isn't in it: no home folder, no `/run`, no socket, no device.
fn walls(frames: i32) -> std::io::Result<Vec<OsString>> {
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
        // Its own screen takes text from other layouts as an input method's.
        "--setenv GDK_BACKEND wayland --setenv GTK_IM_MODULE wayland --setenv GTK_THEME Adwaita --setenv NO_AT_BRIDGE 1",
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
    let frames = OsString::from(frames.to_string());
    add(&["--".as_ref(), program.as_ref(), BOX.as_ref(), &frames]);
    Ok(walls)
}

/// Doesn't return if this process was started as the box.
pub fn run_if_asked() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|argument| argument == BOX)
    {
        let frames = std::env::args()
            .nth(2)
            .and_then(|frames| frames.parse().ok());
        host::run(frames.unwrap_or(-1))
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

    #[test]
    fn three_run_and_each_is_reached_and_ended_alone() {
        let new = || {
            app(inline::Size {
                w: 640,
                h: 480,
                scale: 1,
            })
            .unwrap()
        };
        let apps = [new(), new(), new(), new()];
        for app in &apps[..3] {
            add(app).unwrap();
        }
        assert!(add(&apps[3]).is_err());
        order(apps[0].id, &["key 30 1 0".into()]);
        let keys = |app: &App| {
            let waiting = app.inline.waiting();
            waiting
                .iter()
                .filter(|line| line.starts_with("key"))
                .count()
        };
        let waiting = || apps.each_ref().map(keys);
        assert_eq!(waiting(), [1, 0, 0, 0]);
        stop(apps[0].id);
        assert!(take(apps[0].id).is_none());
        // Its place is free, and nothing meant for it goes to the next one.
        add(&apps[3]).unwrap();
        order(apps[0].id, &["key 30 1 0".into()]);
        assert_eq!(waiting(), [1, 0, 0, 0]);
        order(apps[3].id, &["key 30 1 0".into()]);
        assert_eq!(waiting(), [1, 0, 0, 1]);
        for app in &apps[1..] {
            assert!(take(app.id).is_some());
        }
    }

    #[test]
    fn apps_in_view_together_are_slowed_but_for_the_one_in_use() {
        let size = inline::Size {
            w: 640,
            h: 480,
            scale: 1,
        };
        let mut running: Vec<Running> = (0..3)
            .map(|id| Running {
                id,
                inline: Inline::new(size).unwrap(),
                sandbox: None,
            })
            .collect();
        // What each was told last.
        let slow = |running: &[Running]| {
            share(running);
            let told = |running: &Running| {
                let waiting = running.inline.waiting();
                waiting.iter().rfind(|line| line.starts_with("slow")) == Some(&"slow 1\n".into())
            };
            running.iter().map(told).collect::<Vec<_>>()
        };
        running[0].inline.order("show");
        // Those out of view may be busy too.
        assert_eq!(slow(&running), [false, true, true]);
        running[1].inline.order("show");
        assert_eq!(slow(&running), [true; 3]);
        running[2].inline.order("show");
        assert_eq!(slow(&running), [true; 3]);
        for (on, off) in [
            ("move 1 1", "out"),
            ("focus", "blur"),
            ("key 30 1 0", "blur"),
        ] {
            running[1].inline.order(on);
            assert_eq!(slow(&running), [true, false, true], "{on}");
            running[1].inline.order(off);
            assert_eq!(slow(&running), [true; 3], "{off}");
        }
        // Scrolled away with the pointer on it, and back.
        running[1].inline.order("move 1 1");
        running[1].inline.order("hide");
        assert_eq!(slow(&running), [true; 3]);
        running[1].inline.order("show");
        assert_eq!(slow(&running), [true; 3]);
        // One left in view, by scrolling and by an end.
        running[1].inline.order("hide");
        running.remove(0);
        assert_eq!(slow(&running), [true, false]);
        // Said once, not with every line.
        let said = running[0].inline.waiting().len();
        share(&running);
        assert_eq!(running[0].inline.waiting().len(), said);
    }

    #[test]
    fn a_box_goes_before_buzz_when_memory_runs_out() {
        let mut command = Command::new("cat");
        command.arg("/proc/self/oom_score_adj");
        unsafe { command.pre_exec(first_to_go) };
        assert_eq!(command.output().unwrap().stdout, b"1000\n");
    }

    #[test]
    fn another_app_needs_what_those_beside_it_may_still_take() {
        assert!(enough(768, &[]) && !enough(767, &[]));
        assert!(enough(924, &[100]) && !enough(923, &[100]));
        assert!(enough(1080, &[100, 100]) && !enough(1079, &[100, 100]));
        assert!(enough(768, &[800]));
        // Three start one after another with 1.5 GB free at first, whether each
        // has taken little or as much as any that was measured.
        for holds in [60, 120, 230] {
            for running in 0..3 {
                let free = 1500 - holds * running as u64;
                assert!(enough(free, &vec![holds; running]), "{holds} {running}");
            }
        }
    }
}
