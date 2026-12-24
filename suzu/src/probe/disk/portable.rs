use super::{Capacity, Devices, Disk, Io};
use crate::data::Snapshot;
use std::time::Instant;
use sysinfo::{DiskRefreshKind, Disks};

fn volumes() -> Option<(Capacity, Option<Devices>)> {
    let refresh = DiskRefreshKind::nothing().with_storage();
    #[cfg(unix)]
    let refresh = refresh.with_io_usage();
    let disks = Disks::new_with_refreshed_list_specifics(refresh).ok()?;
    let mut capacity = Capacity::default();
    let mut devices = Devices::new();
    let mut reliable = true;
    for disk in &disks {
        #[cfg(unix)]
        if !matches!(
            disk.file_system().to_str()?,
            "apfs"
                | "hfs"
                | "ufs"
                | "zfs"
                | "msdosfs"
                | "exfat"
                | "ext2fs"
                | "ext4"
                | "xfs"
                | "btrfs"
        ) {
            continue;
        }
        let id = disk
            .id()
            .map(|n| n.to_string())
            .unwrap_or_else(|| disk.mount_point().to_string_lossy().into_owned());
        if devices.contains_key(&id) {
            continue;
        }
        #[cfg(unix)]
        capacity.filesystem(disk.mount_point())?;
        #[cfg(not(unix))]
        capacity.add(
            disk.total_space().checked_sub(disk.available_space())?,
            disk.available_space(),
        )?;
        // 不用未初始化的零计数推断磁盘空闲。
        let usage = disk.usage();
        if usage.total_read_bytes == 0 && usage.total_written_bytes == 0 {
            reliable = false;
        }
        devices.insert(
            id,
            Io {
                bytes: [
                    usage.total_read_bytes.into(),
                    usage.total_written_bytes.into(),
                ],
            },
        );
    }
    Some((capacity, reliable.then_some(devices)))
}

impl Disk {
    /// Samples available local volumes using the platform adapter.
    // // 使用平台接口采集可用本地卷。
    pub(in crate::probe) fn sample(&mut self, out: &mut Snapshot) {
        let current = volumes().and_then(|(capacity, io)| {
            capacity.write(out);
            io
        });
        self.update(out, current, Instant::now());
    }
}
