//! Buzz's side of an app that is shown inside its message.
//!
//! The box draws in memory that Buzz made (`screen.rs`), Buzz's page copies what
//! changed into a canvas and asks for the next picture, and what the reader does
//! goes back as short lines. All the box sends is treated as hostile: sizes are
//! checked here, a picture nobody asked for ends the box, and anything else only
//! comes as fast as this reads it.

use std::collections::VecDeque;
use std::io::{BufRead, Read, Write};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use super::{
    lock,
    pictures::{fits, SIDE},
};

/// What one copy may bring out, the same as a whole mini app may take.
pub const COPY_AT_MOST: usize = 64 * 1024;
/// The one kind of clipboard content that goes in or out.
pub const TEXT: &str = "text/plain;charset=utf-8";
/// Lines waiting for a box that doesn't read. More are dropped.
const WAITING: usize = 256;
/// Lines a second. An honest box sends one a picture and a few more.
const LINES: f64 = 200.0;

/// A place in message layout for an app: CSS pixels, and device pixels in each.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct Size {
    pub w: i32,
    pub h: i32,
    pub scale: i32,
}
impl Size {
    fn sane(self) -> bool {
        (1..=3).contains(&self.scale)
            && (40..=SIDE).contains(&self.w)
            && (40..=SIDE).contains(&self.h)
            && fits(self.w * self.scale, self.h * self.scale)
    }
}

/// Checked, so Buzz's page may use it as it is.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Event {
    /// The picture's size, then the part that changed, in device pixels.
    Frame {
        w: i32,
        h: i32,
        x: i32,
        y: i32,
        dw: i32,
        dh: i32,
    },
    /// A `wp_cursor_shape_device_v1` shape.
    Cursor {
        shape: u32,
    },
    Height {
        height: i32,
    },
    /// Whether what's under the pointer can scroll up, down, left, right.
    Reach {
        sides: u32,
    },
    /// Tab went past the last field, or back past the first.
    Out {
        forward: bool,
    },
    /// Where text is being typed, for an input method's window.
    Caret {
        x: i32,
        y: i32,
        h: i32,
    },
    Copied {
        text: String,
    },
    Stuck {
        stuck: bool,
    },
    // The rest is Buzz's own.
    /// The app's id, before its box is there.
    Made {
        id: u32,
    },
    /// The app is shown in Buzz's other window now.
    Away,
    /// It is shown here, with the size of the picture in memory, the height the
    /// page asked for last and the ways it can scroll, which it says on a change.
    Here {
        w: i32,
        h: i32,
        height: i32,
        sides: u32,
    },
    Look {
        dark: bool,
    },
    /// `stopped`, `memory` or `crashed`.
    Ended {
        why: &'static str,
    },
}

#[derive(Default)]
struct State {
    waiting: VecDeque<String>,
    ended: bool,
    /// A picture has been asked for and hasn't come.
    due: bool,
    copy: Option<Instant>,
    /// The reader sees it, has the pointer on it, has the keyboard in it.
    seen: bool,
    pointer: bool,
    keys: bool,
    /// What the box was told last (`pace.rs`).
    slow: bool,
}

/// An app in a message, as Buzz's page drives it.
pub struct Inline {
    state: Mutex<State>,
    more: Condvar,
    size: Size,
}

impl Inline {
    pub fn new(size: Size) -> Option<Arc<Self>> {
        size.sane().then(|| {
            Arc::new(Self {
                state: Mutex::default(),
                more: Condvar::new(),
                size,
            })
        })
    }

    /// For the box: width, height and scale.
    pub fn size(&self) -> [i32; 3] {
        [self.size.w, self.size.h, self.size.scale]
    }

    /// One line from Buzz's page. Never waits, whatever the box does.
    pub fn order(&self, line: &str) {
        let word = line.split(' ').next().unwrap_or("");
        if line.contains('\n') || line.len() > COPY_AT_MOST * 2 {
            return;
        }
        if word == "size" {
            let parts: Vec<i32> = line
                .split(' ')
                .skip(1)
                .filter_map(|part| part.parse().ok())
                .collect();
            if !matches!(parts[..], [w, h, scale] if (Size { w, h, scale }).sane()) {
                return;
            }
        }
        let mut state = lock(&self.state);
        match word {
            // The page an app has just moved to asks while the picture that the
            // page before asked for is on its way. It gets that one.
            "go" if std::mem::replace(&mut state.due, true) => return,
            "copy" => state.copy = Some(Instant::now()),
            // Another view may have taken over, and says anew what it has.
            "show" | "hide" => {
                (state.seen, state.pointer, state.keys) = (word == "show", false, false);
            }
            "move" | "button" => state.pointer = true,
            "out" => state.pointer = false,
            "focus" | "key" | "text" | "paste" => state.keys = true,
            "blur" => state.keys = false,
            _ => {}
        }
        // Only the last of several moves in a row matters.
        if word == "move"
            && state
                .waiting
                .back()
                .is_some_and(|last| last.starts_with("move "))
        {
            state.waiting.pop_back();
        }
        if state.waiting.len() < WAITING || word == "go" {
            state.waiting.push_back(format!("{line}\n"));
        }
        self.more.notify_one();
    }

    pub fn seen(&self) -> bool {
        lock(&self.state).seen
    }

    /// Tells the box whether it shares the processor, as every app out of view
    /// does. Not the one the reader is using.
    pub fn share(&self, crowded: bool) {
        let mut state = lock(&self.state);
        let slow = !state.seen || (crowded && !state.pointer && !state.keys);
        if std::mem::replace(&mut state.slow, slow) != slow {
            state
                .waiting
                .push_back(format!("slow {}\n", u8::from(slow)));
            self.more.notify_one();
        }
    }

    /// Writes what is waiting. On its own thread, which a stuck box may block.
    pub fn feed(&self, mut input: impl Write) {
        loop {
            let mut state = lock(&self.state);
            while state.waiting.is_empty() && !state.ended {
                state = self
                    .more
                    .wait(state)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            if state.ended {
                return;
            }
            let lines: String = state.waiting.drain(..).collect();
            drop(state);
            if input.write_all(lines.as_bytes()).is_err() {
                return;
            }
        }
    }

    #[cfg(test)]
    pub fn waiting(&self) -> Vec<String> {
        lock(&self.state).waiting.iter().cloned().collect()
    }

    /// Also what Stop calls first, so that nothing more is heard of the app.
    pub fn end(&self) {
        lock(&self.state).ended = true;
        self.more.notify_one();
    }

    /// Reads the box until it says something that isn't in this protocol, which
    /// is why it ended or a reason to end it.
    pub fn hear(&self, output: &mut impl BufRead, tell: &impl Fn(Event)) -> String {
        let mut allowed = LINES;
        let mut before = Instant::now();
        loop {
            let mut line = String::new();
            if output
                .by_ref()
                .take(super::LONGEST_LINE)
                .read_line(&mut line)
                .is_err()
            {
                return String::new();
            }
            if lock(&self.state).ended {
                return String::new();
            }
            let line = line.trim_end();
            let Some(event) = self.check(line, output) else {
                return line.to_owned();
            };
            // The box waits in its pipe while this sleeps.
            allowed = (allowed + before.elapsed().as_secs_f64() * LINES).min(LINES);
            before = Instant::now();
            allowed -= 1.0;
            if allowed < 0.0 {
                std::thread::sleep(Duration::from_millis(10));
            }
            if let Some(event) = event {
                tell(event);
            }
        }
    }

    /// Nothing for a line that ends the box, `Some(None)` for one to ignore.
    fn check(&self, line: &str, output: &mut impl BufRead) -> Option<Option<Event>> {
        let (word, rest) = line.split_once(' ')?;
        let numbers = rest
            .split(' ')
            .map(|part| part.parse::<i32>().ok())
            .collect::<Option<Vec<_>>>()?;
        Some(Some(match (word, numbers.as_slice()) {
            ("frame", &[w, h, x, y, dw, dh]) => {
                let inside = |at: i32, size: i32, all: i32| at >= 0 && size > 0 && at <= all - size;
                let good = fits(w, h) && inside(x, dw, w) && inside(y, dh, h);
                if !good || !std::mem::take(&mut lock(&self.state).due) {
                    return None;
                }
                Event::Frame { w, h, x, y, dw, dh }
            }
            ("cursor", &[shape @ 1..=40]) => Event::Cursor {
                shape: shape as u32,
            },
            ("height", &[height]) => Event::Height {
                height: height.clamp(40, SIDE),
            },
            ("reach", &[sides @ 0..=15]) => Event::Reach {
                sides: sides as u32,
            },
            ("past", &[forward @ 0..=1]) => Event::Out {
                forward: forward == 1,
            },
            ("caret", &[x, y, _, h]) => Event::Caret {
                x: x.clamp(0, SIDE),
                y: y.clamp(0, SIDE),
                h: h.clamp(0, 100),
            },
            ("stuck", &[stuck @ 0..=1]) => Event::Stuck { stuck: stuck == 1 },
            ("copied", &[length]) => {
                // The reader's clipboard changes only when the reader copies.
                let asked = lock(&self.state).copy.take();
                asked.filter(|at| at.elapsed() < Duration::from_secs(2))?;
                let length = usize::try_from(length)
                    .ok()
                    .filter(|length| *length <= COPY_AT_MOST)?;
                let mut bytes = vec![0; length];
                output.read_exact(&mut bytes).ok()?;
                Event::Copied {
                    text: String::from_utf8(bytes).ok()?,
                }
            }
            _ => return None,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hears(inline: &Inline, said: &[u8]) -> (String, Vec<Event>) {
        let events = std::cell::RefCell::new(Vec::new());
        let last = inline.hear(&mut &said[..], &|event| events.borrow_mut().push(event));
        (last, events.into_inner())
    }

    #[test]
    fn takes_only_the_pictures_it_asked_for_and_only_inside_the_memory() {
        let inline = Inline::new(Size {
            w: 640,
            h: 480,
            scale: 2,
        })
        .unwrap();
        let good = b"frame 1280 960 0 0 1280 960\n";
        assert!(hears(&inline, good).1.is_empty());
        inline.order("go");
        // One, and the second ends it.
        let (last, events) = hears(&inline, &good.repeat(2));
        assert_eq!((events.len(), last.starts_with("frame")), (1, true));
        for bad in [
            "frame 3201 10 0 0 10 10",
            "frame 3200 2001 0 0 10 10",
            "frame 100 100 90 0 11 10",
            "frame 100 100 -1 0 10 10",
            "frame 100 100 2147483647 0 2147483647 10",
            "frame 100 100 0 0 0 0",
            "frame 100 100 0 0 10",
            "frame 99999999999 100 0 0 10 10",
        ] {
            inline.order("go");
            assert!(
                hears(&inline, format!("{bad}\n").as_bytes()).1.is_empty(),
                "{bad}"
            );
        }
    }

    #[test]
    fn two_pages_asking_at_once_get_one_picture() {
        let inline = Inline::new(Size {
            w: 640,
            h: 480,
            scale: 1,
        })
        .unwrap();
        let picture = b"frame 640 480 0 0 640 480\n";
        for _ in 0..2 {
            inline.order("go");
            inline.order("go");
            assert_eq!(lock(&inline.state).waiting.drain(..).count(), 1);
            assert_eq!(hears(&inline, picture).1.len(), 1);
        }
    }

    #[test]
    fn takes_a_copy_only_after_the_reader_copies() {
        let inline = Inline::new(Size {
            w: 640,
            h: 480,
            scale: 1,
        })
        .unwrap();
        assert!(hears(&inline, b"copied 2\nhi").1.is_empty());
        inline.order("copy");
        let (_, events) = hears(&inline, b"copied 2\nhicopied 2\nno");
        assert_eq!(events, [Event::Copied { text: "hi".into() }]);
        inline.order("copy");
        assert!(hears(&inline, b"copied 70000\n").1.is_empty());
    }

    #[test]
    fn anything_outside_the_protocol_ends_the_box_and_the_rest_is_bounded() {
        let size = Size {
            w: 640,
            h: 480,
            scale: 1,
        };
        let inline = Inline::new(size).unwrap();
        for bad in [
            "",
            "ended",
            "away 1",
            "look 1",
            "height x",
            "height 10 10",
            "cursor 41",
            "reach 16",
            "past 2",
            "stuck -1",
            "copied -1",
        ] {
            let (last, events) = hears(&inline, format!("{bad}\nheight 300\n").as_bytes());
            assert_eq!((last.as_str(), events.len()), (bad, 0));
        }
        let (_, events) = hears(&inline, b"height 2147483647\ncaret -5 99999 0 -1\n");
        assert_eq!(
            events,
            [
                Event::Height { height: SIDE },
                Event::Caret {
                    x: 0,
                    y: SIDE,
                    h: 0
                }
            ]
        );
        // Endless lines are cut, not kept.
        let endless = vec![b'x'; 1 << 20];
        assert!(hears(&inline, &endless).0.len() as u64 <= super::super::LONGEST_LINE);
    }

    #[test]
    fn a_size_the_memory_has_no_room_for_never_reaches_the_box() {
        for (w, h, scale) in [
            (39, 480, 1),
            (1601, 480, 2),
            (1600, 1001, 2),
            (640, 3201, 1),
            (640, 480, 0),
        ] {
            assert!(Inline::new(Size { w, h, scale }).is_none());
        }
        let inline = Inline::new(Size {
            w: 640,
            h: 480,
            scale: 1,
        })
        .unwrap();
        for bad in [
            "size 3201 10 1",
            "size 640 480",
            "size 1601 480 2",
            "size 1600 1001 2",
            "go\ngo",
        ] {
            inline.order(bad);
        }
        assert!(lock(&inline.state).waiting.is_empty());
        inline.order("size 1600 1000 2");
        assert_eq!(lock(&inline.state).waiting.len(), 1);
    }

    #[test]
    fn a_box_that_reads_nothing_costs_a_bounded_queue() {
        let inline = Inline::new(Size {
            w: 640,
            h: 480,
            scale: 1,
        })
        .unwrap();
        for at in 0..10_000 {
            inline.order(&format!("move {at} 0"));
            inline.order("key 30 1 0");
        }
        assert!(lock(&inline.state).waiting.len() <= WAITING);
    }
}
