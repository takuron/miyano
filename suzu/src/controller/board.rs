use super::schedule::Schedule;
use crate::config::BoardSettings;
#[cfg(test)]
use crate::data::Fields;
use crate::data::Snapshot;
use crate::report::{self, Policy};
use std::{num::NonZeroU64, time::Duration};
use tokio::{runtime::Runtime, sync::watch};

/// Drives one reporting clock and publishes only authorized fields.
// // 驱动一个目标的汇报时钟，仅发布已授权的字段。
pub(super) struct BoardController {
    policy: Policy,
    interval: NonZeroU64,
    schedule: Schedule,
    last: Option<u64>,
    latest: watch::Sender<Option<super::worker::Prepared>>,
}

impl BoardController {
    fn new(interval: NonZeroU64, policy: Policy) -> Self {
        Self {
            interval,
            policy,
            schedule: Schedule::new(interval),
            last: None,
            latest: watch::channel(None).0,
        }
    }

    /// Starts one independent delivery task on the shared network runtime.
    // // 在共享网络运行时上启动独立投递任务。
    pub(super) fn start(settings: BoardSettings, runtime: &Runtime, index: usize) -> Self {
        let board = Self::new(settings.report_interval, settings.policy);
        let input = board.latest.subscribe();
        runtime.spawn(async move {
            if super::worker::run(index, settings.endpoint, input)
                .await
                .is_err()
            {
                eprintln!(
                    "Board {index}: Reporting stopped, check endpoint, credentials and clock"
                );
            }
        });
        board
    }

    /// Returns the next report deadline relative to startup.
    // // 返回相对于启动时刻的下一次汇报期限。
    pub(super) fn next(&self, elapsed: Duration, at: u64) -> Duration {
        let earliest = self
            .last
            .map(|last| last.saturating_add(60).saturating_sub(at))
            .unwrap_or_default();
        self.schedule
            .next()
            .max(elapsed.saturating_add(Duration::from_secs(earliest.min(60))))
    }

    /// Consumes one due event, skipping missed periods.
    // // 消费一次到期事件，跳过错过的周期。
    pub(super) fn due(&mut self, elapsed: Duration, at: u64) -> bool {
        // 采集耗时和整秒取整可能使相邻两次仅差 59 秒，推迟一拍再消费到期事件。
        self.last.is_none_or(|last| at.saturating_sub(last) >= 60) && self.schedule.due(elapsed)
    }

    /// Selects fields for a new report without blocking on network I/O.
    // // 为新报告筛选字段，不等待网络操作。
    pub(super) fn prepare(&mut self, snapshot: &Snapshot, at: u64) {
        self.last = Some(at);
        let fields = report::report_fields(&self.policy, self.interval, snapshot);
        self.latest.send_replace(Some((
            at,
            snapshot.status,
            fields,
            report::Reading::select(&self.policy, snapshot.traffic),
        )));
    }

    #[cfg(test)]
    /// Creates a test clock without starting a network task.
    // // 构造不启动网络任务的测试时钟。
    pub(super) fn test_clock(interval: NonZeroU64, policy: Policy) -> Self {
        Self::new(interval, policy)
    }

    #[cfg(test)]
    /// Returns the latest selected fields for tests.
    // // 返回最近筛选的字段供测试使用。
    pub(super) fn latest(&self) -> Fields {
        self.latest.borrow().as_ref().unwrap().2.clone()
    }
}
