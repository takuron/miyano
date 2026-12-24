use super::{Capacity, Devices, Disk, Io};
use crate::data::Snapshot;
use crate::probe::linux::{Mount, mount, read, unescape};
use std::collections::BTreeSet;
use std::fs;
use std::time::Instant;

fn local(m: &Mount<'_>) -> bool {
    // 只接受能确认本地来源的持久文件系统，不能从 overlay 推断底层介质。
    if ["/dev/loop", "/dev/zram", "/dev/ram", "/dev/nbd", "/dev/rbd"]
        .iter()
        .any(|prefix| m.source.starts_with(prefix))
    {
        return false;
    }
    matches!(
        m.kind,
        "ext2"
            | "ext3"
            | "ext4"
            | "xfs"
            | "btrfs"
            | "bcachefs"
            | "f2fs"
            | "jfs"
            | "reiserfs"
            | "vfat"
            | "exfat"
            | "msdos"
            | "ntfs"
            | "ntfs3"
            | "hfs"
            | "hfsplus"
            | "nilfs2"
            | "ufs"
            | "zfs"
            | "erofs"
            | "iso9660"
            | "udf"
    ) || (m.kind == "fuseblk" && m.source.starts_with("/dev/"))
}

fn filesystems(mounts: &str) -> Option<Vec<&str>> {
    let mut seen = BTreeSet::new();
    let mut pools = BTreeSet::new();
    let mut result = Vec::new();
    for line in mounts.lines() {
        let m = mount(line)?;
        if !local(&m) {
            continue;
        }
        let id = match m.kind {
            "btrfs" | "zfs" => m.source,
            _ => m.device,
        };
        if !seen.insert((m.kind, id)) {
            continue;
        }
        // 同池多个 ZFS 数据集可能共享可用空间，无独立池统计时不累加。
        if m.kind == "zfs" && !pools.insert(m.source.split('/').next()?) {
            return None;
        }
        result.push(m.path);
    }
    Some(result)
}

fn capacity(mounts: &str) -> Option<Capacity> {
    let mut result = Capacity::default();
    for path in filesystems(mounts)? {
        result.filesystem(&unescape(path))?;
    }
    Some(result)
}

fn parse_io(columns: &[&str]) -> Option<Io> {
    let number = |i: usize| columns.get(i)?.parse::<u64>().ok();
    // diskstats 的扇区固定按 512 字节换算，与硬件逻辑块大小无关。
    Some(Io {
        bytes: [number(2)? as u128 * 512, number(6)? as u128 * 512],
        operations: [number(0)?, number(4)?],
        millis: [number(3)?, number(7)?],
    })
}

fn devices() -> Option<Devices> {
    let stats = read("/proc/diskstats");
    let mut devices = Devices::new();
    for line in stats.lines() {
        let mut parts = line.split_ascii_whitespace();
        let major = parts.next()?;
        let minor = parts.next()?;
        let name = parts.next()?;
        if ["loop", "ram", "zram", "fd", "sr", "nbd", "rbd"]
            .iter()
            .any(|s| name.starts_with(s))
        {
            continue;
        }
        // /sys/block 只列整盘，存在下层设备时跳过上层逻辑卷和阵列。
        let path = std::path::Path::new("/sys/block").join(name);
        if !path.try_exists().ok()? {
            continue;
        }
        if fs::read_dir(path.join("slaves")).ok()?.next().is_some() {
            continue;
        }
        let seq = fs::read_to_string(path.join("diskseq")).unwrap_or_default();
        let id = format!("{major}:{minor}:{name}:{}", seq.trim());
        devices.insert(id, parse_io(&parts.take(8).collect::<Vec<_>>())?);
    }
    Some(devices)
}

impl Disk {
    /// Reads local capacity and whole-device counters without opening devices.
    // // 仅读取本地容量和整盘统计，不打开块设备。
    pub(in crate::probe) fn sample(&mut self, out: &mut Snapshot, mounts: &str) {
        if let Some(cap) = capacity(mounts) {
            cap.write(out);
        }
        self.update(out, devices(), Instant::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn excludes_pseudo_remote_and_duplicate_mounts() {
        let mounts = "1 0 8:1 / / rw - ext4 /dev/test rw
2 0 8:1 /sub /bind rw - ext4 /dev/test rw
3 0 0:5 / /remote rw - nfs net rw
4 0 0:8 / /tmp rw - tmpfs tmpfs rw
5 0 0:10 /a /data rw - btrfs /dev/test2 rw
6 0 0:11 /b /backup rw - btrfs /dev/test2 rw
7 0 8:2 / /boot rw - vfat /dev/test3 rw";
        assert_eq!(filesystems(mounts).unwrap(), ["/", "/data", "/boot"]);
    }

    #[test]
    fn devices_change_reset_and_latency_is_weighted() {
        let now = Instant::now();
        let mut disk = Disk::default();
        let mut tick = |sec, id: &str, a: &str, b: &str| {
            let io = |s: &str| parse_io(&s.split_whitespace().collect::<Vec<_>>()).unwrap();
            let mut out = Snapshot::default();
            disk.update(
                &mut out,
                Some(Devices::from([(id.into(), io(a)), ("b".into(), io(b))])),
                now + std::time::Duration::from_secs(sec),
            );
            out
        };
        let zero = "0 0 0 0 0 0 0 0";
        let a = "1 0 4 10 0 0 0 0";
        let b = "0 0 0 0 9 0 1 18";
        assert!(tick(0, "a", zero, zero).fields().is_empty());
        let out = tick(2, "a", a, b);
        assert_eq!(&*out.fields()["disk.await_ms"], "2.8");
        assert_eq!(&*out.fields()["disk.read_bytes_per_s"], "1024");
        assert_eq!(&*out.fields()["disk.write_iops"], "4.5");
        assert!(!tick(3, "a", a, b).fields().contains_key("disk.await_ms"));
        assert!(tick(4, "a", zero, b).fields().is_empty());
        assert!(tick(5, "c", a, b).fields().is_empty());
    }
}
