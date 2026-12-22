//! Real pointer input for the bench's own headless desktop: one step a line on
//! stdin. `move x y [ms]` glides, `down`, `up`, `wheel dy [steps]`, `wait ms`.
use std::io::BufRead;
use std::os::fd::AsFd;
use std::time::{Duration, Instant};
use wayland_client::globals::{registry_queue_init, GlobalListContents};
use wayland_client::protocol::{wl_pointer, wl_registry, wl_seat};
use wayland_client::{delegate_noop, Connection, Dispatch, QueueHandle};
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::{
    zwp_virtual_keyboard_manager_v1::ZwpVirtualKeyboardManagerV1,
    zwp_virtual_keyboard_v1::ZwpVirtualKeyboardV1,
};
use wayland_protocols_wlr::virtual_pointer::v1::client::{
    zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1,
    zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1,
};
struct Hands;
impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for Hands {
    fn event(
        _: &mut Self,
        _: &wl_registry::WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}
delegate_noop!(Hands: ZwlrVirtualPointerManagerV1);
delegate_noop!(Hands: ZwlrVirtualPointerV1);
delegate_noop!(Hands: ZwpVirtualKeyboardManagerV1);
delegate_noop!(Hands: ZwpVirtualKeyboardV1);
delegate_noop!(Hands: ignore wl_seat::WlSeat);

const ROWS: [(u32, &str, &str); 5] = [
    (2, "1234567890-=", "!@#$%^&*()_+"),
    (16, "qwertyuiop[]", "QWERTYUIOP{}"),
    (30, "asdfghjkl;'`", "ASDFGHJKL:\"~"),
    (43, "\\zxcvbnm,./", "|ZXCVBNM<>?"),
    (57, " ", "\0"),
];
fn key_for(letter: char) -> Option<(u32, bool)> {
    ROWS.iter().find_map(|(first, plain, shifted)| {
        let at = |row: &str| {
            row.chars()
                .position(|found| found == letter)
                .map(|at| first + at as u32)
        };
        at(plain)
            .map(|code| (code, false))
            .or(at(shifted).map(|code| (code, true)))
    })
}
fn layout() -> std::fs::File {
    use std::io::Write;
    use std::os::fd::FromRawFd;
    let text = std::process::Command::new("xkbcli")
        .args(["compile-keymap", "--layout", "us"])
        .output()
        .unwrap()
        .stdout;
    let mut file = unsafe { std::fs::File::from_raw_fd(libc::memfd_create(c"keymap".as_ptr(), 0)) };
    file.write_all(&text).unwrap();
    file.write_all(&[0]).unwrap();
    file
}
fn main() {
    let side: Vec<u32> = std::env::args()
        .skip(1)
        .filter_map(|part| part.parse().ok())
        .collect();
    let (across, down) = (side[0], side[1]);
    let connection = Connection::connect_to_env().unwrap();
    let (globals, mut queue) = registry_queue_init::<Hands>(&connection).unwrap();
    let handle = queue.handle();
    let manager: ZwlrVirtualPointerManagerV1 = globals.bind(&handle, 1..=1, ()).unwrap();
    let pointer = manager.create_virtual_pointer(None, &handle, ());
    let seat: wl_seat::WlSeat = globals.bind(&handle, 1..=1, ()).unwrap();
    let keyboards: ZwpVirtualKeyboardManagerV1 = globals.bind(&handle, 1..=1, ()).unwrap();
    let keyboard = keyboards.create_virtual_keyboard(&seat, &handle, ());
    let keymap = layout();
    keyboard.keymap(1, keymap.as_fd(), keymap.metadata().unwrap().len() as u32);
    keyboard.modifiers(0, 0, 0, 0);
    queue.roundtrip(&mut Hands).unwrap();
    let began = Instant::now();
    let (mut x, mut y) = (0.0, 0.0);
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let mut parts = line.split_whitespace();
        let word = parts.next().unwrap_or("");
        let n: Vec<f64> = parts.filter_map(|part| part.parse().ok()).collect();
        let now = || began.elapsed().as_millis() as u32;
        let rest = |ms: u64| std::thread::sleep(Duration::from_millis(ms));
        let press = |code: u32, mods: u32| {
            keyboard.modifiers(mods, 0, 0, 0);
            keyboard.key(now(), code, 1);
            connection.flush().unwrap();
            rest(12);
            keyboard.key(now(), code, 0);
            keyboard.modifiers(0, 0, 0, 0);
            connection.flush().unwrap();
            rest(25);
        };
        match word {
            "type" => {
                for (code, shift) in line[5..].chars().filter_map(key_for) {
                    press(code, u32::from(shift));
                }
            }
            "key" => press(n[0] as u32, n.get(1).copied().unwrap_or(0.0) as u32),
            "move" => {
                let steps = (n.get(2).copied().unwrap_or(0.0) / 8.0).max(1.0) as i32;
                let (fromx, fromy) = (x, y);
                for step in 1..=steps {
                    let part = f64::from(step) / f64::from(steps);
                    let part = part * part * (3.0 - 2.0 * part);
                    (x, y) = (fromx + (n[0] - fromx) * part, fromy + (n[1] - fromy) * part);
                    pointer.motion_absolute(now(), x as u32, y as u32, across, down);
                    pointer.frame();
                    connection.flush().unwrap();
                    rest(8);
                }
            }
            "down" | "up" => {
                let state = if word == "down" {
                    wl_pointer::ButtonState::Pressed
                } else {
                    wl_pointer::ButtonState::Released
                };
                pointer.button(now(), 0x110, state);
                pointer.frame();
            }
            "wheel" => {
                for _ in 0..n.get(1).copied().unwrap_or(1.0) as i32 {
                    pointer.axis_source(wl_pointer::AxisSource::Finger);
                    pointer.axis(now(), wl_pointer::Axis::VerticalScroll, n[0]);
                    pointer.frame();
                    connection.flush().unwrap();
                    rest(12);
                }
            }
            "wait" => rest(n[0] as u64),
            _ => {}
        }
        queue.roundtrip(&mut Hands).unwrap();
        println!("{line}");
        rest(15);
    }
}
