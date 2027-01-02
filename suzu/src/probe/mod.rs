mod agent;
#[cfg(target_os = "linux")]
mod cgroup;
mod cpu;
mod disk;
mod host;
#[cfg(target_os = "linux")]
mod linux;
mod load;
mod memory;
mod network;
pub(crate) use network::list_interfaces;
mod os;
#[cfg(target_os = "linux")]
mod pressure;
/// Reads the optional local status file.
// // 读取可选的本地状态文件。
pub(crate) mod status;
mod swap;

use crate::data::{NetworkOptions, Snapshot, count, ratio};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Single local writer's startup cache and bounded counter baselines.
// // 本地唯一写者的启动缓存和固定轮数的计数基线。
pub(crate) struct Sampler {
    start: Instant,
    startup: Option<Snapshot>,
    sequence: u64,
    network: network::Network,
    disk: disk::Disk,
    #[cfg(target_os = "linux")]
    cpu: cpu::Cpu,
    #[cfg(target_os = "linux")]
    swap: swap::Swap,
    #[cfg(not(target_os = "linux"))]
    system: Option<sysinfo::System>,
}

impl Sampler {
    /// Initializes a local sampler without reading any Board settings.
    // // 初始化本地采样器，不读取任何目标配置。
    pub(crate) fn new(start: Instant, options: NetworkOptions) -> Self {
        Self {
            start,
            startup: None,
            sequence: 0,
            network: network::Network::new(options),
            disk: disk::Disk::default(),
            #[cfg(target_os = "linux")]
            cpu: cpu::Cpu::default(),
            #[cfg(target_os = "linux")]
            swap: swap::Swap::default(),
            #[cfg(not(target_os = "linux"))]
            system: sysinfo::System::new().ok(),
        }
    }

    /// Collects a fresh snapshot, retaining only immutable startup fields.
    // // 构建新快照，只复用启动时的静态字段。
    pub(crate) fn sample(&mut self) -> Snapshot {
        let begin = Instant::now();
        let mut out = self.startup.get_or_insert_with(collect).clone();
        self.sequence = self.sequence.wrapping_add(1);
        host::sample(&mut out);
        load::sample(&mut out);
        #[cfg(target_os = "linux")]
        {
            let stat = linux::read("/proc/stat");
            self.cpu.sample(&mut out, &stat, Instant::now());
            load::tasks(&mut out, &stat);
            let info = linux::read("/proc/meminfo");
            memory::linux(&mut out, &info);
            self.swap.sample(&mut out, &info);
            pressure::sample(&mut out);
            let mounts = linux::read("/proc/self/mountinfo");
            cgroup::sample(&mut out, &mounts);
            self.disk.sample(&mut out, &mounts);
            agent::sample(&mut out);
        }
        #[cfg(not(target_os = "linux"))]
        {
            self.disk.sample(&mut out);
            #[cfg(windows)]
            swap::capacity(&mut out, 0, None);
            if let Some(system) = self.system.as_mut() {
                system.refresh_cpu_usage();
                if self.sequence > 1 && !system.cpus().is_empty() {
                    let usage = system.global_cpu_usage();
                    if usage <= 100.0 {
                        out.field("cpu.used_pct", crate::data::decimal(usage.into(), 2));
                    }
                }
                #[cfg(windows)]
                system.refresh_memory_specifics(sysinfo::MemoryRefreshKind::nothing().with_ram());
                #[cfg(not(windows))]
                {
                    system.refresh_memory();
                    swap::capacity(&mut out, system.total_swap(), Some(system.free_swap()));
                }
                memory::sample(
                    &mut out,
                    system.total_memory(),
                    Some(system.available_memory()),
                );
                agent::sample(&mut out, system);
            }
        }
        self.network.sample(&mut out, self.sequence);
        out.field("agent.healthy", Some("1".into()));
        out.field("agent.uptime_s", count(self.start.elapsed().as_secs()));
        out.field("agent.sampled_at", sample_time(SystemTime::now()));
        out.field(
            "agent.collection_ms",
            ratio(begin.elapsed().as_nanos(), 1_000_000, 3),
        );
        out
    }
}

fn sample_time(now: SystemTime) -> Option<String> {
    let seconds = now.duration_since(UNIX_EPOCH).ok()?.as_secs();
    if seconds == 0 {
        return None;
    }
    count(seconds)
}

/// Attempts all startup probes once, omitting unavailable or invalid values.
// // 启动时尝试所有本机采集项，省略无法取得或无效的值。
fn collect() -> Snapshot {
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
    fn sampled_at_requires_positive_whole_unix_seconds() {
        use std::time::Duration;
        assert!(sample_time(UNIX_EPOCH - Duration::from_secs(1)).is_none());
        assert!(sample_time(UNIX_EPOCH + Duration::from_millis(999)).is_none());
        assert_eq!(
            sample_time(UNIX_EPOCH + Duration::from_millis(1999)).as_deref(),
            Some("1")
        );
    }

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
