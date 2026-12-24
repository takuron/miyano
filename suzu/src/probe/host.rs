use crate::data::Snapshot;
use sysinfo::System;

/// Reads the local host name without a DNS lookup.
// // 读取本机配置的主机名，不查询 DNS。
pub(super) fn collect(out: &mut Snapshot) {
    out.field("system.hostname", System::host_name().ok());
}
