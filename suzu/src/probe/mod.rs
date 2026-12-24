mod agent;
mod cpu;
mod host;
mod memory;
mod os;

use crate::data::Snapshot;

/// Attempts all startup probes once, omitting unavailable or invalid values.
// // 启动时尝试所有本机采集项，省略无法取得或无效的值。
pub(super) fn collect() -> Snapshot {
    let mut snapshot = Snapshot::default();
    os::collect(&mut snapshot);
    host::collect(&mut snapshot);
    cpu::collect(&mut snapshot);
    memory::collect(&mut snapshot);
    agent::collect(&mut snapshot);
    snapshot
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data::valid_text;

    #[test]
    fn startup_reads_local_fields_without_any_board() {
        let snapshot = collect();
        let fields = snapshot.fields();
        assert_eq!(&*fields["agent.version"], env!("CARGO_PKG_VERSION"));
        assert!(!fields.contains_key("agent.interval_s"));
        if let Ok(host) = sysinfo::System::host_name()
            && valid_text(&host)
        {
            assert!(
                fields
                    .get("system.hostname")
                    .is_some_and(|v| v.as_ref() == host)
            );
        }
        assert!(fields.contains_key("os.family"));
        assert!(fields.contains_key("cpu.arch"));
        assert!(fields.values().all(|v| valid_text(v)));
        #[cfg(target_os = "linux")]
        {
            // 只比对本机可读的来源，不在断言中打印真实设备值。
            if let Ok(release) = std::fs::read_to_string("/proc/sys/kernel/osrelease") {
                assert!(
                    fields
                        .get("os.kernel")
                        .is_some_and(|v| v.as_ref() == release.trim())
                );
            }
            if let Ok(info) = std::fs::read_to_string("/proc/meminfo")
                && let Some(kib) = info
                    .lines()
                    .find_map(|line| line.strip_prefix("MemTotal:"))
                    .and_then(|value| value.split_whitespace().next()?.parse::<u64>().ok())
            {
                assert!(
                    fields
                        .get("mem.total_bytes")
                        .is_some_and(|v| v.as_ref() == (kib * 1024).to_string())
                );
            }
        }
    }
}
