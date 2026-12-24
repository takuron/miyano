use std::sync::{Arc, RwLock};

use super::Snapshot;

/// In-process storage for the latest complete snapshot.
// // 在进程内保存最近一份完整快照。
#[derive(Default)]
pub(crate) struct SnapshotStore {
    current: RwLock<Arc<Snapshot>>,
}

impl SnapshotStore {
    /// Publishes a complete snapshot without invalidating existing readers.
    // // 整体发布已完成的快照，已有读者可继续使用原版本。
    pub(crate) fn publish(&self, snapshot: Snapshot) {
        let next = Arc::new(snapshot);
        // 锁内只替换不可变引用，即使曾发生中毒，槽中也始终是一份完整快照。
        let previous = {
            let mut current = self.current.write().unwrap_or_else(|e| e.into_inner());
            std::mem::replace(&mut *current, next)
        };
        drop(previous);
    }

    /// Pins one snapshot and releases the read lock before returning.
    // // 取得一份稳定的快照引用，返回前释放读锁。
    pub(crate) fn latest(&self) -> Arc<Snapshot> {
        let current = self.current.read().unwrap_or_else(|e| e.into_inner());
        Arc::clone(&current)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slow_readers_keep_their_generation_without_blocking_publish() {
        let store = Arc::new(SnapshotStore::default());
        let mut first = Snapshot::default();
        first.field("os.version", Some("24.04".into()));
        first.field("cpu.model", Some("test".into()));
        store.publish(first);
        let old = store.latest();
        assert!(store.current.try_write().is_ok());
        let writer = Arc::clone(&store);
        std::thread::spawn(move || {
            let mut next = Snapshot::default();
            next.field("os.version", Some("26.04".into()));
            writer.publish(next);
        })
        .join()
        .unwrap();
        assert_eq!(&*old.fields()["os.version"], "24.04");
        let latest = store.latest();
        assert_eq!(&*latest.fields()["os.version"], "26.04");
        assert!(!latest.fields().contains_key("cpu.model"));
        assert!(Arc::ptr_eq(&latest, &store.latest()));
    }
}
