use std::sync::Arc;

use crate::config::Board;
use crate::data::{Fields, Snapshot, count};

/// Selects fields for one new Report without changing local observations.
// // 为单个目标的新 Report 选取字段，不修改本地观测结果。
#[cfg_attr(not(test), expect(dead_code, reason = "等待 Board 连接任务接入"))]
pub(super) fn report_fields(board: &Board, snapshot: &Snapshot) -> Fields {
    // 连接任务只需传入已取得的快照，无需持锁或取得写权限。
    let mut fields: Fields = snapshot
        .fields()
        .iter()
        .filter(|(key, _)| board.allows(key))
        .map(|(&key, value)| (key, Arc::clone(value)))
        .collect();

    // 同一台设备可以有多个汇报周期，该值只属于当前目标。
    if board.allows("agent.interval_s")
        && let Some(seconds) = count(board.report_interval_secs)
    {
        fields.insert("agent.interval_s", seconds.into());
    }
    fields
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{config, data::SnapshotStore, probe};

    #[test]
    fn policies_apply_only_to_the_outgoing_view() {
        let config = config::parse(
            r#"
            config_version = 1
            [[boards]]
            permissions = "none"
            [[boards]]
            [[boards]]
            permissions = "all"
            report_interval_secs = 90
            [[boards]]
            whitelist = ["agent.interval_s", "os.family", "system.hostname"]
            blacklist = ["os.family"]
            [[boards]]
            permissions = "all"
            whitelist = ["system.hostname"]
            blacklist = ["system.hostname", "agent.interval_s"]
        "#,
        )
        .unwrap();
        let store = SnapshotStore::default();
        store.publish(probe::collect());
        let original = store.latest();
        let [none, default, all, custom, blocked] = config.boards.as_slice() else {
            panic!()
        };
        assert!(report_fields(none, &original).is_empty());
        assert!(report_fields(default, &original).is_empty());
        let full = report_fields(all, &original);
        assert!(!full.contains_key("system.hostname"));
        assert!(full.contains_key("os.family"));
        assert_eq!(&*full["agent.interval_s"], "90");
        let selected = report_fields(custom, &original);
        assert_eq!(&*selected["agent.interval_s"], "300");
        assert!(!selected.contains_key("os.family"));
        assert!(selected.get("system.hostname") == original.fields().get("system.hostname"));
        let blocked = report_fields(blocked, &original);
        assert!(!blocked.contains_key("system.hostname"));
        assert!(!blocked.contains_key("agent.interval_s"));
        assert!(Arc::ptr_eq(&original, &store.latest()));
        assert!(!original.fields().contains_key("agent.interval_s"));
    }
}
