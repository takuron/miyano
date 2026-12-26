use std::collections::BTreeMap;
use std::sync::Arc;

use super::{Traffic, valid_text};

/// Metric keys and shared string values for local snapshots and filtered reports.
// // 本地快照与过滤后的上报数据使用的指标键和共享字符串值。
pub(crate) type Fields = BTreeMap<&'static str, Arc<str>>;

/// Device declaration independent of connectivity and metric permissions.
// // 设备的声明状态，独立于连接状态和指标权限。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Status {
    /// Declared offline, with reporting still active.
    // // 声明离线，继续汇报。
    Offline = 0,
    /// Degraded service.
    // // 服务降级。
    Degraded = 4,
    /// Normal service when no status file is configured.
    // // 服务正常，未配置状态文件时的默认值。
    #[default]
    Normal = 8,
}

/// Complete local observations, independent of Board configuration.
// // 与 Board 配置无关的完整本机观测结果。
#[derive(Clone, Default)]
pub(crate) struct Snapshot {
    /// Required top-level status for every target.
    // // 各目标必带的顶层声明状态。
    pub(crate) status: Status,
    fields: Fields,
    /// Raw local network totals kept separate from filtered metrics.
    // // 与可筛选指标分开存放的本地网络原始累计量。
    pub(crate) traffic: Option<Traffic>,
}

impl Snapshot {
    /// Returns unfiltered local values for in-process use only.
    // // 返回未过滤的本地数据，仅供进程内部使用。
    pub(crate) fn fields(&self) -> &Fields {
        &self.fields
    }

    /// Inserts a valid value, skipping missing or unsafe text.
    // // 写入有效字段，跳过缺失值或不符合纯文本约束的内容。
    pub(crate) fn field(&mut self, key: &'static str, value: Option<String>) {
        if let Some(value) = value.filter(|value| valid_text(value)) {
            self.fields.insert(key, value.into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unavailable_and_invalid_fields_are_omitted() {
        let mut snapshot = Snapshot::default();
        snapshot.field("os.name", None);
        snapshot.field("cpu.model", Some("bad\nvalue".into()));
        snapshot.field("os.kernel", Some("bad\u{202e}value".into()));
        snapshot.field("os.version", Some("24.04".into()));
        assert_eq!(snapshot.fields().len(), 1);
        assert_eq!(&*snapshot.fields()["os.version"], "24.04");
    }
}
