use crate::data::Snapshot;

/// Collects the version of this executable.
// // 采集当前可执行文件的软件版本。
pub(super) fn collect(out: &mut Snapshot) {
    out.field("agent.version", Some(env!("CARGO_PKG_VERSION").into()));
}
