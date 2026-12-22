//! The box's way to the screen: a Wayland socket of its own.
//!
//! Any program on an X11 display can read other windows and their keys, so
//! there is no box on X11. Wayland keeps windows apart, but some desktops offer
//! every program extras, such as typing for you or copying the screen. Where
//! the desktop can hand out a socket without those, the box gets that. Either
//! way this looks at what the box would be offered, and refuses if it's too much.

use std::collections::HashSet;
use std::os::fd::AsFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};

use wayland_client::globals::{registry_queue_init, GlobalList, GlobalListContents};
use wayland_client::protocol::wl_registry::{self, WlRegistry};
use wayland_client::{delegate_noop, Connection, Dispatch, EventQueue, QueueHandle};
use wayland_protocols::wp::security_context::v1::client::{
    wp_security_context_manager_v1::WpSecurityContextManagerV1,
    wp_security_context_v1::WpSecurityContextV1,
};

/// Parts of the names of interfaces that reach past a program's own windows:
/// they see or copy the screen, windows or clipboard, type or point, or draw
/// over everything.
const TOO_MUCH: [&str; 16] = [
    "screencopy",
    "image_copy",
    "export_dmabuf",
    "toplevel_export",
    "toplevel_list",
    "toplevel_manager",
    "virtual_keyboard",
    "virtual_pointer",
    "fake_input",
    "input_method",
    "data_control",
    "layer_shell",
    "session_lock",
    "output_manager",
    "global_shortcuts",
    "security_context",
];

pub struct Display {
    pub socket: PathBuf,
    /// The desktop listens on the socket for as long as this is open.
    _open: Option<std::io::PipeWriter>,
}

/// `folder` is private to this box. The socket there may go once the box has it.
pub fn restricted(folder: &Path) -> Result<Display, String> {
    let desktop = desktop_socket().ok_or("Mini apps need a Wayland desktop")?;
    let (globals, mut queue, connection) = offered(&desktop)?;
    let handle = queue.handle();
    let manager = globals.bind::<WpSecurityContextManagerV1, _, _>(&handle, 1..=1, ());
    let display = if let Ok(manager) = manager {
        let failed = |error: &dyn std::fmt::Display| format!("No private display: {error}");
        let socket = folder.join("wayland");
        let listener = UnixListener::bind(&socket).map_err(|error| failed(&error))?;
        let (closed, open) = std::io::pipe().map_err(|error| failed(&error))?;
        let context = manager.create_listener(listener.as_fd(), closed.as_fd(), &handle, ());
        context.set_sandbox_engine("buzz".into());
        context.set_app_id("mini-app".into());
        context.commit();
        queue
            .roundtrip(&mut Client)
            .map_err(|error| failed(&error))?;
        Display {
            socket,
            _open: Some(open),
        }
    } else {
        Display {
            socket: desktop,
            _open: None,
        }
    };
    drop(connection);
    let (globals, ..) = offered(&display.socket)?;
    let excess: HashSet<_> = globals
        .contents()
        .clone_list()
        .into_iter()
        .map(|global| global.interface)
        .filter(|name| TOO_MUCH.iter().any(|part| name.contains(part)))
        .collect();
    if excess.is_empty() {
        Ok(display)
    } else {
        Err(format!("This desktop would give a mini app {excess:?}"))
    }
}

fn desktop_socket() -> Option<PathBuf> {
    let name = std::env::var_os("WAYLAND_DISPLAY").filter(|name| !name.is_empty())?;
    // An absolute name replaces the folder.
    Some(Path::new(&std::env::var_os("XDG_RUNTIME_DIR")?).join(name))
}

fn offered(socket: &Path) -> Result<(GlobalList, EventQueue<Client>, Connection), String> {
    let failed = |error: &dyn std::fmt::Display| format!("No Wayland display: {error}");
    let stream = UnixStream::connect(socket).map_err(|error| failed(&error))?;
    let connection = Connection::from_socket(stream).map_err(|error| failed(&error))?;
    let (globals, queue) = registry_queue_init(&connection).map_err(|error| failed(&error))?;
    Ok((globals, queue, connection))
}

struct Client;
impl Dispatch<WlRegistry, GlobalListContents> for Client {
    fn event(
        _: &mut Self,
        _: &WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}
delegate_noop!(Client: WpSecurityContextManagerV1);
delegate_noop!(Client: WpSecurityContextV1);
