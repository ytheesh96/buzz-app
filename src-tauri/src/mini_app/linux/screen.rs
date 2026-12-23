//! The box's own screen, for an app that is shown inside its message.
//!
//! A Wayland desktop with one window and nothing around it, on a thread of the
//! box. GTK and WebKit draw into it as into any other, and it passes the picture
//! on in memory that Buzz shares with the box. So the box needs no connection to
//! the reader's desktop at all, and it runs where that is X11.
//!
//! It draws a picture only when Buzz asks for one (`go`), and GTK draws the next
//! only when this one has gone. A reader who scrolls away costs nothing.
//!
//! Nothing here is trusted by Buzz: `inline.rs` checks all it says.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use wayland_protocols::wp::cursor_shape::v1::server::{
    wp_cursor_shape_device_v1::{self as shape, WpCursorShapeDeviceV1},
    wp_cursor_shape_manager_v1::{self as shapes, WpCursorShapeManagerV1},
};
use wayland_protocols::wp::text_input::zv3::server::{
    zwp_text_input_manager_v3::{self as inputs, ZwpTextInputManagerV3},
    zwp_text_input_v3::{self as input, ZwpTextInputV3},
};
use wayland_protocols::xdg::shell::server::{
    xdg_popup::XdgPopup,
    xdg_positioner::XdgPositioner,
    xdg_surface::{self, XdgSurface},
    xdg_toplevel::{self, XdgToplevel},
    xdg_wm_base::{self, XdgWmBase},
};
use wayland_server::protocol::{
    wl_buffer::{self, WlBuffer},
    wl_callback::WlCallback,
    wl_compositor::{self, WlCompositor},
    wl_data_device::{self, WlDataDevice},
    wl_data_device_manager::{self, WlDataDeviceManager},
    wl_data_offer::{self, WlDataOffer},
    wl_data_source::WlDataSource,
    wl_keyboard::{self, WlKeyboard},
    wl_output::{self, WlOutput},
    wl_pointer::{self, WlPointer},
    wl_region::{self, WlRegion},
    wl_seat::{self, WlSeat},
    wl_shm::{self, WlShm},
    wl_shm_pool::{self, WlShmPool},
    wl_subcompositor::{self, WlSubcompositor},
    wl_subsurface::{self, WlSubsurface},
    wl_surface::{self, WlSurface},
};
use wayland_server::{
    backend::{ClientData, ClientId, DisconnectReason, ObjectId},
    Client, DataInit, Dispatch, Display, DisplayHandle, GlobalDispatch, New, Resource, WEnum,
};

use super::inline::{COPY_AT_MOST, TEXT};
use super::pace::Pace;
use super::pictures::SIDE;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Rect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

impl Rect {
    fn and(self, other: Self) -> Self {
        let (x, y) = (self.x.max(other.x), self.y.max(other.y));
        let right = self.x.saturating_add(self.w);
        let bottom = self.y.saturating_add(self.h);
        let w = right.min(other.x.saturating_add(other.w)) - x;
        let h = bottom.min(other.y.saturating_add(other.h)) - y;
        Self {
            x,
            y,
            w: w.max(0),
            h: h.max(0),
        }
    }
    fn with(self, other: Self) -> Self {
        if self.empty() {
            return other;
        }
        if other.empty() {
            return self;
        }
        let (x, y) = (self.x.min(other.x), self.y.min(other.y));
        Self {
            x,
            y,
            w: (self.x + self.w).max(other.x + other.w) - x,
            h: (self.y + self.h).max(other.y + other.h) - y,
        }
    }
    fn empty(self) -> bool {
        self.w <= 0 || self.h <= 0
    }
    fn has(self, x: f64, y: f64) -> bool {
        x >= f64::from(self.x)
            && y >= f64::from(self.y)
            && x < f64::from(self.x + self.w)
            && y < f64::from(self.y + self.h)
    }
}

/// Whether Buzz takes a picture of this size. It ends a box that sends another.
fn fits(w: i32, h: i32, room: usize) -> bool {
    w <= SIDE && h <= SIDE && w as usize * h as usize * 4 <= room
}

/// Memory mapped for as long as something uses it.
struct Mapped {
    at: *mut u8,
    size: usize,
}
unsafe impl Send for Mapped {}
unsafe impl Sync for Mapped {}
impl Mapped {
    fn new(fd: &impl AsRawFd, size: usize, write: bool) -> Option<Self> {
        let how = libc::PROT_READ | if write { libc::PROT_WRITE } else { 0 };
        let at = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                size,
                how,
                libc::MAP_SHARED,
                fd.as_raw_fd(),
                0,
            )
        };
        (at != libc::MAP_FAILED).then_some(Self {
            at: at.cast(),
            size,
        })
    }
}
impl Drop for Mapped {
    fn drop(&mut self) {
        unsafe { libc::munmap(self.at.cast(), self.size) };
    }
}

struct Pool {
    fd: OwnedFd,
    mapped: Mutex<Arc<Mapped>>,
}

struct Pixels {
    memory: Arc<Mapped>,
    offset: usize,
    w: i32,
    h: i32,
    stride: usize,
}
impl Pixels {
    /// Whether the page has drawn all of it. GTK shows a new size before the
    /// page has, and what the page still owes is clear, which would be black.
    /// A page itself is never clear: its background is solid.
    fn painted(&self) -> bool {
        (0..self.h as usize).all(|y| {
            // `CreateBuffer` checked that the rows are inside the memory.
            let row = unsafe {
                let start = self.memory.at.add(self.offset + y * self.stride);
                std::slice::from_raw_parts(start.cast::<u32>(), self.w as usize)
            };
            row.iter().all(|pixel| pixel >> 24 != 0)
        })
    }
}

/// So long Buzz keeps the picture from before while the page draws a new size.
/// A page that is stuck shows as it is after that.
const PAINTS_WITHIN: Duration = Duration::from_secs(1);

#[derive(Default)]
struct Surface {
    // Asked for, until the next commit.
    attach: Option<Option<WlBuffer>>,
    damage: Rect,
    next_scale: Option<i32>,
    callbacks: Vec<WlCallback>,
    // As it is.
    buffer: Option<WlBuffer>,
    scale: i32,
    /// Where its pointer events are wanted; everywhere without one.
    region: Option<Vec<Rect>>,
    parent: Option<WlSurface>,
    place: (i32, i32),
}

/// What Buzz says after the page, one line each; see `inline.rs`.
pub enum Order {
    Line(String),
    Ended,
}

struct Screen {
    frames: Mapped,
    w: i32,
    h: i32,
    scale: i32,
    handle: DisplayHandle,
    started: Instant,
    serial: u32,
    surfaces: HashMap<ObjectId, Surface>,
    /// Subsurfaces in the order they stack.
    above: Vec<WlSurface>,
    window: Option<(WlSurface, XdgSurface, XdgToplevel)>,
    dirty: Rect,
    /// Buzz wants a picture.
    wanted: bool,
    /// The app may already be drawing the one after the picture in `dirty`.
    ahead: bool,
    /// Out of view. GTK then draws the window without the page, and Buzz keeps
    /// the picture from before.
    hidden: bool,
    /// In view again, and the page is about to draw.
    returns: bool,
    /// The size of the picture that Buzz has.
    shown: (i32, i32),
    /// Since when the window has a size that the page may not have drawn yet.
    resized: Option<Instant>,
    pointers: Vec<WlPointer>,
    over: Option<WlSurface>,
    held: u32,
    at: (f64, f64),
    keyboards: Vec<WlKeyboard>,
    outputs: Vec<WlOutput>,
    keymap: (OwnedFd, u32),
    focused: bool,
    data: Vec<WlDataDevice>,
    copying: Option<Instant>,
    inputs: Vec<(ZwpTextInputV3, u32)>,
    caret: Rect,
    /// Lines the box's window handles itself.
    window_orders: Box<dyn Fn(String) + Send>,
}

type Regions = Mutex<Vec<Rect>>;

/// How fast the page may go.
pub static PACE: Pace = Pace::new();

/// Starts the screen and points GTK at it. Before GTK starts.
pub fn start(
    frames: i32,
    size: (i32, i32, i32),
    orders: mpsc::Receiver<Order>,
    wake: UnixStream,
    window_orders: impl Fn(String) + Send + 'static,
) -> Result<(), String> {
    let failed = |error: &dyn std::fmt::Display| format!("No screen: {error}");
    let frames = unsafe { OwnedFd::from_raw_fd(frames) };
    let frames = Mapped::new(&frames, super::pictures::ROOM, true).ok_or("No memory to draw in")?;
    let keymap = keymap().ok_or("No keyboard layout")?;
    let mut display = Display::<Screen>::new().map_err(|error| failed(&error))?;
    let handle = display.handle();
    handle.create_global::<Screen, WlCompositor, _>(4, ());
    handle.create_global::<Screen, WlSubcompositor, _>(1, ());
    handle.create_global::<Screen, WlShm, _>(1, ());
    handle.create_global::<Screen, XdgWmBase, _>(1, ());
    handle.create_global::<Screen, WlSeat, _>(5, ());
    handle.create_global::<Screen, WlOutput, _>(2, ());
    handle.create_global::<Screen, WlDataDeviceManager, _>(3, ());
    handle.create_global::<Screen, WpCursorShapeManagerV1, _>(1, ());
    handle.create_global::<Screen, ZwpTextInputManagerV3, _>(1, ());
    let (ours, theirs) = UnixStream::pair().map_err(|error| failed(&error))?;
    let theirs: OwnedFd = theirs.into();
    unsafe { libc::fcntl(theirs.as_raw_fd(), libc::F_SETFD, 0) };
    std::env::set_var("WAYLAND_SOCKET", theirs.as_raw_fd().to_string());
    std::mem::forget(theirs);
    let mut handle = display.handle();
    handle
        .insert_client(ours, Arc::new(NoData))
        .map_err(|error| failed(&error))?;
    let mut screen = Screen {
        frames,
        w: size.0,
        h: size.1,
        scale: size.2,
        handle: display.handle(),
        started: Instant::now(),
        serial: 0,
        surfaces: HashMap::new(),
        above: Vec::new(),
        window: None,
        dirty: Rect::default(),
        wanted: false,
        ahead: false,
        hidden: false,
        returns: false,
        shown: (0, 0),
        resized: None,
        pointers: Vec::new(),
        over: None,
        held: 0,
        at: (0.0, 0.0),
        keyboards: Vec::new(),
        outputs: Vec::new(),
        keymap,
        focused: false,
        data: Vec::new(),
        copying: None,
        inputs: Vec::new(),
        caret: Rect::default(),
        window_orders: Box::new(window_orders),
    };
    let thread = std::thread::Builder::new().name("screen".into());
    let run = move || {
        let _ = wake.set_nonblocking(true);
        let mut wake = wake;
        loop {
            let _ = display.flush_clients();
            let polled = display.as_fd().as_raw_fd();
            let mut wait = [polled, wake.as_raw_fd()].map(|fd| libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            });
            // A stuck page says nothing more, and is shown all the same.
            let late = screen.wanted && !screen.hidden && screen.resized.is_some();
            unsafe { libc::poll(wait.as_mut_ptr(), 2, if late { 50 } else { -1 }) };
            let _ = wake.read(&mut [0; 256]);
            while let Ok(order) = orders.try_recv() {
                match order {
                    Order::Line(line) => screen.obey(&line),
                    Order::Ended => std::process::exit(1),
                }
            }
            if display.dispatch_clients(&mut screen).is_err() {
                std::process::exit(1);
            }
            screen.draw();
        }
    };
    thread.spawn(run).map(drop).map_err(|error| failed(&error))
}

/// The keyboard is always this one. Buzz sends what other layouts type as text.
fn keymap() -> Option<(OwnedFd, u32)> {
    #[link(name = "xkbcommon")]
    extern "C" {
        fn xkb_context_new(flags: i32) -> *mut libc::c_void;
        fn xkb_keymap_new_from_names(
            context: *mut libc::c_void,
            names: *const *const libc::c_char,
            flags: i32,
        ) -> *mut libc::c_void;
        fn xkb_keymap_get_as_string(keymap: *mut libc::c_void, format: i32) -> *mut libc::c_char;
    }
    let names = [
        c"evdev".as_ptr(),
        c"pc105".as_ptr(),
        c"us".as_ptr(),
        c"".as_ptr(),
        c"".as_ptr(),
    ];
    let text = unsafe {
        let context = xkb_context_new(0);
        if context.is_null() {
            return None;
        }
        let keymap = xkb_keymap_new_from_names(context, names.as_ptr(), 0);
        if keymap.is_null() {
            return None;
        }
        std::ffi::CStr::from_ptr(xkb_keymap_get_as_string(keymap, 1)).to_bytes_with_nul()
    };
    let fd = unsafe { libc::memfd_create(c"keymap".as_ptr(), libc::MFD_CLOEXEC) };
    if fd < 0 {
        return None;
    }
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
    file.write_all(text).ok()?;
    Some((file.into(), text.len() as u32))
}

impl Screen {
    fn now(&self) -> u32 {
        self.started.elapsed().as_millis() as u32
    }
    fn next(&mut self) -> u32 {
        self.serial = self.serial.wrapping_add(1);
        self.serial
    }

    fn obey(&mut self, line: &str) {
        let (word, rest) = line.split_once(' ').unwrap_or((line, ""));
        let numbers: Vec<f64> = rest
            .split(' ')
            .filter_map(|part| part.parse().ok())
            .collect();
        match (word, numbers.as_slice()) {
            ("go", _) => self.wanted = true,
            ("size", &[w, h, scale]) => {
                let before = self.scale;
                (self.w, self.h, self.scale) = (w as i32, h as i32, scale as i32);
                if before != self.scale {
                    for output in &self.outputs {
                        self.describe(output);
                    }
                }
                self.configure();
            }
            ("move", &[x, y]) => self.point(x, y),
            ("out", _) => self.point_away(),
            ("button", &[button, down]) => self.press(button as u32, down != 0.0),
            ("wheel", &[x, y]) => self.wheel(x, y),
            ("key", &[code, down, mods]) => self.key(code as u32, down != 0.0, mods as u32),
            ("focus", _) => {
                self.focus(true);
                (self.window_orders)(line.to_owned());
            }
            ("blur", _) => self.focus(false),
            ("text", _) => {
                if let Ok(text) = serde_json::from_str::<String>(rest) {
                    self.type_text(text);
                }
            }
            ("copy", _) => self.copying = Some(Instant::now()),
            ("paste", _) => {
                if let Ok(text) = serde_json::from_str::<String>(rest) {
                    self.offer(text);
                }
            }
            ("slow", &[on]) => PACE.slow(on != 0.0),
            ("show" | "hide" | "look", _) => {
                match word {
                    "hide" => (self.hidden, self.returns) = (true, false),
                    "show" => self.returns = self.hidden,
                    _ => {}
                }
                (self.window_orders)(line.to_owned());
            }
            _ => {}
        }
    }

    fn configure(&mut self) {
        let serial = self.next();
        let Some((_, surface, window)) = &self.window else {
            return;
        };
        // Told it fills the screen, GTK takes the size as it is.
        let states = [
            xdg_toplevel::State::Maximized,
            xdg_toplevel::State::Activated,
        ]
        .iter()
        .flat_map(|state| (*state as u32).to_ne_bytes())
        .collect();
        window.configure(self.w, self.h, states);
        surface.configure(serial);
    }

    fn describe(&self, output: &WlOutput) {
        output.geometry(
            0,
            0,
            300,
            300,
            wl_output::Subpixel::None,
            "Buzz".into(),
            "Mini app".into(),
            wl_output::Transform::Normal,
        );
        let side = 2000 * self.scale;
        output.mode(wl_output::Mode::Current, side, side, 60_000);
        if output.version() >= 2 {
            output.scale(self.scale);
            output.done();
        }
    }

    // Pictures.

    fn commit(&mut self, surface: &WlSurface) {
        let window = self.window.as_ref().map(|(window, ..)| window.id());
        let parent = self
            .surfaces
            .get(&surface.id())
            .and_then(|state| state.parent.clone());
        let shown = window == Some(surface.id()) || parent.is_some();
        if window == Some(surface.id()) && std::mem::take(&mut self.returns) {
            self.hidden = false;
            self.resized = Some(Instant::now());
        }
        let Some(state) = self.surfaces.get_mut(&surface.id()) else {
            return;
        };
        let place = state.place;
        let mut whole = false;
        if let Some(scale) = state.next_scale.take() {
            whole |= state.scale != scale;
            state.scale = scale.clamp(1, 4);
        }
        if let Some(buffer) = state.attach.take() {
            whole |= size(state.buffer.as_ref()) != size(buffer.as_ref());
            if state.buffer != buffer {
                if let Some(before) = std::mem::replace(&mut state.buffer, buffer) {
                    before.release();
                }
            }
        }
        let mut damage = std::mem::take(&mut state.damage);
        if whole && window == Some(surface.id()) {
            self.resized.get_or_insert_with(Instant::now);
        }
        if whole {
            damage = Rect {
                x: 0,
                y: 0,
                w: 1 << 14,
                h: 1 << 14,
            };
        }
        if shown {
            damage.x += place.0 * self.scale;
            damage.y += place.1 * self.scale;
            self.dirty = self.dirty.with(damage);
            PACE.drew();
        } else {
            self.call_back(surface);
        }
        if window == Some(surface.id()) && !self.surfaces[&surface.id()].buffer.is_some() {
            self.configure();
        }
    }

    fn call_back(&mut self, surface: &WlSurface) {
        let now = self.now();
        if let Some(state) = self.surfaces.get_mut(&surface.id()) {
            for callback in state.callbacks.drain(..) {
                callback.done(now);
            }
        }
    }

    /// Puts what changed where Buzz sees it, if Buzz has asked. The app may be
    /// one picture ahead of Buzz, which keeps an animation smooth, and no more.
    fn draw(&mut self) {
        let Some((window, ..)) = self.window.clone() else {
            return;
        };
        let Some((w, h)) = self
            .surfaces
            .get(&window.id())
            .and_then(|state| size(state.buffer.as_ref()))
        else {
            return;
        };
        let fits = fits(w, h, self.frames.size);
        let dirty = self.dirty.and(Rect { x: 0, y: 0, w, h });
        let ready = fits && !self.hidden && !dirty.empty();
        if self.wanted && ready && self.unpainted(&window) {
            // The page's own drawing comes next, for which GTK has to go on.
            return self.call_back(&window);
        }
        let layers: Vec<WlSurface> = std::iter::once(window)
            .chain(self.above.iter().cloned())
            .collect();
        if self.wanted && ready {
            self.dirty = Rect::default();
            self.ahead = false;
            let whole = std::mem::replace(&mut self.shown, (w, h)) != (w, h);
            let changed = self.paint(&layers, dirty, w);
            let Rect { x, y, w: dw, h: dh } = if whole { dirty } else { changed };
            if dw > 0 {
                self.wanted = false;
                super::host::say(&format!("frame {w} {h} {x} {y} {dw} {dh}"));
            }
        } else if !self.wanted && std::mem::replace(&mut self.ahead, true) {
            // Never while Buzz waits for a picture: an app that has redrawn
            // without a change would then wait for Buzz, and Buzz for it.
            return;
        }
        for layer in &layers {
            self.call_back(layer);
        }
    }

    /// The window has a new size and the page hasn't drawn all of it.
    fn unpainted(&mut self, window: &WlSurface) -> bool {
        let Some(since) = self.resized else {
            return false;
        };
        let painted = self
            .surfaces
            .get(&window.id())
            .and_then(|state| state.buffer.as_ref()?.data::<Pixels>())
            .is_none_or(Pixels::painted);
        if painted || since.elapsed() >= PAINTS_WITHIN {
            self.resized = None;
        }
        self.resized.is_some()
    }

    /// Returns what is different now. WebKit says all of it is, every time.
    fn paint(&self, layers: &[WlSurface], dirty: Rect, across: i32) -> Rect {
        let mut mixed = vec![0_u32; dirty.w as usize];
        let (mut top, mut bottom) = (i32::MAX, 0);
        let (mut left, mut right) = (mixed.len(), 0);
        for y in dirty.y..dirty.y + dirty.h {
            // Mostly there is one layer, which can be read where it is.
            let line = match layers {
                [only] => self
                    .row(only, y, dirty)
                    .filter(|(at, row)| *at == 0 && row.len() == mixed.len()),
                _ => None,
            };
            let line = if let Some((_, row)) = line {
                row
            } else {
                for (index, layer) in layers.iter().enumerate() {
                    self.put(layer, index == 0, y, dirty, &mut mixed);
                }
                &mixed
            };
            let at = y as usize * across as usize + dirty.x as usize;
            // Buzz only reads this, and nothing else in the box writes it.
            let shown = unsafe {
                std::slice::from_raw_parts_mut(self.frames.at.cast::<u32>().add(at), line.len())
            };
            if *shown == *line {
                continue;
            }
            let differs = |(old, new): (&u32, &u32)| old != new;
            // Only what makes the rectangle wider matters.
            if let Some(first) = shown[..left].iter().zip(&line[..left]).position(differs) {
                left = first;
            }
            if let Some(last) = shown[right..].iter().zip(&line[right..]).rposition(differs) {
                right += last + 1;
            }
            shown.copy_from_slice(line);
            (top, bottom) = (top.min(y), y + 1);
        }
        if bottom == 0 {
            return Rect::default();
        }
        Rect {
            x: dirty.x + left as i32,
            y: top,
            w: (right - left) as i32,
            h: bottom - top,
        }
    }

    /// Where in `dirty` one row of a layer starts, and its pixels there.
    fn row(&self, layer: &WlSurface, y: i32, dirty: Rect) -> Option<(usize, &[u32])> {
        let state = self.surfaces.get(&layer.id())?;
        let pixels = state.buffer.as_ref()?.data::<Pixels>()?;
        let (left, top) = (state.place.0 * self.scale, state.place.1 * self.scale);
        let part = Rect { y, h: 1, ..dirty }.and(Rect {
            x: left,
            y: top,
            w: pixels.w,
            h: pixels.h,
        });
        if part.empty() {
            return None;
        }
        // `CreateBuffer` checked that the rows are inside the memory.
        let row = unsafe {
            let start = pixels
                .memory
                .at
                .add(pixels.offset + (y - top) as usize * pixels.stride);
            std::slice::from_raw_parts(
                start.cast::<u32>().add((part.x - left) as usize),
                part.w as usize,
            )
        };
        Some(((part.x - dirty.x) as usize, row))
    }

    /// One layer's part of one row, over what is there.
    fn put(&self, layer: &WlSurface, solid: bool, y: i32, dirty: Rect, line: &mut [u32]) {
        let Some((at, from)) = self.row(layer, y, dirty) else {
            return;
        };
        let to = &mut line[at..][..from.len()];
        if solid {
            return to.copy_from_slice(from);
        }
        for (to, over) in to.iter_mut().zip(from) {
            let rest = 255 - (over >> 24);
            let mix = |shift: u32| {
                let sum = (over >> shift & 255) + ((*to >> shift & 255) * rest + 127) / 255;
                sum.min(255) << shift
            };
            *to = mix(0) | mix(8) | mix(16) | 0xff00_0000;
        }
    }

    // The reader's hands.

    fn under(&self, x: f64, y: f64) -> Option<(WlSurface, f64, f64)> {
        let window = self.window.as_ref().map(|(window, ..)| window);
        self.above.iter().rev().chain(window).find_map(|surface| {
            let state = self.surfaces.get(&surface.id())?;
            let (w, h) = size(state.buffer.as_ref())?;
            let (x, y) = (x - f64::from(state.place.0), y - f64::from(state.place.1));
            let all = Rect {
                x: 0,
                y: 0,
                w: w / state.scale.max(1),
                h: h / state.scale.max(1),
            };
            let wants = state
                .region
                .as_ref()
                .is_none_or(|region| region.iter().any(|part| part.has(x, y)));
            (all.has(x, y) && wants).then(|| (surface.clone(), x, y))
        })
    }

    fn point(&mut self, x: f64, y: f64) {
        self.at = (x, y);
        let found = match &self.over {
            // A drag stays with what it began on.
            Some(over) if self.held > 0 => {
                let place = self
                    .surfaces
                    .get(&over.id())
                    .map_or((0, 0), |state| state.place);
                Some((over.clone(), x - f64::from(place.0), y - f64::from(place.1)))
            }
            _ => self.under(x, y),
        };
        let Some((surface, x, y)) = found else {
            return self.point_away();
        };
        let now = self.now();
        if self.over.as_ref() != Some(&surface) {
            self.point_away();
            let serial = self.next();
            for pointer in &self.pointers {
                pointer.enter(serial, &surface, x, y);
            }
            self.over = Some(surface);
        }
        for pointer in &self.pointers {
            pointer.motion(now, x, y);
            pointer.frame();
        }
    }

    fn point_away(&mut self) {
        let serial = self.next();
        if let Some(over) = self.over.take() {
            for pointer in self.pointers.iter().filter(|_| over.is_alive()) {
                pointer.leave(serial, &over);
                pointer.frame();
            }
        }
        self.held = 0;
    }

    fn press(&mut self, button: u32, down: bool) {
        // Left, right, middle, by Linux's numbers.
        if !(0x110..=0x112).contains(&button) || self.over.is_none() {
            return;
        }
        self.held = if down {
            self.held + 1
        } else {
            self.held.saturating_sub(1)
        };
        let (serial, now) = (self.next(), self.now());
        let state = if down {
            wl_pointer::ButtonState::Pressed
        } else {
            wl_pointer::ButtonState::Released
        };
        for pointer in &self.pointers {
            pointer.button(serial, now, button, state);
            pointer.frame();
        }
        if !down && self.held == 0 {
            let (x, y) = self.at;
            self.point(x, y);
        }
    }

    fn wheel(&mut self, x: f64, y: f64) {
        let now = self.now();
        for pointer in &self.pointers {
            if pointer.version() >= 5 {
                pointer.axis_source(wl_pointer::AxisSource::Finger);
            }
            if y != 0.0 {
                pointer.axis(now, wl_pointer::Axis::VerticalScroll, y);
            }
            if x != 0.0 {
                pointer.axis(now, wl_pointer::Axis::HorizontalScroll, x);
            }
            pointer.frame();
        }
    }

    fn key(&mut self, code: u32, down: bool, mods: u32) {
        if !self.focused || code > 255 {
            return;
        }
        let now = self.now();
        let state = if down {
            wl_keyboard::KeyState::Pressed
        } else {
            wl_keyboard::KeyState::Released
        };
        for keyboard in self.keyboards.clone() {
            keyboard.modifiers(self.next(), mods, 0, 0, 0);
            keyboard.key(self.next(), now, code, state);
        }
    }

    fn focus(&mut self, on: bool) {
        let Some((window, ..)) = self.window.clone() else {
            return;
        };
        if std::mem::replace(&mut self.focused, on) == on {
            return;
        }
        for keyboard in self.keyboards.clone() {
            let serial = self.next();
            if on {
                keyboard.enter(serial, &window, Vec::new());
                keyboard.modifiers(serial, 0, 0, 0, 0);
            } else {
                keyboard.leave(serial, &window);
            }
        }
        for (input, _) in &self.inputs {
            if on {
                input.enter(&window);
            } else {
                input.leave(&window);
            }
        }
        if on {
            for data in &self.data {
                data.selection(None);
            }
        }
    }

    /// What an input method or another keyboard layout wrote.
    fn type_text(&mut self, text: String) {
        for (input, commits) in &self.inputs {
            input.commit_string(Some(text.clone()));
            input.done(*commits);
        }
    }

    /// What the reader pastes. The app is never told of the clipboard otherwise.
    fn offer(&mut self, text: String) {
        let text = Arc::new(text);
        for data in &self.data {
            let Some(client) = data.client() else {
                continue;
            };
            let offer = client.create_resource::<WlDataOffer, _, Screen>(
                &self.handle,
                data.version(),
                text.clone(),
            );
            if let Ok(offer) = offer {
                data.data_offer(&offer);
                offer.offer(TEXT.into());
                data.selection(Some(&offer));
            }
        }
    }
}

fn size(buffer: Option<&WlBuffer>) -> Option<(i32, i32)> {
    buffer?.data::<Pixels>().map(|pixels| (pixels.w, pixels.h))
}

struct NoData;
impl ClientData for NoData {
    fn initialized(&self, _: ClientId) {}
    fn disconnected(&self, _: ClientId, _: DisconnectReason) {}
}

/// Interfaces that say nothing when they are bound.
macro_rules! quiet_global {
    ($($name:ty),*) => {$(
        impl GlobalDispatch<$name, ()> for Screen {
            fn bind(_: &mut Self, _: &DisplayHandle, _: &Client, new: New<$name>, (): &(), init: &mut DataInit<'_, Self>) {
                init.init(new, ());
            }
        }
    )*};
}
quiet_global!(
    WlCompositor,
    WlSubcompositor,
    XdgWmBase,
    WlDataDeviceManager,
    WpCursorShapeManagerV1,
    ZwpTextInputManagerV3
);

/// Shortens `Dispatch`: what one kind of object's requests do.
macro_rules! on {
    ($name:ty, $data:ty, |$screen:ident, $object:ident, $request:ident, $its:ident, $init:ident| $body:expr) => {
        impl Dispatch<$name, $data> for Screen {
            #[allow(unused_variables)]
            fn request(
                $screen: &mut Self,
                _: &Client,
                $object: &$name,
                $request: <$name as Resource>::Request,
                $its: &$data,
                _: &DisplayHandle,
                $init: &mut DataInit<'_, Self>,
            ) {
                $body
            }
        }
    };
}

on!(
    WlCompositor,
    (),
    |screen, object, request, its, init| match request {
        wl_compositor::Request::CreateSurface { id } => {
            let surface = init.init(id, ());
            screen.surfaces.insert(
                surface.id(),
                Surface {
                    scale: 1,
                    ..Surface::default()
                },
            );
        }
        wl_compositor::Request::CreateRegion { id } => {
            init.init(id, Regions::default());
        }
        _ => {}
    }
);
on!(WlRegion, Regions, |screen, object, request, its, init| {
    if let wl_region::Request::Add {
        x,
        y,
        width: w,
        height: h,
    } = request
    {
        super::lock(its).push(Rect { x, y, w, h });
    }
});
on!(WlCallback, (), |screen, object, request, its, init| {});

impl Dispatch<WlSurface, ()> for Screen {
    fn request(
        screen: &mut Self,
        _: &Client,
        object: &WlSurface,
        request: wl_surface::Request,
        (): &(),
        _: &DisplayHandle,
        init: &mut DataInit<'_, Self>,
    ) {
        use wl_surface::Request;
        if matches!(request, Request::Commit) {
            return screen.commit(object);
        }
        let Some(state) = screen.surfaces.get_mut(&object.id()) else {
            return;
        };
        match request {
            Request::Attach { buffer, .. } => state.attach = Some(buffer),
            Request::DamageBuffer {
                x,
                y,
                width: w,
                height: h,
            } => {
                state.damage = state.damage.with(Rect {
                    x,
                    y,
                    w: w.min(1 << 14),
                    h: h.min(1 << 14),
                });
            }
            Request::Damage {
                x,
                y,
                width,
                height,
            } => {
                let scale = state.next_scale.unwrap_or(state.scale).max(1);
                let part = Rect {
                    x: x.saturating_mul(scale),
                    y: y.saturating_mul(scale),
                    w: width.min(1 << 14) * scale,
                    h: height.min(1 << 14) * scale,
                };
                state.damage = state.damage.with(part);
            }
            Request::Frame { callback } => state.callbacks.push(init.init(callback, ())),
            Request::SetBufferScale { scale } => state.next_scale = Some(scale),
            Request::SetInputRegion { region } => {
                state.region = region.and_then(|region| {
                    region
                        .data::<Regions>()
                        .map(|parts| super::lock(parts).clone())
                });
            }
            _ => {}
        }
    }
    fn destroyed(screen: &mut Self, _: ClientId, object: &WlSurface, (): &()) {
        if let Some(state) = screen.surfaces.remove(&object.id()) {
            if state.parent.is_some() {
                screen.dirty = Rect {
                    x: 0,
                    y: 0,
                    w: 1 << 15,
                    h: 1 << 15,
                };
            }
        }
        screen.above.retain(|surface| surface != object);
        if screen.over.as_ref() == Some(object) {
            screen.over = None;
            screen.held = 0;
        }
        if screen
            .window
            .as_ref()
            .is_some_and(|(window, ..)| window == object)
        {
            screen.window = None;
        }
    }
}

on!(WlSubcompositor, (), |screen, object, request, its, init| {
    if let wl_subcompositor::Request::GetSubsurface {
        id,
        surface,
        parent,
    } = request
    {
        init.init(id, surface.clone());
        if let Some(state) = screen.surfaces.get_mut(&surface.id()) {
            state.parent = Some(parent);
        }
        screen.above.push(surface);
    }
});
on!(
    WlSubsurface,
    WlSurface,
    |screen, object, request, its, init| match request {
        wl_subsurface::Request::SetPosition { x, y } => {
            if let Some(state) = screen.surfaces.get_mut(&its.id()) {
                state.place = (x.clamp(-10_000, 10_000), y.clamp(-10_000, 10_000));
            }
            screen.dirty = Rect {
                x: 0,
                y: 0,
                w: 1 << 15,
                h: 1 << 15,
            };
        }
        wl_subsurface::Request::Destroy => {
            screen.above.retain(|surface| surface != its);
            screen.dirty = Rect {
                x: 0,
                y: 0,
                w: 1 << 15,
                h: 1 << 15,
            };
        }
        _ => {}
    }
);

impl GlobalDispatch<WlShm, ()> for Screen {
    fn bind(
        _: &mut Self,
        _: &DisplayHandle,
        _: &Client,
        new: New<WlShm>,
        (): &(),
        init: &mut DataInit<'_, Self>,
    ) {
        let shm = init.init(new, ());
        shm.format(wl_shm::Format::Argb8888);
        shm.format(wl_shm::Format::Xrgb8888);
    }
}
on!(WlShm, (), |screen, object, request, its, init| {
    if let wl_shm::Request::CreatePool { id, fd, size } = request {
        match Mapped::new(&fd, size.max(1) as usize, false) {
            Some(mapped) => {
                init.init(
                    id,
                    Pool {
                        fd,
                        mapped: Mutex::new(Arc::new(mapped)),
                    },
                );
            }
            None => std::process::exit(1),
        }
    }
});
on!(
    WlShmPool,
    Pool,
    |screen, object, request, its, init| match request {
        wl_shm_pool::Request::CreateBuffer {
            id,
            offset,
            width: w,
            height: h,
            stride,
            ..
        } => {
            let memory = super::lock(&its.mapped).clone();
            let (offset, stride) = (offset.max(0) as usize, stride.max(0) as usize);
            let fits = w > 0
                && h > 0
                && w as usize * 4 <= stride
                && offset + stride * h as usize <= memory.size;
            if !fits {
                std::process::exit(1);
            }
            init.init(
                id,
                Pixels {
                    memory,
                    offset,
                    w,
                    h,
                    stride,
                },
            );
        }
        wl_shm_pool::Request::Resize { size } => {
            if let Some(mapped) = Mapped::new(&its.fd, size.max(1) as usize, false) {
                *super::lock(&its.mapped) = Arc::new(mapped);
            }
        }
        _ => {}
    }
);
impl Dispatch<WlBuffer, Pixels> for Screen {
    fn request(
        _: &mut Self,
        _: &Client,
        _: &WlBuffer,
        _: wl_buffer::Request,
        _: &Pixels,
        _: &DisplayHandle,
        _: &mut DataInit<'_, Self>,
    ) {
    }
}

on!(
    XdgWmBase,
    (),
    |screen, object, request, its, init| match request {
        xdg_wm_base::Request::GetXdgSurface { id, surface } => {
            init.init(id, surface);
        }
        xdg_wm_base::Request::CreatePositioner { id } => {
            init.init(id, ());
        }
        _ => {}
    }
);
on!(XdgPositioner, (), |screen, object, request, its, init| {});
on!(XdgSurface, WlSurface, |screen,
                            object,
                            request,
                            its,
                            init| match request {
    xdg_surface::Request::GetToplevel { id } => {
        let window = init.init(id, ());
        // The box has one window. Others would never show.
        if screen.window.is_none() {
            screen.window = Some((its.clone(), object.clone(), window));
        }
    }
    // Nothing may open outside the picture.
    xdg_surface::Request::GetPopup { id, .. } => init.init(id, ()).popup_done(),
    _ => {}
});
on!(XdgToplevel, (), |screen, object, request, its, init| {});
on!(XdgPopup, (), |screen, object, request, its, init| {});

impl GlobalDispatch<WlOutput, ()> for Screen {
    fn bind(
        screen: &mut Self,
        _: &DisplayHandle,
        _: &Client,
        new: New<WlOutput>,
        (): &(),
        init: &mut DataInit<'_, Self>,
    ) {
        let output = init.init(new, ());
        screen.describe(&output);
        screen.outputs.push(output);
    }
}
on!(WlOutput, (), |screen, object, request, its, init| {});

impl GlobalDispatch<WlSeat, ()> for Screen {
    fn bind(
        _: &mut Self,
        _: &DisplayHandle,
        _: &Client,
        new: New<WlSeat>,
        (): &(),
        init: &mut DataInit<'_, Self>,
    ) {
        let seat = init.init(new, ());
        seat.capabilities(wl_seat::Capability::Pointer | wl_seat::Capability::Keyboard);
        if seat.version() >= 2 {
            seat.name("mini-app".into());
        }
    }
}
on!(
    WlSeat,
    (),
    |screen, object, request, its, init| match request {
        wl_seat::Request::GetPointer { id } => screen.pointers.push(init.init(id, ())),
        wl_seat::Request::GetKeyboard { id } => {
            let keyboard = init.init(id, ());
            keyboard.keymap(
                wl_keyboard::KeymapFormat::XkbV1,
                screen.keymap.0.as_fd(),
                screen.keymap.1,
            );
            if keyboard.version() >= 4 {
                // Buzz's own repeats come as presses.
                keyboard.repeat_info(0, 0);
            }
            screen.keyboards.push(keyboard);
        }
        _ => {}
    }
);
on!(WlPointer, (), |screen, object, request, its, init| {});
on!(WlKeyboard, (), |screen, object, request, its, init| {});

on!(
    WpCursorShapeManagerV1,
    (),
    |screen, object, request, its, init| {
        if let shapes::Request::GetPointer {
            cursor_shape_device: id,
            ..
        } = request
        {
            init.init(id, ());
        }
    }
);
on!(
    WpCursorShapeDeviceV1,
    (),
    |screen, object, request, its, init| {
        if let shape::Request::SetShape {
            shape: WEnum::Value(shape),
            ..
        } = request
        {
            super::host::say(&format!("cursor {}", shape as u32));
        }
    }
);

on!(
    WlDataDeviceManager,
    (),
    |screen, object, request, its, init| match request {
        wl_data_device_manager::Request::CreateDataSource { id } => {
            init.init(id, ());
        }
        wl_data_device_manager::Request::GetDataDevice { id, .. } =>
            screen.data.push(init.init(id, ())),
        _ => {}
    }
);
on!(WlDataSource, (), |screen, object, request, its, init| {});
on!(
    WlDataDevice,
    (),
    |screen, object, request, its, init| match request {
        // The app copied something. It goes on only if the reader just asked for it.
        wl_data_device::Request::SetSelection {
            source: Some(source),
            ..
        } => {
            let asked = screen
                .copying
                .take()
                .is_some_and(|at| at.elapsed().as_millis() < 1000);
            if let (true, Ok((mut from, to))) = (asked, std::io::pipe()) {
                source.send(TEXT.into(), to.as_fd());
                std::thread::spawn(move || {
                    let mut text = Vec::new();
                    let _ = from
                        .by_ref()
                        .take(COPY_AT_MOST as u64)
                        .read_to_end(&mut text);
                    super::host::say_bytes("copied", &text);
                });
            }
        }
        wl_data_device::Request::StartDrag {
            source: Some(source),
            ..
        } => source.cancelled(),
        _ => {}
    }
);
on!(
    WlDataOffer,
    Arc<String>,
    |screen, object, request, its, init| {
        if let wl_data_offer::Request::Receive { fd, .. } = request {
            let text = its.clone();
            std::thread::spawn(move || {
                let _ = std::fs::File::from(fd).write_all(text.as_bytes());
            });
        }
    }
);

on!(
    ZwpTextInputManagerV3,
    (),
    |screen, object, request, its, init| {
        if let inputs::Request::GetTextInput { id, .. } = request {
            let input = init.init(id, ());
            if let (true, Some((window, ..))) = (screen.focused, &screen.window) {
                input.enter(window);
            }
            screen.inputs.push((input, 0));
        }
    }
);
on!(
    ZwpTextInputV3,
    (),
    |screen, object, request, its, init| match request {
        input::Request::SetCursorRectangle {
            x,
            y,
            width: w,
            height: h,
        } => screen.caret = Rect { x, y, w, h },
        input::Request::Commit => {
            for (input, commits) in &mut screen.inputs {
                if input == object {
                    *commits = commits.wrapping_add(1);
                }
            }
            let Rect { x, y, w, h } = screen.caret;
            super::host::say(&format!("caret {x} {y} {w} {h}"));
        }
        _ => {}
    }
);

/// Lines from Buzz, on a thread of their own so that a busy box still takes them.
pub fn orders() -> std::io::Result<(
    mpsc::Sender<Order>,
    mpsc::Receiver<Order>,
    UnixStream,
    UnixStream,
)> {
    let (send, receive) = mpsc::channel();
    let (poke, wake) = UnixStream::pair()?;
    Ok((send, receive, poke, wake))
}

#[cfg(test)]
mod tests {
    use super::super::pictures::ROOM;
    use super::*;

    #[test]
    fn a_picture_that_buzz_refuses_does_not_fit() {
        assert!(fits(SIDE, 2000, ROOM));
        assert!(!fits(SIDE, 2001, ROOM));
        // Within the memory all the same.
        assert!(!fits(SIDE + 1, 10, ROOM));
        assert!(!fits(10, SIDE + 1, ROOM));
        assert!(!fits(SIDE, 2000, ROOM - 1));
    }

    #[test]
    fn a_picture_with_a_part_the_page_has_not_drawn_is_told_from_a_black_page() {
        let (w, h, stride) = (4, 3, 5);
        let picture = |clear: Option<usize>| {
            let fd = unsafe { libc::memfd_create(c"picture".as_ptr(), libc::MFD_CLOEXEC) };
            let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
            for at in 0..stride * h {
                // Black, and clear past the end of each row.
                let solid = at % stride < w && Some(at) != clear;
                let pixel = if solid { 0xff00_0000_u32 } else { 0 };
                file.write_all(&pixel.to_ne_bytes()).unwrap();
            }
            Pixels {
                memory: Arc::new(Mapped::new(&file, stride * h * 4, false).unwrap()),
                offset: 0,
                w: w as i32,
                h: h as i32,
                stride: stride * 4,
            }
        };
        assert!(picture(None).painted());
        // The last pixel of the first row, and the last of all.
        assert!(!picture(Some(w - 1)).painted());
        assert!(!picture(Some(stride * (h - 1) + w - 1)).painted());
    }
}
