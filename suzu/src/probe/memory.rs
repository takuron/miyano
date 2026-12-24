use crate::data::{Snapshot, count};
use sysinfo::{MemoryRefreshKind, System};

/// Reads the physical memory total visible at startup, in bytes.
// // 读取启动时可见的物理内存总量，单位为字节。
pub(super) fn collect(out: &mut Snapshot) {
    let Ok(mut system) = System::new() else {
        return;
    };
    system.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
    // 未成功刷新时库内初值也为零，避免误报为资源不可用。
    let bytes = system.total_memory();
    if bytes > 0 {
        out.field("mem.total_bytes", count(bytes));
    }
}

/// Checks the live memory reading against the immutable startup capacity.
// // 核实本轮内存读数与启动时的固定容量一致。
pub(super) fn sample(out: &mut Snapshot, total: u64, available: Option<u64>) -> bool {
    if total == 0
        || out
            .fields()
            .get("mem.total_bytes")
            .and_then(|v| v.parse::<u64>().ok())
            != Some(total)
    {
        return false;
    }
    if let Some(available) = available
        && let Some(used) = total.checked_sub(available)
    {
        out.field("mem.available_bytes", count(available));
        out.field("mem.used_bytes", count(used));
        out.field(
            "mem.used_pct",
            crate::data::percent(used.into(), total.into()),
        );
    }
    true
}

#[cfg(target_os = "linux")]
/// Reads available, cached and dirty memory from the same kernel snapshot.
// // 从同一份内核快照读取可用、缓存和待写回内存。
pub(super) fn linux(out: &mut Snapshot, info: &str) {
    use super::linux::bytes;
    let Some(total) = bytes(info, "MemTotal:") else {
        return;
    };
    if !sample(out, total, bytes(info, "MemAvailable:")) {
        return;
    }
    for (key, name) in [
        ("mem.cached_bytes", "Cached:"),
        ("mem.dirty_bytes", "Dirty:"),
    ] {
        out.field(
            key,
            bytes(info, name).filter(|&n| n <= total).and_then(count),
        );
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    #[test]
    fn available_and_cached_are_distinct_and_checked() {
        let mut out = Snapshot::default();
        out.field("mem.total_bytes", count(4096));
        linux(
            &mut out,
            "MemTotal: 4 kB\nMemAvailable: 3 kB\nCached: 2 kB\nBuffers: 1 kB\nDirty: 0 kB",
        );
        assert_eq!(&*out.fields()["mem.used_pct"], "25");
        assert_eq!(&*out.fields()["mem.cached_bytes"], "2048");
        assert_eq!(&*out.fields()["mem.dirty_bytes"], "0");
        for (total, available) in [(4096, 4097), (8192, 2048)] {
            let mut out = Snapshot::default();
            out.field("mem.total_bytes", count(4096));
            sample(&mut out, total, Some(available));
            assert_eq!(out.fields().len(), 1);
        }
    }
}
