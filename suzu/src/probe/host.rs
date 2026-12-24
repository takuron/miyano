use crate::data::Snapshot;
use sysinfo::System;

/// Reads the local host name without a DNS lookup.
// // 读取本机配置的主机名，不查询 DNS。
pub(super) fn collect(out: &mut Snapshot) {
    out.field("system.hostname", System::host_name().ok());
}

/// Reads whole seconds since system boot.
// // 读取系统自启动以来经过的整秒数。
pub(super) fn sample(out: &mut Snapshot) {
    out.field(
        "uptime_s",
        System::uptime().ok().and_then(crate::data::count),
    );
}
