use std::num::NonZeroU64;
use std::time::Duration;

/// Monotonic periodic schedule anchored at startup.
// // 以启动时刻为基准的单调周期调度器。
pub(super) struct Schedule {
    interval: NonZeroU64,
    last_period: Option<u64>,
}

impl Schedule {
    /// Starts with an immediately due first period.
    // // 第一个周期立即到期。
    pub(super) fn new(interval: NonZeroU64) -> Self {
        Self {
            interval,
            last_period: None,
        }
    }

    /// Returns the next deadline relative to startup.
    // // 返回下一次到期时刻相对启动的时长。
    pub(super) fn next(&self) -> Duration {
        let period = self.last_period.map_or(0, |n| n.saturating_add(1));
        Duration::from_secs(period.saturating_mul(self.interval.get()))
    }

    /// Consumes at most one due event for the elapsed time since startup.
    // // 按启动后的经过时间判断到期情况，至多消费一次事件。
    pub(super) fn due(&mut self, elapsed: Duration) -> bool {
        // 第 0 个周期立即触发。唤醒延迟时直接进入当前周期，不补跑历史采样。
        let period = elapsed.as_secs() / self.interval;
        if self.last_period == Some(period) {
            return false;
        }
        self.last_period = Some(period);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_at_start_and_on_period_boundaries() {
        let mut schedule = Schedule::new(NonZeroU64::new(3).unwrap());
        let ticks: Vec<_> = (0..=10)
            .filter(|&sec| schedule.due(Duration::from_secs(sec)))
            .collect();
        assert_eq!(ticks, [0, 3, 6, 9]);
    }

    #[test]
    fn late_wakeup_skips_missed_periods_without_shifting_phase() {
        let mut schedule = Schedule::new(NonZeroU64::new(10).unwrap());
        assert!(schedule.due(Duration::ZERO));
        assert!(schedule.due(Duration::from_millis(37_500)));
        assert!(!schedule.due(Duration::from_millis(39_999)));
        assert!(schedule.due(Duration::from_secs(40)));
    }

    #[test]
    fn one_second_period_and_work_time_compensation() {
        let mut schedule = Schedule::new(NonZeroU64::MIN);
        assert!(schedule.due(Duration::ZERO));
        assert_eq!(schedule.next(), Duration::from_secs(1));
        let elapsed = Duration::from_millis(250);
        assert!(!schedule.due(elapsed));
        assert_eq!(schedule.next() - elapsed, Duration::from_millis(750));
        assert!(schedule.due(schedule.next()));
    }
}
