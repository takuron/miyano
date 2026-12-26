use std::num::NonZeroU64;
use std::sync::Arc;

use super::Policy;
use crate::data::{Fields, Snapshot, count};

/// Selects fields for one new Report without changing local observations.
// // 为单个目标的新 Report 选取字段，不修改本地观测结果。
pub(crate) fn report_fields(policy: &Policy, interval: NonZeroU64, snapshot: &Snapshot) -> Fields {
    // 连接任务只需传入已取得的快照，无需持锁或取得写权限。
    let mut fields: Fields = snapshot
        .fields()
        .iter()
        .filter(|(key, _)| policy.allows(key))
        .map(|(&key, value)| (key, Arc::clone(value)))
        .collect();

    if policy.share_empty_swap()
        && snapshot
            .fields()
            .get("swap.total_bytes")
            .is_some_and(|v| v.as_ref() == "0")
    {
        fields.insert("swap.total_bytes", "0".into());
    }

    // 同一台设备可以有多个汇报周期，该值只属于当前目标。
    if policy.allows("agent.interval_s")
        && let Some(seconds) = count(interval.get())
    {
        fields.insert("agent.interval_s", seconds.into());
    }
    fields
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::report::Template;

    #[test]
    fn default_only_shares_zero_swap_when_not_excluded() {
        let mut snapshot = Snapshot::default();
        let key = "swap.total_bytes";
        let policy = Policy::new(Template::Default, Default::default(), Default::default());
        let excluded = Policy::new(
            Template::Default,
            Default::default(),
            [key.to_owned()].into(),
        );
        for value in ["0", "1024"] {
            snapshot.field(key, Some(value.into()));
            let fields = report_fields(&policy, NonZeroU64::MIN, &snapshot);
            assert_eq!(fields.contains_key(key), value == "0");
            assert!(!report_fields(&excluded, NonZeroU64::MIN, &snapshot).contains_key(key));
        }
    }

    #[test]
    fn targets_filter_the_same_snapshot_independently() {
        let mut snapshot = Snapshot::default();
        snapshot.field("os.family", Some("linux".into()));
        snapshot.field("system.hostname", Some("test-host".into()));
        snapshot.field("cpu.used_pct", Some("0".into()));
        let none = Policy::new(Template::None, Default::default(), Default::default());
        let all = Policy::new(Template::All, Default::default(), Default::default());
        let custom = Policy::new(
            Template::Default,
            ["system.hostname".into(), "agent.interval_s".into()].into(),
            ["cpu.used_pct".into()].into(),
        );
        let interval = NonZeroU64::new(90).unwrap();
        assert!(report_fields(&none, interval, &snapshot).is_empty());
        let full = report_fields(&all, interval, &snapshot);
        assert!(!full.contains_key("system.hostname"));
        assert_eq!(&*full["cpu.used_pct"], "0");
        assert_eq!(&*full["agent.interval_s"], "90");
        let selected = report_fields(&custom, NonZeroU64::new(300).unwrap(), &snapshot);
        assert_eq!(&*selected["agent.interval_s"], "300");
        assert!(!selected.contains_key("cpu.used_pct"));
        assert!(!selected.contains_key("os.family"));
        assert!(Arc::ptr_eq(
            &selected["system.hostname"],
            &snapshot.fields()["system.hostname"]
        ));
        assert!(!snapshot.fields().contains_key("agent.interval_s"));
    }
}
