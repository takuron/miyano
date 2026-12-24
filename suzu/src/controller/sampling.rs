use super::schedule::Schedule;
use crate::data::{Snapshot, SnapshotStore};
use crate::probe;
use std::num::NonZeroU64;
use std::sync::Arc;
use std::time::Duration;

/// Owns the local observation clock and publishes complete snapshots.
// // 管理本地观测时钟，负责发布完整快照。
pub(super) struct Sampling {
    schedule: Schedule,
    store: Arc<SnapshotStore>,
}

impl Sampling {
    /// Collects startup data before any controller can read it.
    // // 在目标控制器读取之前完成启动信息采集。
    pub(super) fn new(interval: NonZeroU64, store: Arc<SnapshotStore>) -> Self {
        store.publish(probe::collect());
        Self {
            schedule: Schedule::new(interval),
            store,
        }
    }

    /// Consumes a local sampling event without changing any Board clock.
    // // 仅消费本地采样事件，不影响各目标时钟。
    pub(super) fn due(&mut self, elapsed: Duration) -> bool {
        self.schedule.due(elapsed)
    }

    /// Returns one observation for all consumers due on this tick.
    // // 为同刻到期的所有使用者提供同一份观测结果。
    pub(super) fn observe(&mut self) -> Arc<Snapshot> {
        // 目前只有启动字段，动态采集接入后在此处完成观测并发布新版本。
        let snapshot = self.store.latest();
        if cfg!(debug_assertions) {
            eprintln!(
                "miyanosuzu: 触发本地采样，本地字段数 {}",
                snapshot.fields().len()
            );
        }
        snapshot
    }
}
