use super::schedule::Schedule;
use crate::data::{NetworkOptions, SnapshotStore};
use crate::probe;
use std::num::NonZeroU64;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Owns the local observation clock and publishes complete snapshots.
// // 管理本地观测时钟，负责发布完整快照。
pub(super) struct Sampling {
    schedule: Schedule,
    sampler: probe::Sampler,
    store: Arc<SnapshotStore>,
}

impl Sampling {
    /// Returns the next observation deadline relative to startup.
    // // 返回相对启动时刻的下一次采样期限。
    pub(super) fn next(&self) -> Duration {
        self.schedule.next()
    }

    /// Sets up the local clock and sampling state without doing any I/O.
    // // 初始化本地时钟和采集状态，首次到期时再读取指标。
    pub(super) fn new(
        interval: NonZeroU64,
        network: NetworkOptions,
        store: Arc<SnapshotStore>,
        started: Instant,
    ) -> Self {
        Self {
            schedule: Schedule::new(interval),
            sampler: probe::Sampler::new(started, network),
            store,
        }
    }

    /// Returns true only after a due snapshot has been published.
    // // 仅在本地采样到期且新快照已发布后返回真。
    pub(super) fn tick(&mut self, elapsed: Duration) -> bool {
        if !self.schedule.due(elapsed) {
            return false;
        }
        self.store.publish(self.sampler.sample());
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn publishes_only_on_local_ticks_without_targets() {
        let store = Arc::new(SnapshotStore::default());
        let mut sampling = Sampling::new(
            NonZeroU64::new(7).unwrap(),
            NetworkOptions::default(),
            store.clone(),
            Instant::now(),
        );
        assert!(sampling.tick(Duration::ZERO));
        let first = store.latest();
        assert_eq!(first.fields()["agent.healthy"].as_ref(), "1");
        assert!(first.fields().contains_key("agent.sampled_at"));
        assert!(first.fields().contains_key("agent.collection_ms"));
        assert!(!first.fields().contains_key("cpu.used_pct"));
        assert!(!first.fields().contains_key("net.tx_bytes_per_s"));
        assert!(!first.fields().contains_key("disk.read_iops"));
        assert!(!sampling.tick(Duration::from_secs(6)));
        assert!(Arc::ptr_eq(&first, &store.latest()));
        assert!(sampling.tick(Duration::from_secs(7)));
        let next = store.latest();
        assert!(!Arc::ptr_eq(&first, &next));
        assert!(Arc::ptr_eq(
            &first.fields()["agent.version"],
            &next.fields()["agent.version"]
        ));
        for key in [
            "net.window_start",
            "net.tx_bytes",
            "agent.interval_s",
            "response_ms",
            "message",
            "reported_at",
        ] {
            assert!(!next.fields().contains_key(key));
        }
    }
}
