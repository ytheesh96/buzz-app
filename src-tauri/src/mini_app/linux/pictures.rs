//! The memory a mini app is drawn in, and the way from there to Buzz's page.
//!
//! Buzz makes the memory and seals its size, for each app anew. The app's box
//! draws in it and has no other. A helper that WebKit loads into the processes
//! of Buzz's pages (`frames.c`) finds it by the app's number and reads it.

use std::ffi::{c_uint, CString};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::path::Path;
use std::sync::OnceLock;

use gtk::glib::{self, gobject_ffi, translate::IntoGlib, translate::ToGlibPtr, variant::ToVariant};

/// The longest side of a picture, in device pixels.
pub const SIDE: i32 = 3200;
/// The largest picture: 1600 x 1000 at double scale, all that Buzz's viewer
/// has. Only what an app draws in takes memory.
pub const ROOM: usize = (SIDE * 2000 * 4) as usize;

/// Whether a picture of this size, in device pixels, may be drawn.
pub fn fits(w: i32, h: i32) -> bool {
    (1..=SIDE).contains(&w) && (1..=SIDE).contains(&h) && w as usize * h as usize * 4 <= ROOM
}

/// What one app is drawn in, for as long as its box runs.
pub struct Frames(OwnedFd);

impl Frames {
    /// `id` is in its name, where the helper looks for it.
    pub fn new(id: u32) -> std::io::Result<Self> {
        let name = CString::new(format!("mini-app-{id}"))?;
        let flags = libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING;
        let make = |flags| unsafe { libc::memfd_create(name.as_ptr(), flags) };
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
}

impl Drop for Frames {
    /// A page of Buzz's may still have it mapped. This gives the memory back
    /// all the same.
    fn drop(&mut self) {
        let how = libc::FALLOC_FL_PUNCH_HOLE | libc::FALLOC_FL_KEEP_SIZE;
        unsafe { libc::fallocate(self.fd(), how, 0, ROOM as i64) };
    }
}

struct Helper {
    folder: CString,
    /// Where Buzz's open files are, and the pages that may read a picture.
    told: (String, String),
}
static HELPER: OnceLock<Helper> = OnceLock::new();

pub fn installed() -> bool {
    HELPER.get().is_some()
}

/// Before Buzz's first page. `folder` holds nothing but the helper, and only
/// main frames under `origin` get its function. Without it there is no Run.
pub fn install(folder: &Path, origin: &str) -> Result<(), String> {
    if !folder.join("libbuzz-frames.so").is_file() {
        return Err("The picture helper isn't there".into());
    }
    let files = format!("/proc/{}/fd", std::process::id());
    let folder = CString::new(folder.as_os_str().as_encoded_bytes()).map_err(|_| "Bad folder")?;
    let _ = HELPER.set(Helper {
        folder,
        told: (files, origin.into()),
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::FileExt;

    /// As the helper looks for it.
    fn found(id: u32) -> Option<std::fs::File> {
        let name = format!("/memfd:mini-app-{id} (deleted)");
        std::fs::read_dir("/proc/self/fd")
            .unwrap()
            .filter_map(|entry| Some(entry.ok()?.path()))
            .find(|path| std::fs::read_link(path).is_ok_and(|to| to == Path::new(&name)))
            .and_then(|path| std::fs::File::open(path).ok())
    }

    #[test]
    fn each_app_has_its_own_memory_until_it_ends() {
        let one = Frames::new(u32::MAX).unwrap();
        let two = Frames::new(u32::MAX - 1).unwrap();
        let write = |frames: &Frames, byte: u8| {
            let file = std::fs::File::from(frames.0.try_clone().unwrap());
            file.write_all_at(&[byte; 8], 0).unwrap();
            assert!(file.set_len(1).is_err());
        };
        write(&one, 1);
        write(&two, 2);
        let read = |file: &std::fs::File| {
            let mut bytes = [9; 8];
            file.read_exact_at(&mut bytes, 0).unwrap();
            bytes
        };
        let (first, second) = (found(u32::MAX).unwrap(), found(u32::MAX - 1).unwrap());
        assert_eq!((read(&first), read(&second)), ([1; 8], [2; 8]));
        drop(one);
        // A page that still has it sees nothing of the app. Nor is it found by
        // a second look, once that page lets go.
        assert_eq!((read(&first), read(&second)), ([0; 8], [2; 8]));
        drop(first);
        assert!(found(u32::MAX).is_none());
    }
}
