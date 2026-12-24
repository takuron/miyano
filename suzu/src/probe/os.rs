use crate::data::Snapshot;
use sysinfo::System;

/// Collects the operating system family, distribution and kernel release.
// // 采集系统家族、发行版和内核发行版本。
pub(super) fn collect(out: &mut Snapshot) {
    out.field("os.family", Some(std::env::consts::OS.into()));
    out.field("os.name", System::name().ok());
    // 保留版本字符串的前导零和尾随零。
    out.field("os.version", System::os_version().ok());
    out.field("os.kernel", kernel_release());
}

#[cfg(unix)]
fn kernel_release() -> Option<String> {
    // 只取内核发行版本，不取包含构建细节的 version。
    Some(
        nix::sys::utsname::uname()
            .ok()?
            .release()
            .to_str()?
            .to_owned(),
    )
}

#[cfg(not(unix))]
fn kernel_release() -> Option<String> {
    System::kernel_version().ok()
}
