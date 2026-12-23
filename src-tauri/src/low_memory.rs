//! Tells the page when this computer has 8 GB of memory or less.
//!
//! WebKit has no `navigator.deviceMemory`, and the page keeps fewer decoded
//! pictures on such a computer. Linux only: elsewhere nothing is set, and the
//! page keeps its usual amount.

/// Firmware and graphics take part of the memory, so an 8 GB computer reports
/// less than 8 GiB, and no 12 GB computer reports this little.
const LIMIT_KIB: u64 = 8 * 1024 * 1024;

fn low(meminfo: &str) -> bool {
    meminfo
        .lines()
        .find_map(|line| line.strip_prefix("MemTotal:"))
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|kib| kib.parse::<u64>().ok())
        .is_some_and(|kib| kib <= LIMIT_KIB)
}

pub fn init<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let builder = tauri::plugin::Builder::new("low-memory");
    let meminfo = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
    if low(&meminfo) {
        builder.js_init_script("window.__BUZZ_LOW_MEMORY__ = true;".to_string())
    } else {
        builder
    }
    .build()
}

#[cfg(test)]
mod tests {
    use super::low;

    #[test]
    fn reads_the_total_memory() {
        assert!(low("MemTotal:        7583412 kB\nMemFree:  1 kB\n"));
        assert!(low("MemTotal:        8388608 kB\n"));
        assert!(!low("MemTotal:       12098304 kB\n"));
        assert!(!low("MemTotal:       16218112 kB\n"));
        // Unknown is never low.
        assert!(!low(""));
        assert!(!low("MemTotal: many kB\n"));
        assert!(!low("MemFree:  1 kB\n"));
    }
}
