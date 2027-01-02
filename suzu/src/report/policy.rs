use std::collections::BTreeSet;

use Level::{L0, L1, L2};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Level {
    L0,
    L1,
    L2,
}

// 仅登记已实现的 Report 字段，按键名排序，供各目标共用并二分查找。
const FIELD_LEVELS: &[(&str, Level)] = &[
    ("agent.collection_ms", L1),
    ("agent.healthy", L0),
    ("agent.interval_s", L1),
    ("agent.rss_bytes", L1),
    ("agent.sampled_at", L1),
    ("agent.threads", L1),
    ("agent.uptime_s", L1),
    ("agent.version", L1),
    ("cgroup.cpu_limit_cores", L1),
    ("cgroup.mem_limit_bytes", L1),
    ("cgroup.mem_used_bytes", L1),
    ("cgroup.mem_used_pct", L1),
    ("cpu.arch", L0),
    ("cpu.context_switches_per_s", L1),
    ("cpu.cores", L1),
    ("cpu.iowait_pct", L1),
    ("cpu.model", L1),
    ("cpu.online_threads", L1),
    ("cpu.steal_pct", L1),
    ("cpu.system_pct", L1),
    ("cpu.used_pct", L0),
    ("cpu.user_pct", L1),
    ("disk.available_bytes", L1),
    ("disk.await_ms", L1),
    ("disk.inode_used_pct", L0),
    ("disk.read_bytes_per_s", L1),
    ("disk.read_iops", L1),
    ("disk.total_bytes", L1),
    ("disk.used_bytes", L1),
    ("disk.used_pct", L0),
    ("disk.write_bytes_per_s", L1),
    ("disk.write_iops", L1),
    ("load.avg", L1),
    ("load.blocked_tasks", L1),
    ("load.running_tasks", L1),
    ("mem.available_bytes", L1),
    ("mem.cached_bytes", L1),
    ("mem.dirty_bytes", L1),
    ("mem.total_bytes", L1),
    ("mem.used_bytes", L1),
    ("mem.used_pct", L0),
    ("message", L1),
    ("net.rx_bytes_per_s", L1),
    ("net.rx_packets_per_s", L1),
    ("net.tx_bytes_per_s", L1),
    ("net.tx_packets_per_s", L1),
    ("network.private_ip", L2),
    ("os.family", L0),
    ("os.kernel", L1),
    ("os.name", L1),
    ("os.version", L1),
    ("pressure.cpu_some_pct", L1),
    ("pressure.io_some_pct", L1),
    ("pressure.mem_some_pct", L1),
    ("swap.available_bytes", L1),
    ("swap.in_bytes_per_s", L1),
    ("swap.out_bytes_per_s", L1),
    ("swap.total_bytes", L1),
    ("swap.used_bytes", L1),
    ("swap.used_pct", L0),
    ("system.hostname", L2),
    ("uptime_s", L1),
];

/// Initial field selection for a single Board.
// // 单个 Board 的初始字段范围。
#[derive(Debug)]
pub(crate) enum Template {
    /// All available fields, including private identifiers.
    // // 所有可用字段，包括私有标识。
    All,
    /// All available L0 fields.
    // // 所有可用的 L0 字段。
    Default,
    /// No fields unless explicitly included.
    // // 只允许逐项明确授权的字段。
    None,
}

/// Per-target disclosure rules, applied only when preparing a new report.
// // 各目标的披露规则，仅在准备新报告时使用。
#[derive(Debug)]
pub(crate) struct Policy {
    template: Template,
    whitelist: BTreeSet<String>,
    blacklist: BTreeSet<String>,
}

impl Policy {
    /// Combines the template and the two field lists. Exclusions always win.
    // // 合并模板和两个字段名单，排除项优先。
    pub(crate) fn new(
        template: Template,
        whitelist: BTreeSet<String>,
        blacklist: BTreeSet<String>,
    ) -> Self {
        Self {
            template,
            whitelist,
            blacklist,
        }
    }

    /// Checks whether this Board may receive a locally supported field.
    // // 判断该 Board 能否接收本地支持的字段。
    pub(crate) fn allows(&self, key: &str) -> bool {
        if self.blacklist.contains(key) {
            return false;
        }
        if self.whitelist.contains(key) {
            return true;
        }

        match self.template {
            Template::All => true,
            Template::Default => FIELD_LEVELS
                .binary_search_by_key(&key, |&(name, _)| name)
                .is_ok_and(|index| FIELD_LEVELS[index].1 == L0),
            Template::None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn templates_match_implemented_probe_entries() {
        let probe: serde_json::Value =
            serde_json::from_str(include_str!("../../docs/assets/probe.json")).unwrap();
        let default = Policy::new(Template::Default, BTreeSet::new(), BTreeSet::new());
        let all = Policy::new(Template::All, BTreeSet::new(), BTreeSet::new());
        let none = Policy::new(Template::None, BTreeSet::new(), BTreeSet::new());
        assert!(FIELD_LEVELS.windows(2).all(|pair| pair[0].0 < pair[1].0));
        let mut expected = Vec::new();
        for entry in probe["entries"].as_array().unwrap() {
            let key = entry["id"].as_str().unwrap();
            // 首版规划中尚未组装到报告的耗时和区间计数。
            if matches!(
                key,
                "response_ms"
                    | "agent.heartbeat_rtt_ms"
                    | "net.window_start"
                    | "net.tx_bytes"
                    | "net.rx_bytes"
                    | "net.tx_errors"
                    | "net.rx_errors"
                    | "net.tx_dropped"
                    | "net.rx_dropped"
            ) {
                continue;
            }
            let level = match entry["level"].as_str().unwrap() {
                "L0" => L0,
                "L1" => L1,
                "L2" => L2,
                other => panic!("Unknown level {other} for {key}"),
            };
            expected.push((key, level));
            assert_eq!(default.allows(key), level == L0, "{key}");
            assert!(all.allows(key), "{key}");
            assert!(!none.allows(key), "{key}");
        }
        expected.sort_by_key(|&(key, _)| key);
        assert_eq!(FIELD_LEVELS, expected);
        assert!(!default.allows("unknown"));
    }

    #[test]
    fn default_respects_explicit_additions_and_exclusions() {
        let policy = Policy::new(
            Template::Default,
            ["os.name".into(), "os.version".into()].into(),
            ["os.version".into(), "swap.used_pct".into()].into(),
        );
        for key in ["cpu.used_pct", "disk.used_pct", "mem.used_pct", "os.name"] {
            assert!(policy.allows(key));
        }
        for key in [
            "os.version",
            "swap.used_pct",
            "system.hostname",
            "net.rx_bytes",
        ] {
            assert!(!policy.allows(key));
        }
    }

    #[test]
    fn all_includes_private_and_new_fields_unless_blacklisted() {
        let policy = Policy::new(
            Template::All,
            BTreeSet::new(),
            ["system.hostname".into()].into(),
        );
        assert!(!policy.allows("system.hostname"));
        assert!(policy.allows("network.private_ip"));
        assert!(policy.allows("unknown"));
    }
}
