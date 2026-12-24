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
