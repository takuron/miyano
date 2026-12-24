use super::schedule::Schedule;
use crate::config::BoardSettings;
use crate::data::{Fields, Snapshot};
use crate::report;
use std::time::Duration;

/// Keeps the reporting clock and latest field selection for one target.
// // 单个目标的汇报时钟及最近一次筛选出的字段。
pub(super) struct BoardController {
    settings: BoardSettings,
    schedule: Schedule,
    latest: Option<Fields>,
}

impl BoardController {
    /// Starts this target's clock independently of local sampling.
    // // 创建独立于本地采样周期的目标时钟。
    pub(super) fn new(settings: BoardSettings) -> Self {
        Self {
            schedule: Schedule::new(settings.report_interval),
            settings,
            latest: None,
        }
    }

    /// Exposes the last prepared selection to controller tests.
    // // 供控制器测试检查最近一次准备的目标字段。
    #[cfg(test)]
    pub(super) fn latest(&self) -> &Fields {
        self.latest.as_ref().unwrap()
    }

    /// Consumes this target's next due event, skipping missed periods.
    // // 消费该目标的到期事件，跳过错过的周期。
    pub(super) fn due(&mut self, elapsed: Duration) -> bool {
        self.schedule.due(elapsed)
    }

    /// Prepares only the latest selection, without starting network I/O.
    // // 只准备最近一次筛选的字段，不发起网络请求。
    pub(super) fn prepare(&mut self, snapshot: &Snapshot) {
        self.latest = Some(report::report_fields(
            &self.settings.policy,
            self.settings.report_interval,
            snapshot,
        ));
    }
}
