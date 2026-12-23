//! Slows the page down while other apps are in view too (`share` in `linux.rs`).
//!
//! The page's process is stopped after each picture until the next one is due.
//! That holds for all a page can do, animation or endless script, and nothing in
//! the page can undo it. It loses nothing either: it goes on where it was.

use std::sync::{Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

use super::lock;

/// From one picture to the next: 15 a second.
const STEP: Duration = Duration::from_millis(66);

struct State {
    slow: bool,
    drew: bool,
}

pub struct Pace {
    state: Mutex<State>,
    changed: Condvar,
}

impl Pace {
    pub const fn new() -> Self {
        Self {
            state: Mutex::new(State {
                slow: false,
                drew: false,
            }),
            changed: Condvar::new(),
        }
    }

    pub fn slow(&self, slow: bool) {
        lock(&self.state).slow = slow;
        self.changed.notify_all();
    }

    pub fn drew(&self) {
        lock(&self.state).drew = true;
        self.changed.notify_all();
    }

    /// Until `done`, or for `most` if there is one.
    fn wait(&self, most: Duration, done: impl Fn(&State) -> bool) {
        let state = lock(&self.state);
        drop(
            self.changed
                .wait_timeout_while(state, most, |state| !done(state))
                .unwrap_or_else(PoisonError::into_inner),
        );
    }

    /// For good, on a thread of its own. `run(false)` stops the page's process
    /// and `run(true)` lets it go on.
    pub fn keep(&self, run: impl Fn(bool)) -> ! {
        loop {
            self.turn(&run);
        }
    }

    /// One picture, or what a page does that draws none. It rests as long as it
    /// ran, so it never has more than half of the time.
    fn turn(&self, run: &impl Fn(bool)) {
        self.wait(Duration::MAX, |state| state.slow);
        lock(&self.state).drew = false;
        let began = Instant::now();
        self.wait(STEP, |state| state.drew || !state.slow);
        let ran = began.elapsed();
        run(false);
        self.wait(ran.max(STEP.saturating_sub(ran)), |state| !state.slow);
        run(true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::Relaxed};

    /// A page that draws when it has run for `each`, and never without it. For a
    /// second: its pictures, and how long it ran.
    fn a_second(each: Option<Duration>, slow: bool) -> (u32, Duration) {
        let runs: &AtomicBool = Box::leak(Box::new(AtomicBool::new(true)));
        let pace: &Pace = Box::leak(Box::new(Pace::new()));
        std::thread::spawn(|| pace.keep(|run| runs.store(run, Relaxed)));
        pace.slow(slow);
        let (began, mut before) = (Instant::now(), Instant::now());
        let (mut pictures, mut ran, mut since) = (0, Duration::ZERO, Duration::ZERO);
        while began.elapsed() < Duration::from_secs(1) {
            std::thread::sleep(Duration::from_millis(1));
            let now = Instant::now();
            if runs.load(Relaxed) {
                ran += now - before;
                since += now - before;
            }
            before = now;
            if each.is_some_and(|each| since >= each) {
                since = Duration::ZERO;
                pictures += 1;
                pace.drew();
            }
        }
        pace.slow(false);
        (pictures, ran)
    }

    #[test]
    fn a_slow_page_draws_15_a_second_and_never_runs_more_than_half_the_time() {
        let tick = Duration::from_millis(5);
        // Wide, for a busy machine.
        assert!(a_second(Some(tick), false).0 > 60);
        let (pictures, ran) = a_second(Some(tick), true);
        assert!((5..=16).contains(&pictures), "{pictures}");
        assert!(ran < Duration::from_millis(300), "{ran:?}");
        // One that only computes.
        let (_, ran) = a_second(None, true);
        assert!(ran < Duration::from_millis(700), "{ran:?}");
    }

    #[test]
    fn lifting_the_limit_wakes_a_page_that_rests() {
        let pace: &Pace = Box::leak(Box::new(Pace::new()));
        let stops: &AtomicU32 = Box::leak(Box::default());
        let (stopped, waits) = std::sync::mpsc::channel();
        let (woke, wakes) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            pace.keep(|run| {
                if run {
                    let _ = woke.send(Instant::now());
                } else {
                    stops.fetch_add(1, Relaxed);
                    let _ = stopped.send(());
                }
            })
        });
        pace.slow(true);
        waits.recv().unwrap();
        let lifted = Instant::now();
        pace.slow(false);
        assert!(wakes.recv().unwrap() - lifted < STEP * 3 / 4);
        std::thread::sleep(STEP * 3);
        assert_eq!(stops.load(Relaxed), 1);
    }
}
