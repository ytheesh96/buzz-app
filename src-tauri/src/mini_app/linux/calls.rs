//! System calls that nothing in the box has a use for, refused to all of it.
//!
//! WebKit's own filter covers only the page's process. This one covers the rest
//! too, and what gets past WebKit: the reader's keys that the kernel keeps for
//! other programs, other processes' memory, and corners of the kernel where
//! bugs that lead out of a box have been found.

use libc::{c_long, sock_filter, sock_fprog};

const REFUSED: [c_long; 13] = [
    libc::SYS_add_key,
    libc::SYS_request_key,
    libc::SYS_keyctl,
    libc::SYS_ptrace,
    libc::SYS_process_vm_readv,
    libc::SYS_process_vm_writev,
    libc::SYS_bpf,
    libc::SYS_perf_event_open,
    libc::SYS_userfaultfd,
    libc::SYS_io_uring_setup,
    libc::SYS_io_uring_enter,
    libc::SYS_io_uring_register,
    libc::SYS_open_by_handle_at,
];

#[cfg(target_arch = "x86_64")]
const MACHINE: u32 = 0xc000_003e;
#[cfg(target_arch = "aarch64")]
const MACHINE: u32 = 0xc000_00b7;
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
const MACHINE: u32 = 0;

/// For this thread and all it starts, so before any other. Checked at once.
pub fn refuse() -> Result<(), String> {
    let load = (libc::BPF_LD | libc::BPF_W | libc::BPF_ABS) as u16;
    let equal = (libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K) as u16;
    let above = (libc::BPF_JMP | libc::BPF_JGE | libc::BPF_K) as u16;
    let answer = (libc::BPF_RET | libc::BPF_K) as u16;
    let step = |code, jt, jf, k| sock_filter { code, jt, jf, k };
    let count = REFUSED.len() as u8;
    let mut filter = vec![
        // The kind of call, then its number. Other kinds number them otherwise.
        step(load, 0, 0, 4),
        step(equal, 0, count + 3, MACHINE),
        step(load, 0, 0, 0),
        step(above, count + 1, 0, 0x4000_0000),
    ];
    for (at, call) in REFUSED.iter().enumerate() {
        filter.push(step(equal, count - at as u8, 0, *call as u32));
    }
    filter.push(step(answer, 0, 0, libc::SECCOMP_RET_ALLOW));
    filter.push(step(
        answer,
        0,
        0,
        libc::SECCOMP_RET_ERRNO | libc::EPERM as u32,
    ));
    let program = sock_fprog {
        len: filter.len() as u16,
        filter: filter.as_mut_ptr(),
    };
    let set = unsafe {
        libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0
            && libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &program) == 0
    };
    // The session's own keys: always there to ask for, if one may ask.
    let asked = unsafe { libc::syscall(libc::SYS_keyctl, 0 as c_long, -3 as c_long, 0 as c_long) };
    if set && asked == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) {
        Ok(())
    } else {
        Err("System calls can't be limited".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_only_what_is_listed() {
        // The filter holds for the thread that asks for it, not for the tests.
        std::thread::spawn(|| {
            refuse().unwrap();
            for call in REFUSED {
                let answer = unsafe { libc::syscall(call, 0, 0, 0, 0, 0, 0) };
                let why = std::io::Error::last_os_error().raw_os_error();
                assert_eq!((answer, why), (-1, Some(libc::EPERM)), "{call}");
            }
            std::fs::read("/proc/self/stat").unwrap();
            std::thread::spawn(|| ()).join().unwrap();
        })
        .join()
        .unwrap();
    }
}
