use super::linux::{mount, read, unescape};
use crate::data::{Snapshot, count, percent, ratio};
use std::path::{Component, Path, PathBuf};

fn group(mounts: &str, membership: &str) -> Option<PathBuf> {
    let path = Path::new(membership.lines().find_map(|s| s.strip_prefix("0::"))?);
    if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
        return None;
    }
    // 仅解析探针所属组，不能因当前组不可读而退回父组。
    mounts
        .lines()
        .filter_map(mount)
        .filter(|m| m.kind == "cgroup2")
        .find_map(|m| {
            let suffix = path.strip_prefix(unescape(m.root)).ok()?;
            Some(unescape(m.path).join(suffix))
        })
}

fn values(out: &mut Snapshot, cpu: &str, max: &str, current: &str) {
    let mut parts = cpu.split_whitespace();
    let number = |value: &str| value.trim().parse::<u64>().ok();
    if let (Some(quota), Some(period)) =
        (parts.next().and_then(number), parts.next().and_then(number))
    {
        out.field(
            "cgroup.cpu_limit_cores",
            ratio(quota.into(), period.into(), 6),
        );
    }
    let limit = number(max);
    let used = number(current);
    out.field("cgroup.mem_limit_bytes", limit.and_then(count));
    out.field("cgroup.mem_used_bytes", used.and_then(count));
    if let (Some(used), Some(limit)) = (used, limit) {
        out.field("cgroup.mem_used_pct", percent(used.into(), limit.into()));
    }
}

/// Reads explicit limits and current memory usage of the process's v2 group.
// // 读取当前进程所在 v2 组的显式限额及内存计费量。
pub(super) fn sample(out: &mut Snapshot, mounts: &str) {
    if let Some(path) = group(mounts, &read("/proc/self/cgroup")) {
        let read = |name: &str| std::fs::read_to_string(path.join(name)).unwrap_or_default();
        values(
            out,
            &read("cpu.max"),
            &read("memory.max"),
            &read("memory.current"),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn respects_mount_root_and_does_not_escape() {
        let mounts = r"1 0 0:1 /slice /cg\040root rw shared:1 - cgroup2 cgroup rw";
        assert_eq!(
            group(mounts, "0::/slice/unit"),
            Some("/cg root/unit".into())
        );
        assert_eq!(group(mounts, "0::/slice/../other"), None);
        assert_eq!(group(mounts, "0::/different"), None);
    }
    #[test]
    fn skips_unlimited_and_over_limit_percentages() {
        let mut out = Snapshot::default();
        values(&mut out, "max 100000", "max", "150");
        assert_eq!(out.fields().len(), 1);
        values(&mut out, "10000 30000", "100", "150");
        assert_eq!(&*out.fields()["cgroup.cpu_limit_cores"], "0.333333");
        assert!(!out.fields().contains_key("cgroup.mem_used_pct"));
        values(&mut out, "max", "200", "150");
        assert_eq!(&*out.fields()["cgroup.mem_used_pct"], "75");
    }
}
