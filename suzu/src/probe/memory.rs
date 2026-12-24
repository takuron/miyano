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
