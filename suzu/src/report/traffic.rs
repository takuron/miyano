use super::Policy;
use crate::data::{Fields, Traffic, count};

const KEYS: [&str; 6] = [
    "net.tx_bytes",
    "net.rx_bytes",
    "net.tx_errors",
    "net.rx_errors",
    "net.tx_dropped",
    "net.rx_dropped",
];

/// Authorized absolute readings for a single target, never serialized.
// // 单个目标获准使用的绝对读数，禁止序列化。
#[derive(Clone)]
pub(crate) struct Reading {
    epoch: u64,
    sequence: u64,
    values: Vec<(&'static str, u128)>,
}

impl Reading {
    /// Requires a complete group of authorized, supported counters.
    // // 仅在已授权且平台支持的计数全部可读时返回整组。
    pub(crate) fn select(policy: &Policy, raw: Option<Traffic>) -> Option<Self> {
        let t = raw?;
        if !policy.allows("net.window_start") {
            return None;
        }
        let counters = [
            t.tx_bytes,
            t.rx_bytes,
            t.tx_errors,
            t.rx_errors,
            t.tx_dropped,
            t.rx_dropped,
        ];
        let mut values = Vec::new();
        for (key, value) in
            KEYS.into_iter()
                .zip(counters)
                .take(if t.drops_supported { 6 } else { 4 })
        {
            if policy.allows(key) {
                values.push((key, value?));
            }
        }
        (!values.is_empty()).then_some(Self {
            epoch: t.epoch,
            sequence: t.sequence,
            values,
        })
    }

    fn delta(&self, old: &Self) -> Option<Fields> {
        if self.epoch != old.epoch || self.values.len() != old.values.len() {
            return None;
        }
        self.values
            .iter()
            .zip(&old.values)
            .map(|(&(k, v), &(prior, base))| {
                if k != prior {
                    return None;
                }
                Some((k, count(v.checked_sub(base)?.try_into().ok()?)?.into()))
            })
            .collect()
    }
}

/// Per-Board baseline and the end of the current frozen report.
// // 每个面板独立持有起点和当前冻结报告的终点。
#[derive(Default)]
pub(crate) struct Window {
    base: Option<(u64, Reading)>,
    pending: Option<(u64, Reading)>,
    last_sequence: Option<u64>,
}

impl Window {
    /// Adds a complete interval before encoding the original report.
    // // 在首次编码前补入完整的区间组。
    pub(crate) fn prepare(&mut self, at: u64, reading: Option<Reading>, fields: &mut Fields) {
        self.pending = None;
        let Some(next) = reading else { return };
        if at == 0 || self.last_sequence.replace(next.sequence) == Some(next.sequence) {
            return;
        }
        if let Some((start, old)) = &self.base
            && *start < at
            && let Some(delta) = next.delta(old)
        {
            fields.extend(delta);
            fields.insert("net.window_start", start.to_string().into());
            self.pending = Some((at, next));
        } else {
            // 首报、换网卡、计数回退或超限时只建立基线。
            self.base = Some((at, next));
        }
    }

    /// Advances only after a matching stored acknowledgement.
    // // 仅在匹配的 stored 确认后推进起点。
    pub(crate) fn confirm(&mut self, at: u64, stored: bool) {
        if stored && self.pending.as_ref().is_some_and(|p| p.0 == at) {
            self.base = self.pending.take();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn traffic_policy_requires_window_and_complete_supported_group() {
        use crate::report::Template;
        let mut raw = Traffic {
            epoch: 1,
            sequence: 1,
            observed: std::time::Instant::now(),
            tx_bytes: Some(6),
            rx_bytes: Some(9),
            tx_errors: Some(0),
            rx_errors: Some(0),
            drops_supported: false,
            tx_dropped: None,
            rx_dropped: None,
        };
        let all = Policy::new(Template::All, Default::default(), Default::default());
        let deny = Policy::new(
            Template::All,
            Default::default(),
            ["net.window_start".into()].into(),
        );
        let tx = Policy::new(
            Template::None,
            ["net.window_start".into(), KEYS[0].into()].into(),
            Default::default(),
        );
        assert!(Reading::select(&deny, Some(raw)).is_none());
        assert_eq!(Reading::select(&all, Some(raw)).unwrap().values.len(), 4);
        raw.drops_supported = true;
        assert!(Reading::select(&all, Some(raw)).is_none());
        assert_eq!(
            Reading::select(&tx, Some(raw)).unwrap().values,
            vec![(KEYS[0], 6)]
        );
    }

    #[test]
    fn boards_do_not_share_confirmations_or_bridge_epochs() {
        let mut a = Window::default();
        let mut b = Window::default();
        let reading = |sequence, epoch, value| {
            Some(Reading {
                sequence,
                epoch,
                values: vec![(KEYS[0], value)],
            })
        };
        let mut fields = Fields::new();
        for board in [&mut a, &mut b] {
            board.prepare(60, reading(1, 1, 1), &mut fields);
            board.prepare(120, reading(2, 1, 5), &mut fields);
        }
        a.confirm(120, true);
        a.prepare(180, reading(3, 1, 9), &mut fields);
        assert_eq!(&*fields[KEYS[0]], "4");
        b.prepare(180, reading(3, 1, 9), &mut fields);
        assert_eq!(&*fields[KEYS[0]], "8");
        fields.clear();
        b.prepare(240, reading(4, 2, 10), &mut fields);
        b.prepare(300, reading(5, 2, u128::MAX), &mut fields);
        assert!(fields.is_empty());
    }

    #[test]
    fn recovery_uses_frozen_reading_and_ignores_stale_ack() {
        let mut window = Window::default();
        let sample = |sequence, value| {
            Some(Reading {
                epoch: 1,
                sequence,
                values: vec![(KEYS[0], value)],
            })
        };
        let mut fields = Fields::new();
        window.prepare(60, sample(1, 120), &mut fields);
        window.prepare(120, sample(2, 150), &mut fields);
        assert_eq!(&*fields[KEYS[0]], "30");
        window.confirm(120, false);
        fields.clear();
        window.prepare(180, sample(2, 150), &mut fields);
        assert!(fields.is_empty());
        window.prepare(240, sample(3, 160), &mut fields);
        assert_eq!(&*fields[KEYS[0]], "40");
        window.confirm(120, true);
        window.confirm(240, true);
        window.prepare(300, sample(4, 160), &mut fields);
        assert_eq!(&*fields["net.window_start"], "240");
        assert_eq!(&*fields[KEYS[0]], "0");
        fields.clear();
        window.prepare(360, sample(5, 1), &mut fields);
        assert!(fields.is_empty());
    }
}
