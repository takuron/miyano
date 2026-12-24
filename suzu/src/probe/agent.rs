use crate::data::Snapshot;

/// Collects the version of this executable.
// // 采集当前可执行文件的软件版本。
pub(super) fn collect(out: &mut Snapshot) {
    out.field("agent.version", Some(env!("CARGO_PKG_VERSION").into()));
}

#[cfg(target_os = "linux")]
/// Reads only this process's resident memory and thread count.
// // 仅读取本进程的常驻内存和线程数。
pub(super) fn sample(out: &mut Snapshot) {
    use super::linux::{bytes, number, read};
    use crate::data::count;
    let info = read("/proc/self/status");
    out.field("agent.rss_bytes", bytes(&info, "VmRSS:").and_then(count));
    out.field("agent.threads", number(&info, "Threads:").and_then(count));
}

#[cfg(not(target_os = "linux"))]
/// Refreshes resident memory for the current process only.
// // 仅刷新当前进程的常驻内存。
pub(super) fn sample(out: &mut Snapshot, system: &mut sysinfo::System) {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate};
    let pid = Pid::from_u32(std::process::id());
    if system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing().with_memory(),
    ) == 1
        && let Some(process) = system.process(pid)
    {
        out.field("agent.rss_bytes", crate::data::count(process.memory()));
    }
}
