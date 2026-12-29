use super::schedule::Schedule;
use crate::data::{NetworkOptions, SnapshotStore, Status};
use crate::probe;
use std::num::NonZeroU64;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Owns the local observation clock and publishes complete snapshots.
// // 管理本地观测时钟，负责发布完整快照。
pub(super) struct Sampling {
    schedule: Schedule,
    sampler: probe::Sampler,
    status_file: Option<PathBuf>,
    ready: bool,
    warned: bool,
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
        status_file: Option<PathBuf>,
        store: Arc<SnapshotStore>,
        started: Instant,
    ) -> Self {
        Self {
            schedule: Schedule::new(interval),
            status_file,
            ready: false,
            warned: false,
            sampler: probe::Sampler::new(started, network),
            store,
        }
    }

    /// Exposes the store for new reports only after a successful sample.
    // // 最近一轮采样成功后才允许用缓存生成新报告。
    pub(super) fn report_store(&self) -> Option<&SnapshotStore> {
        self.ready.then_some(&self.store)
    }

    /// Returns true only after a due snapshot has been published.
    // // 仅在本地采样到期且新快照已发布后返回真。
    pub(super) fn tick(&mut self, elapsed: Duration) -> bool {
        if !self.schedule.due(elapsed) {
            return false;
        }
        // 先读状态，读取失败时不推进指标基线，也不允许用上次的声明生成新报告。
        let declaration = match self
            .status_file
            .as_deref()
            .map(probe::status::read)
            .transpose()
        {
            Ok(Some(None)) => {
                if !self.warned {
                    eprintln!("Invalid status file. Reporting degraded status.");
                }
                self.warned = true;
                Some((Status::Degraded, Some("Invalid server status file.".into())))
            }
            Ok(value) => {
                self.warned = false;
                value.flatten()
            }
            Err(error) => {
                self.ready = false;
                if !self.warned {
                    eprintln!(
                        "Cannot read status file ({:?}). Skipping sample.",
                        error.kind()
                    );
                }
                self.warned = true;
                return false;
            }
        };
        let mut snapshot = self.sampler.sample();
        if let Some((status, message)) = declaration {
            snapshot.status = status;
            snapshot.field("message", message);
        }
        self.store.publish(snapshot);
        self.ready = true;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn status_is_refreshed_only_on_ticks_and_io_failure_blocks_stale_reports() {
        use crate::data::Status;
        use std::fs;

        let dir = std::env::temp_dir().join(format!("suzu-status-{}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        let file = dir.join("status.json");
        let store = Arc::new(SnapshotStore::default());
        let mut sampling = Sampling::new(
            NonZeroU64::new(2).unwrap(),
            NetworkOptions::default(),
            Some(file.clone()),
            store.clone(),
            Instant::now(),
        );
        fs::write(&file, r#"{"status":0,"message":"planned","version":1}"#).unwrap();
        assert!(sampling.tick(Duration::ZERO));
        let first = store.latest();
        assert_eq!(first.status, Status::Offline);
        assert_eq!(&*first.fields()["message"], "planned");
        fs::write(&file, r#"{"version":2,"status":8,"message":"private"}"#).unwrap();
        assert!(!sampling.tick(Duration::from_secs(1)));
        assert!(Arc::ptr_eq(&first, &store.latest()));
        assert!(sampling.tick(Duration::from_secs(2)));
        assert!(sampling.warned);
        let degraded = store.latest();
        assert_eq!(degraded.status, Status::Degraded);
        assert_eq!(
            &*degraded.fields()["message"],
            "Invalid server status file."
        );
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        assert!(!sampling.tick(Duration::from_secs(4)));
        assert!(sampling.report_store().is_none());
        assert!(Arc::ptr_eq(&degraded, &store.latest()));
        fs::remove_dir(&file).unwrap();
        fs::write(&file, r#"{"version":1,"status":8}"#).unwrap();
        assert!(sampling.tick(Duration::from_secs(6)));
        assert!(!sampling.warned);
        let recovered = sampling.report_store().unwrap().latest();
        assert_eq!(recovered.status, Status::Normal);
        assert!(!recovered.fields().contains_key("message"));
        fs::remove_file(&file).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn publishes_only_on_local_ticks_without_targets() {
        let store = Arc::new(SnapshotStore::default());
        let mut sampling = Sampling::new(
            NonZeroU64::new(7).unwrap(),
            NetworkOptions::default(),
            None,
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
