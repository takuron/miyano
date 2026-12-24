use crate::data::{Snapshot, decimal};

/// Samples raw one, five and fifteen minute load averages.
// // 采集未按核数归一的 1、5、15 分钟平均负载。
pub(super) fn sample(out: &mut Snapshot) {
    #[cfg(target_os = "linux")]
    let values = averages(&super::linux::read("/proc/loadavg"));
    #[cfg(not(target_os = "linux"))]
    let values = sysinfo::System::load_average()
        .ok()
        .map(|avg| [avg.one, avg.five, avg.fifteen]);
    if let Some(values) = values
        && let [Some(a), Some(b), Some(c)] = values.map(|v| decimal(v, 8))
    {
        out.field("load.avg", Some(format!("{a},{b},{c}")));
    }
}

#[cfg(target_os = "linux")]
fn averages(info: &str) -> Option<[f64; 3]> {
    let mut words = info.split_whitespace();
    Some([
        words.next()?.parse().ok()?,
        words.next()?.parse().ok()?,
        words.next()?.parse().ok()?,
    ])
}

#[cfg(target_os = "linux")]
/// Reads instantaneous runnable and blocked task counts.
// // 读取瞬时可运行和阻塞任务数量。
pub(super) fn tasks(out: &mut Snapshot, stat: &str) {
    for (key, name) in [
        ("load.running_tasks", "procs_running"),
        ("load.blocked_tasks", "procs_blocked"),
    ] {
        out.field(
            key,
            super::linux::number(stat, name).and_then(crate::data::count),
        );
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    #[test]
    fn requires_three_complete_load_values() {
        assert_eq!(averages("0.36 0.41 0.28 1/10 30"), Some([0.36, 0.41, 0.28]));
        assert_eq!(averages("0.36 0.41"), None);
        assert_eq!(averages("0.36 - 0.41 0.28"), None);
    }
}
