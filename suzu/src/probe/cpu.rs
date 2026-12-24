use crate::data::{Snapshot, count};
use sysinfo::{CpuRefreshKind, System};

/// Collects the machine architecture, processor model and visible CPU topology.
// // 采集机器架构、处理器型号和可见的处理器拓扑。
pub(super) fn collect(out: &mut Snapshot) {
    out.field("cpu.arch", architecture());
    let Ok(mut system) = System::new() else {
        return;
    };
    // 只初始化 CPU 列表，无需等待利用率窗口，也不枚举进程。
    system.refresh_cpu_list(CpuRefreshKind::nothing());
    let cpus = system.cpus();
    if cpus.is_empty() {
        return;
    }
    out.field("cpu.online_threads", count(cpus.len() as u64));
    out.field(
        "cpu.model",
        uniform_model(cpus.iter().map(|cpu| cpu.brand())),
    );
    let cores = physical_cores(cpus.len())
        .filter(|cores| (1..=cpus.len()).contains(cores))
        .and_then(|cores| count(cores as u64));
    out.field("cpu.cores", cores);
}

#[cfg(unix)]
fn architecture() -> Option<String> {
    // 交叉编译或兼容模式下，编译目标不能替代操作系统报告的机器架构。
    Some(
        nix::sys::utsname::uname()
            .ok()?
            .machine()
            .to_str()?
            .to_owned(),
    )
}

#[cfg(not(unix))]
fn architecture() -> Option<String> {
    Some(System::cpu_arch())
}

fn uniform_model<'a>(mut brands: impl Iterator<Item = &'a str>) -> Option<String> {
    let first = brands.next()?.trim();
    (!first.is_empty()
        && !first.eq_ignore_ascii_case("unknown")
        && brands.all(|brand| brand.trim() == first))
    .then(|| first.to_owned())
}

#[cfg(not(target_os = "linux"))]
fn physical_cores(_: usize) -> Option<usize> {
    System::physical_core_count().ok()
}

#[cfg(target_os = "linux")]
fn physical_cores(threads: usize) -> Option<usize> {
    let cpuinfo = std::fs::read_to_string("/proc/cpuinfo").ok()?;
    linux_cores(&cpuinfo, threads)
}

#[cfg(target_os = "linux")]
fn linux_cores(cpuinfo: &str, threads: usize) -> Option<usize> {
    use std::collections::BTreeSet;

    // 物理核编号只在同一插槽内唯一。拓扑缺失时不能用逻辑线程数猜测物理核数。
    let mut processors = BTreeSet::new();
    let mut cores = BTreeSet::new();
    for block in cpuinfo.split("\n\n") {
        let field = |name| {
            block
                .lines()
                .filter_map(|line| line.split_once(':'))
                .find(|(key, _)| key.trim() == name)
                .map(|(_, value)| value.trim())
        };
        let Some(id) = field("processor") else {
            continue;
        };
        if !processors.insert(id.parse::<u32>().ok()?) {
            return None;
        }
        let socket = field("physical id")?.parse::<u32>().ok()?;
        let core = field("core id")?.parse::<u32>().ok()?;
        cores.insert((socket, core));
    }
    (processors.len() == threads).then_some(cores.len())
}

#[cfg(target_os = "linux")]
/// Last CPU and context switch readings for monotonic deltas.
// // 保存计算增量所需的上一轮 CPU 时间和上下文切换计数。
#[derive(Default)]
pub(super) struct Cpu {
    ticks: Option<[u64; 8]>,
    switches: Option<(std::time::Instant, u64)>,
}

#[cfg(target_os = "linux")]
fn ticks(stat: &str) -> Option<[u64; 8]> {
    let mut parts = stat
        .lines()
        .find_map(|s| s.strip_prefix("cpu "))?
        .split_whitespace();
    let mut ticks = [0; 8];
    for t in &mut ticks {
        *t = parts.next()?.parse().ok()?;
    }
    Some(ticks)
}

#[cfg(target_os = "linux")]
impl Cpu {
    /// Computes whole-machine CPU shares and context switches per second.
    // // 计算整机 CPU 时间占比与每秒上下文切换次数。
    pub(super) fn sample(&mut self, out: &mut Snapshot, stat: &str, now: std::time::Instant) {
        use crate::data::{percent, rate};
        let switches = super::linux::number(stat, "ctxt").map(|v| (now, v));
        let last = std::mem::replace(&mut self.switches, switches);
        if let (Some((then, old)), Some((_, new))) = (last, switches)
            && let Some(delta) = new.checked_sub(old)
        {
            out.field(
                "cpu.context_switches_per_s",
                rate(delta.into(), now.duration_since(then)),
            );
        }

        // 先替换基线。任一分项倒退都会使本轮共同分母失效。
        let current = ticks(stat);
        let previous = std::mem::replace(&mut self.ticks, current);
        let (Some(before), Some(after)) = (previous, current) else {
            return;
        };
        let mut delta = [0u128; 8];
        for i in 0..8 {
            let Some(d) = after[i].checked_sub(before[i]) else {
                return;
            };
            delta[i] = d.into();
        }
        let [user, nice, system, _, wait, irq, softirq, steal] = delta;
        let total = delta.iter().sum();
        for (key, value) in [
            ("cpu.used_pct", user + nice + system + irq + softirq),
            ("cpu.user_pct", user),
            ("cpu.system_pct", system),
            ("cpu.iowait_pct", wait),
            ("cpu.steal_pct", steal),
        ] {
            out.field(key, percent(value, total));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_reports_a_single_reliable_model() {
        assert_eq!(
            uniform_model([" A ", "A"].into_iter()).as_deref(),
            Some("A")
        );
        for names in [["A", "B"], ["", ""], ["Unknown", "Unknown"]] {
            assert!(uniform_model(names.into_iter()).is_none());
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn counts_socket_core_pairs_and_rejects_incomplete_topology() {
        let sample = "processor: 0\nphysical id: 0\ncore id: 1\n\n\
                      processor: 2\nphysical id: 0\ncore id: 1\n\n\
                      processor: 3\nphysical id: 1\ncore id: 1";
        assert_eq!(linux_cores(sample, 3), Some(2));
        assert_eq!(linux_cores(sample, 4), None);
        assert_eq!(linux_cores("processor: 0\ncore id: 1", 1), None);
        assert_eq!(
            linux_cores(&sample.replace("processor: 2", "processor: 0"), 3),
            None
        );
    }
}

#[cfg(all(test, target_os = "linux"))]
mod usage_tests {
    use super::*;
    use std::time::{Duration, Instant};
    #[test]
    fn excludes_idle_wait_steal_and_duplicate_guest() {
        let mut cpu = Cpu::default();
        let start = Instant::now();
        let mut read = |s: &str, ms| {
            let mut out = Snapshot::default();
            cpu.sample(&mut out, s, start + Duration::from_millis(ms));
            out
        };
        assert!(read("cpu  0 0 0 0 0 0 0 0\nctxt 3", 0).fields().is_empty());
        let stat = "cpu  10 5 12 40 20 1 2 10 5 2\nctxt 12";
        let out = read(stat, 1500);
        for (key, value) in [
            ("cpu.used_pct", "30"),
            ("cpu.user_pct", "10"),
            ("cpu.system_pct", "12"),
            ("cpu.iowait_pct", "20"),
            ("cpu.steal_pct", "10"),
            ("cpu.context_switches_per_s", "6"),
        ] {
            assert_eq!(out.fields()[key].as_ref(), value);
        }
        assert!(!read(stat, 2000).fields().contains_key("cpu.used_pct"));
        assert!(
            read("cpu  0 0 0 0 0 0 0 0\nctxt 0", 3000)
                .fields()
                .is_empty()
        );
        assert!(read(stat, 4000).fields().contains_key("cpu.used_pct"));
    }
}
