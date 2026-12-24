use crate::data::{Snapshot, decimal};

fn some(info: &str) -> Option<String> {
    let line = info.lines().find_map(|s| s.strip_prefix("some "))?;
    let value = line
        .split_whitespace()
        .find_map(|s| s.strip_prefix("avg300="))?
        .parse::<f64>()
        .ok()?;
    if value > 100.0 {
        return None;
    }
    decimal(value, 2)
}

/// Samples the five-minute partial stall percentage for each resource.
// // 采集各资源最近五分钟内部分任务停顿的百分比。
pub(super) fn sample(out: &mut Snapshot) {
    for (key, path) in [
        ("pressure.cpu_some_pct", "/proc/pressure/cpu"),
        ("pressure.mem_some_pct", "/proc/pressure/memory"),
        ("pressure.io_some_pct", "/proc/pressure/io"),
    ] {
        out.field(key, some(&super::linux::read(path)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selects_only_some_avg300() {
        assert_eq!(
            some("full avg300=99\nsome avg10=1 avg60=2 avg300=3.40 total=123").as_deref(),
            Some("3.4")
        );
        assert_eq!(some("some avg300=100.001"), None);
        assert_eq!(some("full avg300=0"), None);
    }
}
