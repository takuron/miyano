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

    // 同一台设备可以有多个汇报周期，该值只属于当前目标。
    if policy.allows("agent.interval_s")
        && let Some(seconds) = count(interval.get())
    {
        fields.insert("agent.interval_s", seconds.into());
    }
    // 只根据即将发送的字段屏蔽冗余项，不能使用未授权的本地读数。
    super::suppression::suppress_redundant_fields(&mut fields);
    fields
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::report::Template;

    #[test]
    fn default_requires_explicit_grant_for_any_swap_capacity() {
        let mut snapshot = Snapshot::default();
        let key = "swap.total_bytes";
        let policy = Policy::new(Template::Default, Default::default(), Default::default());
        let granted = Policy::new(
            Template::Default,
            [key.to_owned()].into(),
            Default::default(),
        );
        for value in ["0", "1024"] {
            snapshot.field(key, Some(value.into()));
            let fields = report_fields(&policy, NonZeroU64::MIN, &snapshot);
            assert!(!fields.contains_key(key));
            assert_eq!(
                &*report_fields(&granted, NonZeroU64::MIN, &snapshot)[key],
                value
            );
        }
    }

    #[test]
    fn suppression_uses_only_available_authorized_values_per_target() {
        let mut snapshot = Snapshot::default();
        snapshot.field("mem.used_pct", Some("37.5".into()));
        snapshot.field("mem.total_bytes", Some("8".into()));
        snapshot.field("disk.inode_used_pct", Some("20".into()));
        let both = Policy::new(
            Template::None,
            [
                "mem.used_pct".into(),
                "mem.total_bytes".into(),
                "mem.used_bytes".into(),
            ]
            .into(),
            Default::default(),
        );
        let excluded = Policy::new(
            Template::All,
            Default::default(),
            ["mem.used_bytes".into()].into(),
        );
        let interval = NonZeroU64::MIN;
        assert!(report_fields(&both, interval, &snapshot).contains_key("mem.used_pct"));

        snapshot.field("mem.used_bytes", Some("3".into()));
        let selected = report_fields(&both, interval, &snapshot);
        assert_eq!(
            selected,
            Fields::from([
                ("mem.total_bytes", "8".into()),
                ("mem.used_bytes", "3".into()),
            ])
        );
        let partial = report_fields(&excluded, interval, &snapshot);
        assert_eq!(&*partial["mem.used_pct"], "37.5");
        assert!(!partial.contains_key("mem.used_bytes"));
        assert_eq!(&*partial["disk.inode_used_pct"], "20");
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
        assert_eq!(&*full["system.hostname"], "test-host");
        assert_eq!(&*full["cpu.used_pct"], "0");
        assert_eq!(&*full["agent.interval_s"], "90");
        let selected = report_fields(&custom, NonZeroU64::new(300).unwrap(), &snapshot);
        assert_eq!(&*selected["agent.interval_s"], "300");
        assert!(!selected.contains_key("cpu.used_pct"));
        assert_eq!(&*selected["os.family"], "linux");
        assert!(Arc::ptr_eq(
            &selected["system.hostname"],
            &snapshot.fields()["system.hostname"]
        ));
        assert!(!snapshot.fields().contains_key("agent.interval_s"));
    }
}
