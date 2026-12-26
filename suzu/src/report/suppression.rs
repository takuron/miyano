use crate::data::Fields;

struct CapacityRule {
    percent: &'static str,
    total: &'static str,
    used: &'static str,
    available: &'static str,
}

// 仅列出 Board 按协议字段规则第 5 节独立判定的资源。
const CAPACITY_RULES: &[CapacityRule] = &[
    CapacityRule {
        percent: "mem.used_pct",
        total: "mem.total_bytes",
        used: "mem.used_bytes",
        available: "mem.available_bytes",
    },
    CapacityRule {
        percent: "disk.used_pct",
        total: "disk.total_bytes",
        used: "disk.used_bytes",
        available: "disk.available_bytes",
    },
    CapacityRule {
        percent: "swap.used_pct",
        total: "swap.total_bytes",
        used: "swap.used_bytes",
        available: "swap.available_bytes",
    },
];

/// Omits percentages already determined by this Board's authorized capacity fields.
// // 若本目标获准的容量字段已能判定使用率或不可用状态，省略对应百分比。
pub(super) fn suppress_redundant_fields(fields: &mut Fields) {
    for rule in CAPACITY_RULES {
        if !fields.contains_key(rule.percent) {
            continue;
        }

        // 总量为零直接表示不可用。其余情况任意两项即可判定，真实零值也算已提供。
        let total = fields.get(rule.total);
        let used = fields.contains_key(rule.used);
        let available = fields.contains_key(rule.available);
        if total.is_some_and(|value| value.as_ref() == "0")
            || (total.is_some() && (used || available))
            || (used && available)
        {
            fields.remove(rule.percent);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn any_pair_suppresses_only_its_own_percentage() {
        for rule in CAPACITY_RULES {
            for mask in 0u8..8 {
                let mut fields = Fields::new();
                for other in CAPACITY_RULES {
                    fields.insert(other.percent, "0".into());
                }
                for (bit, key, value) in [
                    (1, rule.total, "8"),
                    (2, rule.used, "0"),
                    (4, rule.available, "8"),
                ] {
                    if mask & bit != 0 {
                        fields.insert(key, value.into());
                    }
                }
                let mut expected = fields.clone();
                if mask.count_ones() >= 2 {
                    expected.remove(rule.percent);
                }
                suppress_redundant_fields(&mut fields);
                assert_eq!(fields, expected, "{} mask {mask}", rule.percent);
            }
        }
    }

    #[test]
    fn zero_total_marks_resource_unavailable_even_without_other_counts() {
        let mut fields = Fields::from([
            ("swap.total_bytes", "0".into()),
            ("swap.used_pct", "0".into()),
        ]);
        suppress_redundant_fields(&mut fields);
        assert_eq!(fields, Fields::from([("swap.total_bytes", "0".into())]));
    }
}
