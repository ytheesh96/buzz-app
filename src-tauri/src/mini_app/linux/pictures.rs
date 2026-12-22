//! The memory a mini app is drawn in, and the way from there to Buzz's page.
//!
//! Buzz makes the memory and seals its size. The box draws in it, and a helper
//! that WebKit loads into the processes of Buzz's pages (`frames.c`) reads it.

use std::ffi::{c_uint, CString};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::path::Path;
use std::sync::OnceLock;

use gtk::glib::{self, gobject_ffi, translate::IntoGlib, translate::ToGlibPtr, variant::ToVariant};

/// The largest picture, in device pixels: 800 x 800 at double scale.
pub const SIDE: i32 = 1600;
pub const ROOM: usize = (SIDE * SIDE * 4) as usize;

/// One is enough: Buzz runs one app at a time.
pub struct Frames(OwnedFd);

impl Frames {
    pub fn new() -> std::io::Result<Self> {
        let flags = libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING;
        let make = |flags| unsafe { libc::memfd_create(c"mini-app".as_ptr(), flags) };
        // Linux before 6.3 doesn't know the last flag.
        let fd = match make(flags | libc::MFD_NOEXEC_SEAL) {
            -1 => make(flags),
            fd => fd,
        };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let file = unsafe { std::fs::File::from_raw_fd(fd) };
        file.set_len(ROOM as u64)?;
        // Cut short by the box, it would end whoever reads it.
        let seals = libc::F_SEAL_SHRINK | libc::F_SEAL_GROW | libc::F_SEAL_SEAL;
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_ADD_SEALS, seals) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(Self(file.into()))
    }

    pub fn fd(&self) -> i32 {
        self.0.as_raw_fd()
    }

    /// Nothing of the app before is left for the next one, or for the reader.
    pub fn clear(&self) {
        let how = libc::FALLOC_FL_PUNCH_HOLE | libc::FALLOC_FL_KEEP_SIZE;
        unsafe { libc::fallocate(self.fd(), how, 0, ROOM as i64) };
    }
}

static FRAMES: OnceLock<Frames> = OnceLock::new();

pub fn frames() -> Option<&'static Frames> {
    FRAMES.get()
}

struct Helper {
    folder: CString,
    /// Where the memory is, and the pages that may have it.
    told: (String, String),
}
static HELPER: OnceLock<Helper> = OnceLock::new();

/// Before Buzz's first page. `folder` holds nothing but the helper, and only
/// main frames under `origin` get its function. Without it there is no Run.
pub fn install(folder: &Path, origin: &str) -> Result<(), String> {
    if !folder.join("libbuzz-frames.so").is_file() {
        return Err("The picture helper isn't there".into());
    }
    let frames = Frames::new().map_err(|error| error.to_string())?;
    let path = format!("/proc/{}/fd/{}", std::process::id(), frames.fd());
    let folder = CString::new(folder.as_os_str().as_encoded_bytes()).map_err(|_| "Bad folder")?;
    let _ = FRAMES.set(frames);
    let _ = HELPER.set(Helper {
        folder,
        told: (path, origin.into()),
    });
    // WebKit asks for its helpers as a page's process starts. Tauri offers no
    // way to answer for a window that comes from its configuration file.
    unsafe {
        let kind = webkit2gtk_sys::webkit_web_context_get_type();
        gobject_ffi::g_type_class_ref(kind);
        let signal = gobject_ffi::g_signal_lookup(c"initialize-web-extensions".as_ptr(), kind);
        if signal == 0 {
            return Err("WebKit takes no helpers".into());
        }
        gobject_ffi::g_signal_add_emission_hook(signal, 0, Some(offer), std::ptr::null_mut(), None);
    }
    Ok(())
}

unsafe extern "C" fn offer(
    _: *mut gobject_ffi::GSignalInvocationHint,
    count: c_uint,
    values: *const gobject_ffi::GValue,
    _: glib::ffi::gpointer,
) -> glib::ffi::gboolean {
    if let (true, Some(helper)) = (count > 0, HELPER.get()) {
        let context = gobject_ffi::g_value_get_object(values).cast();
        let told = helper.told.to_variant();
        webkit2gtk_sys::webkit_web_context_set_web_extensions_directory(
            context,
            helper.folder.as_ptr(),
        );
        webkit2gtk_sys::webkit_web_context_set_web_extensions_initialization_user_data(
            context,
            told.to_glib_none().0,
        );
    }
    true.into_glib()
}
