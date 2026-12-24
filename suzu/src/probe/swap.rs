use crate::data::{Snapshot, count, percent};

/// Records swap capacity and whether rate sampling is meaningful.
// // 写入交换空间容量，返回本次是否适合采集换页速率。
pub(super) fn capacity(out: &mut Snapshot, total: u64, free: Option<u64>) -> bool {
    out.field("swap.total_bytes", count(total));
    if total == 0 {
        return false;
    }
    if let Some(free) = free
        && let Some(used) = total.checked_sub(free)
    {
        out.field("swap.used_bytes", count(used));
        out.field("swap.available_bytes", count(free));
        out.field("swap.used_pct", percent(used.into(), total.into()));
    }
    true
}

#[cfg(target_os = "linux")]
/// Tracks one pair of swap page counters and the active swap size.
// // 维护最近一对换页计数及当时的交换空间大小。
#[derive(Default)]
pub(super) struct Swap {
    previous: Option<(std::time::Instant, u64, [Option<u64>; 2])>,
}

#[cfg(target_os = "linux")]
impl Swap {
    /// Samples page activity using the native page size and monotonic time.
    // // 使用本机页大小和单调时钟采集换页活动。
    pub(super) fn sample(&mut self, out: &mut Snapshot, info: &str) {
        use super::linux::{bytes, number, read};
        use nix::unistd::{SysconfVar, sysconf};

        let Some(total) = bytes(info, "SwapTotal:") else {
            self.previous = None;
            return;
        };
        if !capacity(out, total, bytes(info, "SwapFree:")) {
            self.previous = None;
            return;
        }
        let Some(page) = sysconf(SysconfVar::PAGE_SIZE)
            .ok()
            .flatten()
            .filter(|&s| s > 0)
        else {
            self.previous = None;
            return;
        };
        let vm = read("/proc/vmstat");
        let now = std::time::Instant::now();
        let pages = ["pswpin", "pswpout"].map(|k| number(&vm, k));
        self.update(out, now, total, page as u64, pages);
    }

    fn update(
        &mut self,
        out: &mut Snapshot,
        now: std::time::Instant,
        total: u64,
        page: u64,
        pages: [Option<u64>; 2],
    ) {
        let previous = self.previous.replace((now, total, pages));
        if let Some((then, old_total, old)) = previous
            && old_total == total
        {
            for (i, key) in ["swap.in_bytes_per_s", "swap.out_bytes_per_s"]
                .into_iter()
                .enumerate()
            {
                if let (Some(n), Some(p)) = (pages[i], old[i])
                    && let Some(delta) = n.checked_sub(p)
                {
                    out.field(
                        key,
                        crate::data::rate(delta as u128 * page as u128, now.duration_since(then)),
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "linux")]
    #[test]
    fn rates_follow_page_size_elapsed_time_and_reset() {
        let mut swap = Swap::default();
        let start = std::time::Instant::now();
        let mut read = |sec, total, pages| {
            let mut out = Snapshot::default();
            swap.update(
                &mut out,
                start + std::time::Duration::from_secs(sec),
                total,
                16384,
                pages,
            );
            out
        };
        assert!(read(0, 100, [Some(1), Some(9)]).fields().is_empty());
        let out = read(2, 100, [Some(4), Some(8)]);
        assert_eq!(out.fields()["swap.in_bytes_per_s"].as_ref(), "24576");
        assert!(!out.fields().contains_key("swap.out_bytes_per_s"));
        assert!(read(3, 200, [Some(6), Some(10)]).fields().is_empty());
    }

    #[test]
    fn zero_total_has_no_usage_or_rates() {
        let mut out = Snapshot::default();
        assert!(!capacity(&mut out, 0, Some(0)));
        assert_eq!(out.fields().len(), 1);
        assert_eq!(&*out.fields()["swap.total_bytes"], "0");
        assert!(capacity(&mut out, 100, Some(20)));
        assert_eq!(&*out.fields()["swap.used_pct"], "80");
    }
}
