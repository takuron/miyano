use std::collections::BTreeSet;

/// Initial field selection for a single Board.
// // 单个 Board 的初始字段范围。
#[derive(Debug)]
pub(crate) enum Template {
    /// All available fields except private identifiers.
    // // 除私有标识外的所有可用字段。
    All,
    /// Only the four default usage percentages.
    // // 仅默认的四项使用率。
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

    /// Allows the default zero-capacity signal without revealing nonzero capacity.
    // // 默认允许声明容量为零，不披露非零容量。
    pub(super) fn share_empty_swap(&self) -> bool {
        matches!(self.template, Template::Default) && !self.blacklist.contains("swap.total_bytes")
    }

    /// Checks whether this Board may receive a locally supported field.
    // // 判断该 Board 能否接收本地支持的字段。
    pub(crate) fn allows(&self, key: &str) -> bool {
        let included = match self.template {
            Template::All => !matches!(key, "system.hostname" | "network.private_ip"),
            Template::Default => matches!(
                key,
                "cpu.used_pct" | "mem.used_pct" | "disk.used_pct" | "swap.used_pct"
            ),
            Template::None => false,
        };
        (included || self.whitelist.contains(key)) && !self.blacklist.contains(key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_only_shares_usage_and_explicit_additions() {
        let policy = Policy::new(
            Template::Default,
            ["os.name".into(), "message".into()].into(),
            ["message".into(), "swap.used_pct".into()].into(),
        );
        for key in ["cpu.used_pct", "disk.used_pct", "mem.used_pct", "os.name"] {
            assert!(policy.allows(key));
        }
        for key in [
            "message",
            "swap.used_pct",
            "system.hostname",
            "net.rx_bytes",
        ] {
            assert!(!policy.allows(key));
        }
    }

    #[test]
    fn all_excludes_private_identifiers_without_explicit_grants() {
        let policy = Policy::new(
            Template::All,
            ["system.hostname".into()].into(),
            BTreeSet::new(),
        );
        assert!(policy.allows("system.hostname"));
        assert!(!policy.allows("network.private_ip"));
    }
}
