mod board;
mod config;
mod data;
mod probe;

use std::num::NonZeroU64;
use std::process::ExitCode;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

fn main() -> ExitCode {
    match config::load() {
        Ok(config) => {
            let store = Arc::new(data::SnapshotStore::default());
            store.publish(probe::collect());
            run(config, store)
        }
        Err(error) => {
            eprintln!("miyanosuzu: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run(config: config::Config, store: Arc<data::SnapshotStore>) -> ! {
    if cfg!(debug_assertions) {
        eprintln!("miyanosuzu: 已加载 {} 个上报目标", config.boards.len());
    }
    let start = Instant::now();
    let mut schedule = Schedule {
        interval: config.interval,
        last_period: None,
    };

    loop {
        if schedule.due(start.elapsed()) {
            sample(&store);
        }

        // 探测结束后重新读钟，只休眠到启动以来的下一个整秒，避免逐轮累积耗时。
        thread::sleep(until_next_tick(start.elapsed()));
    }
}

fn until_next_tick(elapsed: Duration) -> Duration {
    Duration::from_secs(1) - Duration::from_nanos(elapsed.subsec_nanos().into())
}

struct Schedule {
    interval: NonZeroU64,
    last_period: Option<u64>,
}

impl Schedule {
    fn due(&mut self, elapsed: Duration) -> bool {
        // 第 0 个周期立即触发。唤醒延迟时直接进入当前周期，不补跑历史采样。
        let period = elapsed.as_secs() / self.interval;
        if self.last_period == Some(period) {
            return false;
        }
        self.last_period = Some(period);
        true
    }
}

fn sample(store: &data::SnapshotStore) {
    // 暂无动态指标，复用启动快照，不重复读取系统或发布相同数据。
    if cfg!(debug_assertions) {
        eprintln!(
            "miyanosuzu: 触发本地采样，本地字段数 {}",
            store.latest().fields().len()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_at_start_and_on_period_boundaries() {
        let mut schedule = Schedule {
            interval: NonZeroU64::new(3).unwrap(),
            last_period: None,
        };
        let ticks: Vec<_> = (0..=10)
            .filter(|&sec| schedule.due(Duration::from_secs(sec)))
            .collect();
        assert_eq!(ticks, [0, 3, 6, 9]);
    }

    #[test]
    fn late_wakeup_skips_missed_periods_without_shifting_phase() {
        let mut schedule = Schedule {
            interval: NonZeroU64::new(10).unwrap(),
            last_period: None,
        };
        assert!(schedule.due(Duration::ZERO));
        assert!(schedule.due(Duration::from_millis(37_500)));
        assert!(!schedule.due(Duration::from_millis(39_999)));
        assert!(schedule.due(Duration::from_secs(40)));
    }

    #[test]
    fn one_second_period_and_work_time_compensation() {
        let mut schedule = Schedule {
            interval: NonZeroU64::MIN,
            last_period: None,
        };
        assert!(schedule.due(Duration::ZERO));
        assert_eq!(until_next_tick(Duration::ZERO), Duration::from_secs(1));
        let elapsed = Duration::from_millis(250);
        assert!(!schedule.due(elapsed));
        assert_eq!(until_next_tick(elapsed), Duration::from_millis(750));
        assert!(schedule.due(elapsed + until_next_tick(elapsed)));
    }
}
